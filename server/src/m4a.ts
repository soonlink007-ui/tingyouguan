// 裸 ADTS AAC → 标准 M4A（MP4 容器）无损封装（v7.0）。
//
// 背景：云端整档 download/<id>.aac 是裸 ADTS 流（文件头 ff f1），
// 播放没问题，但 v6.9 之前「下载到本地」只是把这份裸流改名
// .m4a 存到手机，名实不符——foobar2000 这类严格的播放器扫描
// 时报 Unsupported format or corrupted file（2026-12-24 用户
// iPhone 实测潘石屹一档）。聊天附件那份经 ffmpeg -c:a copy 封
// 装成真 m4a（ftyp M4A）就能播。所以凡是交给手机/外部播放器
// 的文件，先在这里把 ADTS 每帧的裸 AAC 帧抽出来、套上 MP4
// 容器（ftyp/moov/mdat，moov 在前），不重编码、音质无损，
// 产出和 ffmpeg -c:a copy 同类的标准 .m4a。
//
// 这个模块服务端和客户端共用同一份代码：服务端拼整档时字节
// 在内存里，顺手封装一份缓存（download-m4a/<id>.m4a）复用；
// 以前已拼好的旧整档服务端读不回 blob 字节（ctx.blobs 没有
// get、getUrl 只给相对地址），客户端取到整档后用同一份代码
// 在手机上封装再保存。两条路产出的文件结构一致。
//
// HE-AAC（SBR）注意：ADTS 头里写的是核心采样率（如 22050），
// 真正输出是双倍（44100）、每帧 2048 个输出采样。ffmpeg 封
// 装时 esds 里写核心配置（AAC LC + 核心采样率，隐式 SBR 信
// 号在帧里），mp4a 采样率和 mdhd 时基写输出采样率，stts 每
// 帧 2048。这里照同一做法。是不是 SBR 以节目存档的 aot 为
// 准（油管最低码率 AAC 是 HE-AAC，esds 里 aot=5、采样率索
// 引是核心采样率）；存档参数拿不到时才用码率+核心采样率兜
// 底判断（核心采样率 ≤24000 的低码率双声道在油管上就是
// HE-AAC，AAC LC 那档是 44100）。时长核对不出来 SBR——按
// 核心采样率算 LC 时长和 SBR 输出时长一样长。

export type AacStreamParams = {
  /** 节目存档的 AudioObjectType（5=SBR，29=PS，2=AAC LC…）；未知传 0。 */
  aot: number;
  /** 节目存档的采样率索引（核心采样率）；未知传 -1，用 ADTS 头里的。 */
  sfi: number;
  /** 节目存档的声道数；未知传 0，用 ADTS 头里的。 */
  channels: number;
  /** 节目时长（秒）；未知传 0。 */
  durationSec: number;
  /** 音频流码率（bps），存档参数不全时兜底判断 HE-AAC 用；未知传 0。 */
  bitrate: number;
};

export type AdtsFrame = {
  /** 裸 AAC 帧在输入字节里的偏移（已跳过 ADTS 头）。 */
  offset: number;
  /** 裸 AAC 帧长度（不含 ADTS 头）。 */
  length: number;
};

export type ParsedAdts = {
  frames: AdtsFrame[];
  /** ADTS 头的 profile（0=Main，1=LC，2=SSR，3=LTP）。 */
  profile: number;
  /** ADTS 头的采样率索引（核心采样率）。 */
  sfi: number;
  /** ADTS 头的声道配置（0=由帧内 PCE 定义）。 */
  channels: number;
  payloadBytes: number;
};

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000,
  11025, 8000, 7350,
];

/** 解析整份 ADTS 流：逐帧校验同步头和帧长，抽出裸 AAC 帧的
 *  位置。解析不了就抛错——宁可如实报错，也不把名实不符的文
 *  件存到手机。 */
export function parseAdts(bytes: Uint8Array): ParsedAdts {
  const frames: AdtsFrame[] = [];
  let profile = -1;
  let sfi = -1;
  let channels = 0;
  let payloadBytes = 0;
  let off = 0;
  while (off < bytes.length) {
    const remaining = bytes.length - off;
    if (remaining < 7) {
      // 尾巴上几个零字节填充可以忽略，其它残缺数据说明整档坏了。
      let allZero = true;
      for (let i = off; i < bytes.length; i += 1) {
        if (bytes[i] !== 0) allZero = false;
      }
      if (allZero && frames.length > 0) break;
      throw new Error("音频数据尾巴残缺，封装不了");
    }
    const b0 = bytes[off] ?? 0;
    const b1 = bytes[off + 1] ?? 0;
    const b2 = bytes[off + 2] ?? 0;
    const b3 = bytes[off + 3] ?? 0;
    const b4 = bytes[off + 4] ?? 0;
    const b5 = bytes[off + 5] ?? 0;
    const b6 = bytes[off + 6] ?? 0;
    if (b0 !== 0xff || (b1 & 0xf6) !== 0xf0) {
      throw new Error("音频数据不是 ADTS AAC 流，封装不了");
    }
    const protectionAbsent = b1 & 1;
    const frameProfile = (b2 >> 6) & 3;
    const frameSfi = (b2 >> 2) & 0xf;
    const frameChannels = ((b2 & 1) << 2) | ((b3 >> 6) & 3);
    const frameLength = ((b3 & 3) << 11) | (b4 << 3) | ((b5 >> 5) & 7);
    const rawBlocks = b6 & 3;
    const headerLength = protectionAbsent ? 7 : 9;
    if (frameSfi >= SAMPLE_RATES.length) {
      throw new Error("音频采样率标记不对，封装不了");
    }
    if (rawBlocks !== 0) {
      // 一包多帧的 ADTS 拆不开裸帧边界；油管取回的帧都是单帧包。
      throw new Error("音频帧打包方式不支持封装");
    }
    if (frameLength < headerLength + 1 || off + frameLength > bytes.length) {
      throw new Error("音频帧长度对不上，整档可能不完整，封装不了");
    }
    if (profile === -1) {
      profile = frameProfile;
      sfi = frameSfi;
      channels = frameChannels;
    } else if (frameSfi !== sfi || frameProfile !== profile) {
      throw new Error("音频流中途变了采样率/编码，封装不了");
    }
    if (channels === 0 && frameChannels !== 0) channels = frameChannels;
    const payloadLength = frameLength - headerLength;
    frames.push({ offset: off + headerLength, length: payloadLength });
    payloadBytes += payloadLength;
    off += frameLength;
  }
  if (frames.length === 0) throw new Error("音频是空的，封装不了");
  return { frames, profile, sfi, channels, payloadBytes };
}

/** 这份字节是不是已经是 MP4/M4A 容器（ftyp 在文件头）。 */
export function looksLikeMp4(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && // f
    bytes[5] === 0x74 && // t
    bytes[6] === 0x79 && // y
    bytes[7] === 0x70 // p
  );
}

type ResolvedParams = {
  coreRate: number;
  outputRate: number;
  samplesPerFrame: number;
  /** esds 里写的核心 AudioObjectType。 */
  coreAot: number;
  coreSfi: number;
  coreChannels: number;
  outputChannels: number;
  durationSamples: number;
  durationSec: number;
};

function resolveParams(
  parsed: ParsedAdts,
  params: AacStreamParams,
): ResolvedParams {
  const coreSfi =
    params.sfi >= 0 && params.sfi < SAMPLE_RATES.length
      ? params.sfi
      : parsed.sfi;
  const coreRate = SAMPLE_RATES[coreSfi] ?? 44100;
  const frameCount = parsed.frames.length;
  let isSbr = params.aot === 5 || params.aot === 29;
  if (
    !isSbr &&
    params.aot !== 1 &&
    params.aot !== 3 &&
    params.aot !== 4 &&
    coreRate <= 24000 &&
    params.bitrate > 0 &&
    params.bitrate <= 80000
  ) {
    // 存档 aot 没标 SBR（或参数拿不到），但核心采样率这么低
    // 又是低码率：油管上这就是 HE-AAC（AAC LC 那档核心采样
    // 率 44100），按 SBR 封装输出采样率才对。
    isSbr = true;
  }
  const coreChannels =
    params.channels > 0 ? params.channels : parsed.channels || 2;
  const outputChannels = params.aot === 29 ? 2 : coreChannels;
  const samplesPerFrame = isSbr ? 2048 : 1024;
  const outputRate = isSbr ? coreRate * 2 : coreRate;
  const durationSamples = frameCount * samplesPerFrame;
  return {
    coreRate,
    outputRate,
    samplesPerFrame,
    // esds 写核心配置：SBR/PS 的核心是 AAC LC，其它按 ADTS
    // profile 还原（profile = aot - 1）。
    coreAot: isSbr ? 2 : parsed.profile + 1,
    coreSfi,
    coreChannels,
    outputChannels,
    durationSamples,
    durationSec: durationSamples / outputRate,
  };
}

// ---- MP4 box 拼装小工具 ----

class BoxWriter {
  private chunks: Uint8Array[] = [];
  private length = 0;

  raw(bytes: Uint8Array): this {
    this.chunks.push(bytes);
    this.length += bytes.length;
    return this;
  }
  u8(value: number): this {
    return this.raw(Uint8Array.of(value & 0xff));
  }
  u16(value: number): this {
    return this.raw(Uint8Array.of((value >> 8) & 0xff, value & 0xff));
  }
  u24(value: number): this {
    return this.raw(
      Uint8Array.of((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff),
    );
  }
  u32(value: number): this {
    return this.raw(
      Uint8Array.of(
        (value >>> 24) & 0xff,
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
      ),
    );
  }
  u64(value: number): this {
    const hi = Math.floor(value / 0x100000000);
    const lo = value >>> 0;
    return this.u32(hi).u32(lo);
  }
  text(value: string): this {
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      bytes[i] = value.charCodeAt(i) & 0xff;
    }
    return this.raw(bytes);
  }
  zeros(count: number): this {
    return this.raw(new Uint8Array(count));
  }
  get size(): number {
    return this.length;
  }
  build(): Uint8Array {
    const out = new Uint8Array(this.length);
    let off = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, off);
      off += chunk.length;
    }
    return out;
  }
}

function box(type: string, body: Uint8Array): Uint8Array {
  const w = new BoxWriter();
  w.u32(body.length + 8).text(type).raw(body);
  return w.build();
}

function fullBox(type: string, version: number, flags: number, body: Uint8Array) {
  const w = new BoxWriter();
  w.u8(version).u24(flags).raw(body);
  return box(type, w.build());
}

const IDENTITY_MATRIX = [
  0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000,
];

/** esds 里的描述符长度：ffmpeg 用 4 字节可扩展写法
 *  （80 80 80 len），照它写，严格播放器认。 */
function descriptor(tag: number, body: Uint8Array): Uint8Array {
  const w = new BoxWriter();
  w.u8(tag).u8(0x80).u8(0x80).u8(0x80).u8(body.length).raw(body);
  return w.build();
}

function buildEsds(
  resolved: ResolvedParams,
  avgBitrate: number,
  maxBitrate: number,
): Uint8Array {
  // AudioSpecificConfig：核心 aot + 核心采样率索引 + 核心声道。
  const ascBits =
    (resolved.coreAot << 11) |
    (resolved.coreSfi << 7) |
    (Math.min(resolved.coreChannels, 7) << 3);
  const decoderSpecific = descriptor(
    0x05,
    Uint8Array.of((ascBits >> 8) & 0xff, ascBits & 0xff),
  );
  const decoderConfigBody = new BoxWriter()
    .u8(0x40) // objectTypeIndication: AAC
    .u8(0x15) // streamType: audio
    .u24(0) // bufferSizeDB（ffmpeg 写 0）
    .u32(maxBitrate)
    .u32(avgBitrate)
    .raw(decoderSpecific)
    .build();
  const decoderConfig = descriptor(0x04, decoderConfigBody);
  const slConfig = descriptor(0x06, Uint8Array.of(0x02));
  const esBody = new BoxWriter()
    .u16(1) // ES_ID
    .u8(0) // flags
    .raw(decoderConfig)
    .raw(slConfig)
    .build();
  const esDescriptor = descriptor(0x03, esBody);
  return fullBox("esds", 0, 0, esDescriptor);
}

export type M4aHeader = {
  /** ftyp + moov + mdat 头，紧跟其后就是全部裸 AAC 帧拼起来的 mdat 内容。 */
  header: Uint8Array;
  /** 封装后文件总大小。 */
  totalSize: number;
  /** 封装后时长（秒，按帧数和输出采样率算）。 */
  durationSec: number;
  frameCount: number;
};

/** 按帧表和参数拼 M4A 的文件头（ftyp/moov/mdat 头）。moov 在
 *  mdat 前面（faststart），chunk 偏移按文件头长度算好。调用方
 *  把全部裸帧按顺序接在 header 后面就是完整的 .m4a 文件。 */
export function buildM4aHeader(
  parsed: ParsedAdts,
  params: AacStreamParams,
): M4aHeader {
  const resolved = resolveParams(parsed, params);
  const frameSizes = parsed.frames.map((f) => f.length);
  const payloadBytes = parsed.payloadBytes;
  const durationMs = Math.round(resolved.durationSec * 1000);
  const avgBitrate =
    resolved.durationSec > 0
      ? Math.round((payloadBytes * 8) / resolved.durationSec)
      : 0;
  const frameDurationSec = resolved.samplesPerFrame / resolved.outputRate;
  let maxFrameBytes = 0;
  for (const size of frameSizes) {
    if (size > maxFrameBytes) maxFrameBytes = size;
  }
  const maxBitrate =
    frameDurationSec > 0
      ? Math.max(avgBitrate, Math.round((maxFrameBytes * 8) / frameDurationSec))
      : avgBitrate;

  // 分 chunk：每块约 512KB，和 ffmpeg 的分法接近，stsc/stco 不大。
  const chunkSampleCounts: number[] = [];
  const chunkPayloadBytes: number[] = [];
  {
    let count = 0;
    let bytes = 0;
    for (const size of frameSizes) {
      count += 1;
      bytes += size;
      if (bytes >= 512 * 1024) {
        chunkSampleCounts.push(count);
        chunkPayloadBytes.push(bytes);
        count = 0;
        bytes = 0;
      }
    }
    if (count > 0) {
      chunkSampleCounts.push(count);
      chunkPayloadBytes.push(bytes);
    }
  }
  const useCo64 = payloadBytes > 0xf0000000;
  const mdatHeaderSize = payloadBytes + 8 > 0xffffffff ? 16 : 8;
  // Mac 纪元秒（1904 起），mvhd/tkhd/mdhd 的创建/修改时间。
  const macTime = Math.floor(Date.now() / 1000) + 2082844800;

  const buildMoov = (mdatPayloadStart: number): Uint8Array => {
    const mvhd = fullBox(
      "mvhd",
      0,
      0,
      new BoxWriter()
        .u32(macTime)
        .u32(macTime)
        .u32(1000)
        .u32(durationMs)
        .u32(0x00010000) // rate 1.0
        .u16(0x0100) // volume 1.0
        .u16(0)
        .zeros(8)
        .raw(
          (() => {
            const w = new BoxWriter();
            for (const v of IDENTITY_MATRIX) w.u32(v);
            return w.build();
          })(),
        )
        .zeros(24)
        .u32(2) // next track id
        .build(),
    );
    const tkhd = fullBox(
      "tkhd",
      0,
      7, // enabled | in_movie | in_preview
      new BoxWriter()
        .u32(macTime)
        .u32(macTime)
        .u32(1) // track id
        .u32(0)
        .u32(durationMs)
        .zeros(8)
        .u16(0) // layer
        .u16(0) // alternate group
        .u16(0x0100) // volume（音频轨 1.0）
        .u16(0)
        .raw(
          (() => {
            const w = new BoxWriter();
            for (const v of IDENTITY_MATRIX) w.u32(v);
            return w.build();
          })(),
        )
        .u32(0) // width
        .u32(0) // height
        .build(),
    );
    const mdhd = fullBox(
      "mdhd",
      0,
      0,
      new BoxWriter()
        .u32(macTime)
        .u32(macTime)
        .u32(resolved.outputRate)
        .u32(resolved.durationSamples)
        .u16(0x55c4) // language: und
        .u16(0)
        .build(),
    );
    const hdlr = fullBox(
      "hdlr",
      0,
      0,
      new BoxWriter()
        .u32(0)
        .text("soun")
        .zeros(12)
        .text("SoundHandler\0")
        .build(),
    );
    const smhd = fullBox("smhd", 0, 0, new BoxWriter().u16(0).u16(0).build());
    const dref = fullBox(
      "dref",
      0,
      0,
      new BoxWriter()
        .u32(1)
        .raw(fullBox("url ", 0, 1, new Uint8Array(0)))
        .build(),
    );
    const dinf = box("dinf", dref);
    const mp4a = box(
      "mp4a",
      new BoxWriter()
        .zeros(6)
        .u16(1) // data reference index
        .u16(0) // version
        .u16(0) // revision
        .u32(0) // vendor
        .u16(resolved.outputChannels)
        .u16(16) // sample size
        .u16(0) // compression id
        .u16(0) // packet size
        .u32(Math.min(resolved.outputRate, 0xffff) << 16)
        .raw(buildEsds(resolved, avgBitrate, maxBitrate))
        .build(),
    );
    const stsd = fullBox(
      "stsd",
      0,
      0,
      new BoxWriter().u32(1).raw(mp4a).build(),
    );
    const stts = fullBox(
      "stts",
      0,
      0,
      new BoxWriter()
        .u32(1)
        .u32(frameSizes.length)
        .u32(resolved.samplesPerFrame)
        .build(),
    );
    // stsc：相邻 chunk 每块帧数相同就合并成一条。
    const stscEntries: { firstChunk: number; samplesPerChunk: number }[] = [];
    chunkSampleCounts.forEach((count, index) => {
      const last = stscEntries[stscEntries.length - 1];
      if (!last || last.samplesPerChunk !== count) {
        stscEntries.push({ firstChunk: index + 1, samplesPerChunk: count });
      }
    });
    const stscBody = new BoxWriter().u32(stscEntries.length);
    for (const entry of stscEntries) {
      stscBody.u32(entry.firstChunk).u32(entry.samplesPerChunk).u32(1);
    }
    const stsc = fullBox("stsc", 0, 0, stscBody.build());
    const stszBody = new BoxWriter().u32(0).u32(frameSizes.length);
    for (const size of frameSizes) stszBody.u32(size);
    const stsz = fullBox("stsz", 0, 0, stszBody.build());
    const chunkOffsets: number[] = [];
    {
      let offset = mdatPayloadStart;
      for (const bytes of chunkPayloadBytes) {
        chunkOffsets.push(offset);
        offset += bytes;
      }
    }
    const stcoBody = new BoxWriter().u32(chunkOffsets.length);
    for (const offset of chunkOffsets) {
      if (useCo64) stcoBody.u64(offset);
      else stcoBody.u32(offset);
    }
    const stco = fullBox(useCo64 ? "co64" : "stco", 0, 0, stcoBody.build());
    const stbl = box(
      "stbl",
      new BoxWriter()
        .raw(stsd)
        .raw(stts)
        .raw(stsc)
        .raw(stsz)
        .raw(stco)
        .build(),
    );
    const minf = box(
      "minf",
      new BoxWriter().raw(smhd).raw(dinf).raw(stbl).build(),
    );
    const mdia = box(
      "mdia",
      new BoxWriter().raw(mdhd).raw(hdlr).raw(minf).build(),
    );
    const trak = box(
      "trak",
      new BoxWriter().raw(tkhd).raw(mdia).build(),
    );
    return box("moov", new BoxWriter().raw(mvhd).raw(trak).build());
  };

  const ftyp = box(
    "ftyp",
    new BoxWriter()
      .text("M4A ")
      .u32(0x200)
      .text("M4A ")
      .text("isom")
      .text("iso2")
      .build(),
  );
  // moov 大小与 chunk 偏移的数值无关（stco/co64 条数已定），
  // 先拼一遍量大小，再按真实 mdat 起点拼正式版。
  const moovSize = buildMoov(0).length;
  const mdatPayloadStart = ftyp.length + moovSize + mdatHeaderSize;
  const moov = buildMoov(mdatPayloadStart);
  const mdatHeader =
    mdatHeaderSize === 16
      ? new BoxWriter().u32(1).text("mdat").u64(payloadBytes + 16).build()
      : new BoxWriter().u32(payloadBytes + 8).text("mdat").build();
  const header = new BoxWriter()
    .raw(ftyp)
    .raw(moov)
    .raw(mdatHeader)
    .build();
  return {
    header,
    totalSize: header.length + payloadBytes,
    durationSec: resolved.durationSec,
    frameCount: frameSizes.length,
  };
}

/** 整份 ADTS 字节封装成完整 .m4a 字节（服务端拼整档时用，
 *  字节已在内存里）。输入已经是 MP4 容器就原样返回。 */
export function remuxAdtsToM4a(
  bytes: Uint8Array,
  params: AacStreamParams,
): { m4a: Uint8Array; durationSec: number; frameCount: number } {
  if (looksLikeMp4(bytes)) {
    return { m4a: bytes, durationSec: params.durationSec, frameCount: 0 };
  }
  const parsed = parseAdts(bytes);
  const { header, totalSize, durationSec, frameCount } = buildM4aHeader(
    parsed,
    params,
  );
  const m4a = new Uint8Array(totalSize);
  m4a.set(header, 0);
  let off = header.length;
  for (const frame of parsed.frames) {
    m4a.set(bytes.subarray(frame.offset, frame.offset + frame.length), off);
    off += frame.length;
  }
  return { m4a, durationSec, frameCount };
}
