// 油管音频测试：服务端经公开 Invidious 实例 API 解析节目最低码率 AAC
// 音频流，云端 range 分段下载、重打包为 ADTS 存入本空间 blobs，客户端
// 逐段接收播放。分段方案（用户定）：第一段 30 秒、第二段 3 分钟、之后
// 每段 5 分钟（段边界对齐到最近的 DASH 段，时长为约数）。封面图与
// storyboard 帧拼图也由服务端取回转存 blobs，手机不直连
// YouTube/googlevideo/图片域名。不走 Innertube 直连（会被
// LOGIN_REQUIRED 拦截）；实例失败时诚实报错。下载好的音频段和封面保留
// 复用，不用完就清；缓存有容量上限和已保存节目条数上限（设置里可改，
// 默认 3GB（3072MB）/ 300 档，0 表示不限制），超限时按最早下载的整档先删服务端音频
// （收藏列表本身不受影响，再听时重新取）。
//
// AI推荐（用户定，默认开启）：设置里「允许 AI 推荐」默认勾选，勾选旁
// 有一个推荐条件输入框，用户在里面描述想让 AI 推荐什么样的节目/频道
// （如慢速英语、时事谈话、收藏的频道更新时优先推新节目）；框里写了就
// 按框里的条件找，框为空则按收藏与收听习惯找。开启时
// 节目收藏最外层有一个「AI推荐」文件夹，Muse 在后台（每天定时一次，
// 也可手动点「现在找一找」）根据推荐条件（或收藏的节目/频道和收听习惯）搜索
// 油管节目，经 addAiRecommendations 加进这个文件夹并记下推荐理由；
// 主界面有一行跑马灯信息行提醒用户新添加了什么，点开文件夹即标为
// 已看。关掉开关后后台不再添加，已推荐的节目保留不动。
//
// 聊天气泡（用户定）：每个界面都有可拖动的小气泡，点开从底部刷出约
// 五分之二屏高的聊天小窗口。用户打字或用键盘麦克风语音输入，消息存
// chat_messages 并派后台 agent 任务处理（可操作本空间增删收藏/频道、
// 改设置），回复经 appendChatReply 写回同一条时间线（语音识别文字、
// 键盘打字、Muse 回复按先后混排）。空间里没有可调用的接口能直接打开
// Muse 语音聊天（v2.8 起小窗口不再设语音聊天入口）；用户在小窗口里
// 提出想语音聊时，如实说明并引导回聊天界面点语音图标。

import {
  defineAction,
  z,
  type ActionsModule,
  type Ctx,
} from "@hatch/space-sdk";
import { and, desc, eq } from "drizzle-orm";
import { remuxAdtsToM4a, type AacStreamParams } from "./m4a";
import * as schema from "./schema";

const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// 2026-12-22 实测可用（api=true）。其余候选在失败时从 api.invidious.io
// 清单动态发现（只挑 https 且 api=true 的实例）。
const KNOWN_INSTANCES = ["https://yt.chocolatemoo53.com"];

// v3.4 取段自动恢复（用户要求彻底解决偶发「第 N 段取的时候网络出错」）：
// 解析实例和音频源都是外部服务，偶发失败不可避免，所以任何一次失败都
// 不直接报错给用户——服务端先退避重试、重新解析音频流地址（签名过期/
// 被拒时换新地址）、切换其它可用 Invidious 实例、换次低码率音频格式，
// 全部试完仍失败才如实报错。客户端还会再自动重试并提前预取后面两段，
// 当前段播放不受预取失败影响。
// v3.6（用户截图报第 2 段取不到停在 0:29）：实例/音频源是间歇性不可用，
// 短窗口重试熬不过去就放弃是根因。客户端预取改为持续后台重试（退避拉长
// 到 30 秒一轮、持续数分钟以上），每轮把 attempt 传给服务端，服务端据此
// 轮换实例顺序与音频格式；播到段口还没补上就先跳到已备好的下一段，缺的
// 段继续后台重试。点播放即把整档剩余分段加入云端后台下载队列边播边下，
// 队列某轮取不到也不再标失败停下，而是排队等下一轮持续重试。
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type AudioGroup = {
  start: number;
  end: number;
  startSec: number;
  durationSec: number;
};

/** Segment-boundary scheme: 1 = old ~60s segments, 2 = 30s / 3min / 5min. */
const SCHEME = 2;

type Storyboard = {
  templateUrl: string;
  width: number;
  height: number;
  count: number;
  interval: number; // ms between frames
  storyboardWidth: number; // frames per row in a sheet
  storyboardHeight: number; // frames per column in a sheet
  storyboardCount: number; // number of sheets
};

type Resolved = {
  title: string;
  author: string;
  authorId: string;
  published: number;
  durationSec: number;
  bitrate: number;
  instance: string;
  streamUrl: string;
  clen: number;
  aot: number;
  sfi: number;
  channels: number;
  groups: AudioGroup[];
  coverSourceUrl: string;
  storyboards: Storyboard[];
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(host) ||
    host === "::1"
  );
}

/** 从各种链接形态里认出视频 ID：watch / youtu.be / shorts / live / 裸 ID。 */
export function parseVideoId(input: string): string | null {
  const text = input.trim();
  if (/^[\w-]{11}$/.test(text)) return text;
  const patterns = [
    /[?&]v=([\w-]{11})(?:[&#]|$)/,
    /youtu\.be\/([\w-]{11})(?:[?&#]|$)/,
    /youtube\.com\/(?:shorts|live|embed|v)\/([\w-]{11})(?:[?&#]|$)/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

function u32(buf: Uint8Array, off: number): number {
  return (
    ((buf[off] ?? 0) * 0x1000000 +
      ((buf[off + 1] ?? 0) << 16) +
      ((buf[off + 2] ?? 0) << 8) +
      (buf[off + 3] ?? 0)) >>>
    0
  );
}
function boxType(buf: Uint8Array, off: number): string {
  return String.fromCharCode(
    buf[off] ?? 0,
    buf[off + 1] ?? 0,
    buf[off + 2] ?? 0,
    buf[off + 3] ?? 0,
  );
}

/** 解析 DASH 音频流头：esds 里的 AAC 配置 + sidx 的段字节范围/时长，
 *  把约 10 秒一个的 DASH 段按 30 秒 / 3 分钟 / 5 分钟方案合并成分段。 */
function parseAudioHead(
  buf: Uint8Array,
  clen: number,
): { aot: number; sfi: number; channels: number; groups: AudioGroup[] } | null {
  let aot = 2;
  let sfi = 4;
  let channels = 2;
  const esdsAt = (() => {
    for (let i = 0; i + 4 < buf.length; i += 1) {
      if (boxType(buf, i) === "esds") return i - 4;
    }
    return -1;
  })();
  if (esdsAt >= 0) {
    const size = u32(buf, esdsAt);
    let p = esdsAt + 8 + 4;
    const end = Math.min(buf.length, esdsAt + size);
    const readDesc = (): { tag: number; length: number } => {
      const tag = buf[p] ?? 0;
      p += 1;
      let length = 0;
      for (let n = 0; n < 4 && p < end; n += 1) {
        const byte = buf[p] ?? 0;
        p += 1;
        length = (length << 7) | (byte & 0x7f);
        if (!(byte & 0x80)) break;
      }
      return { tag, length };
    };
    try {
      readDesc();
      p += 3;
      readDesc();
      p += 13;
      const specific = readDesc();
      if (specific.tag === 0x05 && specific.length >= 2 && p + 1 < end) {
        const bits = ((buf[p] ?? 0) << 8) | (buf[p + 1] ?? 0);
        aot = bits >> 11;
        sfi = (bits >> 7) & 0xf;
        channels = (bits >> 3) & 0xf;
      }
    } catch {
      // 保留 AAC-LC 默认值，ADTS 头仍可解码。
    }
  }
  let sidxAt = -1;
  for (let off = 0; off + 8 <= buf.length; ) {
    const size = u32(buf, off);
    if (size < 8) break;
    if (boxType(buf, off + 4) === "sidx") {
      sidxAt = off;
      break;
    }
    off += size;
  }
  if (sidxAt < 0) return null;
  const sidxSize = u32(buf, sidxAt);
  const version = buf[sidxAt + 8] ?? 0;
  let p = sidxAt + 8 + 4 + 4;
  const timescale = u32(buf, p);
  p += 4;
  if (version === 1) p += 8;
  else p += 4;
  const firstOffset =
    version === 1 ? u32(buf, p) * 0x100000000 + u32(buf, p + 4) : u32(buf, p);
  p += version === 1 ? 8 : 4;
  p += 2;
  const refCount = ((buf[p] ?? 0) << 8) | (buf[p + 1] ?? 0);
  p += 2;
  if (!timescale || refCount === 0 || refCount > 20000) return null;
  const dataStart = sidxAt + sidxSize + firstOffset;
  // Cumulative byte/time position after each DASH segment (~10s each).
  const cumByte: number[] = [dataStart];
  const cumSec: number[] = [0];
  for (let i = 0; i < refCount && p + 12 <= buf.length; i += 1) {
    const referencedSize = u32(buf, p) & 0x7fffffff;
    const duration = u32(buf, p + 4) / timescale;
    p += 12;
    cumByte.push((cumByte[cumByte.length - 1] ?? dataStart) + referencedSize);
    cumSec.push((cumSec[cumSec.length - 1] ?? 0) + duration);
  }
  const refTotal = cumSec.length - 1;
  if (refTotal === 0) return null;
  const totalSec = cumSec[refTotal] ?? 0;
  // User's segment scheme: first segment 30s, second 3min, then 5min each.
  // Boundaries snap to the nearest DASH segment edge, so durations are
  // approximate (e.g. 29.9s / 179.7s / 299.4s for ~10s DASH segments).
  const boundaryTargets: number[] = [];
  for (let t = 30; totalSec - t > 20; t = t === 30 ? 210 : t + 300) {
    boundaryTargets.push(t);
  }
  const cuts: number[] = [0];
  for (const target of boundaryTargets) {
    let best = -1;
    let bestDiff = Infinity;
    for (let i = (cuts[cuts.length - 1] ?? 0) + 1; i < refTotal; i += 1) {
      const diff = Math.abs((cumSec[i] ?? 0) - target);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    if (best > 0) cuts.push(best);
  }
  cuts.push(refTotal);
  const groups: AudioGroup[] = [];
  for (let g = 0; g + 1 < cuts.length; g += 1) {
    const from = cuts[g] ?? 0;
    const to = cuts[g + 1] ?? refTotal;
    groups.push({
      start: cumByte[from] ?? dataStart,
      end: Math.min(cumByte[to] ?? clen, clen),
      startSec: cumSec[from] ?? 0,
      durationSec: (cumSec[to] ?? 0) - (cumSec[from] ?? 0),
    });
  }
  if (groups.length === 0) return null;
  return { aot, sfi, channels, groups };
}

/** 从 DASH 分段里抽出 AAC 帧，每帧加 ADTS 头，拼成一段可直接播放的音频。 */
function remuxToAdts(
  buf: Uint8Array,
  aot: number,
  sfi: number,
  channels: number,
): Uint8Array | null {
  const frames: Uint8Array[] = [];
  for (let off = 0; off + 8 <= buf.length; ) {
    const size = u32(buf, off);
    if (size < 8 || off + size > buf.length) break;
    if (boxType(buf, off + 4) === "moof") {
      for (let t = off + 8; t + 8 <= off + size; ) {
        const tSize = u32(buf, t);
        if (tSize < 8 || t + tSize > off + size) break;
        if (boxType(buf, t + 4) === "traf") {
          let defaultSize = 0;
          const truns: number[] = [];
          for (let c = t + 8; c + 8 <= t + tSize; ) {
            const cSize = u32(buf, c);
            if (cSize < 8 || c + cSize > t + tSize) break;
            const type = boxType(buf, c + 4);
            if (type === "tfhd") {
              const flags =
                ((buf[c + 9] ?? 0) << 16) |
                ((buf[c + 10] ?? 0) << 8) |
                (buf[c + 11] ?? 0);
              let q = c + 8 + 4 + 4;
              if (flags & 0x000001) q += 8;
              if (flags & 0x000002) q += 4;
              if (flags & 0x000008) q += 4;
              if (flags & 0x000010) defaultSize = u32(buf, q);
            } else if (type === "trun") {
              truns.push(c);
            }
            c += cSize;
          }
          for (const c of truns) {
            const flags =
              ((buf[c + 9] ?? 0) << 16) |
              ((buf[c + 10] ?? 0) << 8) |
              (buf[c + 11] ?? 0);
            let q = c + 8 + 4;
            const count = u32(buf, q);
            q += 4;
            let dataOffset = 0;
            if (flags & 0x000001) {
              dataOffset = u32(buf, q) | 0;
              q += 4;
            }
            if (flags & 0x000004) q += 4;
            const sizes: number[] = [];
            for (let n = 0; n < count; n += 1) {
              if (flags & 0x000100) q += 4;
              if (flags & 0x000200) {
                sizes.push(u32(buf, q));
                q += 4;
              } else {
                sizes.push(defaultSize);
              }
              if (flags & 0x000400) q += 4;
              if (flags & 0x000800) q += 4;
            }
            let pos = off + dataOffset;
            for (const frameSize of sizes) {
              if (frameSize <= 0 || pos + frameSize > buf.length) break;
              frames.push(buf.slice(pos, pos + frameSize));
              pos += frameSize;
            }
          }
        }
        t += tSize;
      }
    }
    off += size;
  }
  if (frames.length === 0) return null;
  const profile = aot === 5 || aot === 29 ? 1 : Math.max(0, aot - 1);
  const total = frames.reduce((sum, f) => sum + f.length + 7, 0);
  const out = new Uint8Array(total);
  let w = 0;
  for (const frame of frames) {
    const length = frame.length + 7;
    out[w] = 0xff;
    out[w + 1] = 0xf1;
    out[w + 2] =
      ((profile & 3) << 6) | ((sfi & 0xf) << 2) | ((channels >> 2) & 1);
    out[w + 3] = ((channels & 3) << 6) | ((length >> 11) & 3);
    out[w + 4] = (length >> 3) & 0xff;
    out[w + 5] = ((length & 7) << 5) | 0x1f;
    out[w + 6] = 0xfc;
    out.set(frame, w + 7);
    w += length;
  }
  return out;
}

async function discoverInstances(): Promise<string[]> {
  try {
    const res = await fetch(
      "https://api.invidious.io/instances.json?sort_by=type,users",
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return [];
    const list = (await res.json()) as unknown;
    if (!Array.isArray(list)) return [];
    const found: string[] = [];
    for (const entry of list) {
      if (!Array.isArray(entry)) continue;
      const info = asRecord(entry[1]);
      if (info.type === "https" && info.api === true && typeof entry[0] === "string") {
        const origin = `https://${entry[0]}`;
        if (!KNOWN_INSTANCES.includes(origin)) found.push(origin);
      }
    }
    return found.slice(0, 5);
  } catch {
    return [];
  }
}

async function resolveViaInstance(
  instance: string,
  videoId: string,
  formatOffset = 0,
): Promise<Resolved | null> {
  // 实例接口偶发失败（超时/5xx/返回半截 JSON）时退避重试一次，
  // 不一次失败就放弃这个实例。
  let data: Record<string, unknown> | null = null;
  for (let attempt = 0; attempt < 2 && !data; attempt += 1) {
    if (attempt > 0) await sleep(800);
    try {
      const res = await fetch(`${instance}/api/v1/videos/${videoId}`, {
        signal: AbortSignal.timeout(15_000),
        headers: { "user-agent": DESKTOP_UA, accept: "application/json" },
      });
      if (!res.ok) continue;
      const parsed = asRecord(await res.json());
      if (Array.isArray(parsed.adaptiveFormats)) data = parsed;
    } catch {
      // 重试一次
    }
  }
  if (!data) return null;
  const formats = Array.isArray(data.adaptiveFormats)
    ? data.adaptiveFormats.map(asRecord)
    : [];
  // 最低码率优先；最低那条流的地址被拒/取不到流头时，换次低码率的
  // 格式再试（不同 itag 往往是不同 googlevideo 主机，是一条备用路线）。
  // v3.6 持续重试时 formatOffset 逐轮递增，起始格式轮换，避免每一轮
  // 都先撞同一条可能被拒的流、把重试窗口耗在同一条路线上。
  const seenUrls = new Set<string>();
  const audioFormats = formats
    .filter((f) => {
      if (
        !String(f.type ?? "").startsWith("audio/mp4") ||
        typeof f.url !== "string" ||
        Number(f.clen) <= 0 ||
        seenUrls.has(f.url)
      ) {
        return false;
      }
      seenUrls.add(f.url);
      return true;
    })
    .sort((a, b) => Number(a.bitrate) - Number(b.bitrate))
    .slice(0, 3);
  if (audioFormats.length > 1 && formatOffset > 0) {
    const shift = formatOffset % audioFormats.length;
    audioFormats.push(...audioFormats.splice(0, shift));
  }
  let chosen: Record<string, unknown> | null = null;
  let streamUrl = "";
  let clen = 0;
  let parsedHead: ReturnType<typeof parseAudioHead> = null;
  for (const format of audioFormats) {
    const candidateUrl = String(format.url);
    let parsed: URL;
    try {
      parsed = new URL(candidateUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" || isPrivateHost(parsed.hostname)) {
      continue;
    }
    const candidateClen = Number(format.clen);
    const indexEnd =
      Number(String(format.index ?? "").split("-")[1]) || 65535;
    const headEnd = Math.min(indexEnd, 2_000_000);
    // 流头取回失败/被截断时重试一次；截断的流头解析不出 sidx，
    // 不能当成功。
    for (let attempt = 0; attempt < 2 && !parsedHead; attempt += 1) {
      if (attempt > 0) await sleep(600);
      try {
        const headRes = await fetch(candidateUrl, {
          signal: AbortSignal.timeout(15_000),
          headers: {
            "user-agent": DESKTOP_UA,
            range: `bytes=0-${headEnd}`,
          },
        });
        if (!headRes.ok && headRes.status !== 206) continue;
        const head = new Uint8Array(await headRes.arrayBuffer());
        if (headRes.status === 206 && head.length < headEnd + 1) continue;
        parsedHead = parseAudioHead(head, candidateClen);
      } catch {
        // 重试一次
      }
    }
    if (parsedHead) {
      chosen = format;
      streamUrl = candidateUrl;
      clen = candidateClen;
      break;
    }
  }
  if (!chosen || !parsedHead) return null;
  const durationSec =
    Number(data.lengthSeconds) ||
    Math.round(
      parsedHead.groups.reduce((sum, g) => sum + g.durationSec, 0),
    );
  // Largest cover thumbnail the instance offers (usually maxres 1280x720,
  // proxied through the instance). Fetched server-side into blobs later.
  const thumbs = Array.isArray(data.videoThumbnails)
    ? data.videoThumbnails.map(asRecord)
    : [];
  const cover = thumbs
    .filter((t) => typeof t.url === "string")
    .sort(
      (a, b) =>
        Number(b.width) * Number(b.height) -
        Number(a.width) * Number(a.height),
    )[0];
  let coverSourceUrl = "";
  if (cover && typeof cover.url === "string") {
    try {
      const u = new URL(cover.url, instance);
      if (u.protocol === "https:" && !isPrivateHost(u.hostname)) {
        coverSourceUrl = u.toString();
      }
    } catch {
      coverSourceUrl = "";
    }
  }
  // Storyboard specs for "截取当前画面": sheets of small frames at a fixed
  // interval. Keep only well-formed https templates.
  const storyboards: Storyboard[] = (
    Array.isArray(data.storyboards) ? data.storyboards.map(asRecord) : []
  )
    .filter((s) => {
      if (typeof s.templateUrl !== "string") return false;
      try {
        const u = new URL(s.templateUrl);
        return u.protocol === "https:" && !isPrivateHost(u.hostname);
      } catch {
        return false;
      }
    })
    .map((s) => ({
      templateUrl: String(s.templateUrl),
      width: Number(s.width) || 0,
      height: Number(s.height) || 0,
      count: Number(s.count) || 0,
      interval: Number(s.interval) || 0,
      storyboardWidth: Number(s.storyboardWidth) || 0,
      storyboardHeight: Number(s.storyboardHeight) || 0,
      storyboardCount: Number(s.storyboardCount) || 0,
    }))
    .filter(
      (s) =>
        s.width > 0 &&
        s.height > 0 &&
        s.count > 0 &&
        s.interval > 0 &&
        s.storyboardWidth > 0 &&
        s.storyboardHeight > 0,
    );
  return {
    title: String(data.title ?? "（无标题）"),
    author: String(data.author ?? ""),
    authorId: /^UC[\w-]{22}$/.test(String(data.authorId ?? ""))
      ? String(data.authorId)
      : "",
    published: Number(data.published) || 0,
    durationSec,
    bitrate: Number(chosen.bitrate) || 0,
    instance,
    streamUrl,
    clen,
    ...parsedHead,
    coverSourceUrl,
    storyboards,
  };
}

/** 多实例 fallback 解析：已知实例优先，失败动态发现其它可用实例；
 *  一整轮全失败时退避后重新发现、再试一轮（实例偶发抽风时第二轮
 *  往往就通了）。全部失败才返回 null（调用方诚实报错）。 */
async function resolveProgramInner(
  videoId: string,
  rotation = 0,
): Promise<Resolved | null> {
  for (let round = 0; round < 2; round += 1) {
    if (round > 0) await sleep(1_500);
    // v3.6 轮换：持续重试的每一轮 rotation 递增。第一轮（rotation=0）
    // 已知实例先试（通了就不必去拉实例清单），都失败才动态发现；
    // 后面的轮次先拉实例清单，把候选顺序按 rotation 轮换、音频格式
    // 起始位置也轮换，不每一轮都先撞同一个抽风的实例/同一条流。
    const turn = rotation + round;
    let candidates = [...KNOWN_INSTANCES];
    if (turn > 0) {
      for (const instance of await discoverInstances()) {
        if (!candidates.includes(instance)) candidates.push(instance);
      }
      if (candidates.length > 1) {
        const shift = turn % candidates.length;
        candidates = [
          ...candidates.slice(shift),
          ...candidates.slice(0, shift),
        ];
      }
    }
    for (let i = 0; i < 4; i += 1) {
      if (turn === 0 && i === KNOWN_INSTANCES.length) {
        for (const instance of await discoverInstances()) {
          if (!candidates.includes(instance)) candidates.push(instance);
        }
      }
      const instance = candidates[i];
      if (!instance) break;
      try {
        const resolved = await resolveViaInstance(instance, videoId, turn);
        if (resolved) return resolved;
      } catch {
        // 试下一个实例
      }
    }
  }
  return null;
}

/** 同一档节目同时只解析一次：客户端看门狗判定一次请求挂住、自动
 *  重试时，重试直接接上正在跑的那次解析，不再叠一轮多实例请求
 *  把解析实例挤得更慢。解析完（成败都）即释放，下次重新解析。 */
const resolveInFlight = new Map<string, Promise<Resolved | null>>();
function resolveProgram(
  videoId: string,
  rotation = 0,
): Promise<Resolved | null> {
  const existing = resolveInFlight.get(videoId);
  if (existing) return existing;
  const task = resolveProgramInner(videoId, rotation).finally(() => {
    if (resolveInFlight.get(videoId) === task) {
      resolveInFlight.delete(videoId);
    }
  });
  resolveInFlight.set(videoId, task);
  return task;
}

/** 源节目内容有没有变（v3.9）：重新解析时拿新结果和存档比对。只比
 *  与音频格式无关的量——总时长、分段的起止时间；同一码率格式下流
 *  总字节数（clen）差很多也算变了。换实例/换次低码率格式时码率与
 *  clen 本来就不同，不拿来比，免得误判把整档删了重下。标题/作者
 *  改名不算内容变化（只同步元数据）。检测边界：作者把声音换成同
 *  时长、同时长结构的内容，元数据看不出来，只能等时长/结构变化
 *  时才发现；也不能实时感知，只能在重新解析时发现。 */
function programContentChanged(
  existing: typeof schema.programs.$inferSelect,
  r: Resolved,
): boolean {
  if (Math.abs(existing.durationSec - r.durationSec) > 2) return true;
  let oldGroups: AudioGroup[] = [];
  try {
    const parsed = JSON.parse(existing.segmentsJson) as AudioGroup[];
    if (Array.isArray(parsed)) oldGroups = parsed;
  } catch {
    oldGroups = [];
  }
  if (oldGroups.length > 0 && oldGroups.length === r.groups.length) {
    for (let i = 0; i < oldGroups.length; i += 1) {
      const before = oldGroups[i];
      const after = r.groups[i];
      if (!before || !after) continue;
      if (
        Math.abs(before.startSec - after.startSec) > 2 ||
        Math.abs(before.durationSec - after.durationSec) > 2
      ) {
        return true;
      }
    }
  } else if (oldGroups.length > 0) {
    // 段数变了但总时长没怎么变，可能是分段边界抖动；总时长也差
    // 出 2 秒以上才算内容变了（上面已先比过总时长，这里兜底）。
    const oldTotal = oldGroups.reduce((sum, g) => sum + g.durationSec, 0);
    const newTotal = r.groups.reduce((sum, g) => sum + g.durationSec, 0);
    if (Math.abs(oldTotal - newTotal) > 2) return true;
  }
  if (
    existing.bitrate > 0 &&
    existing.bitrate === r.bitrate &&
    existing.clen > 0 &&
    r.clen > 0 &&
    Math.abs(existing.clen - r.clen) / existing.clen > 0.02
  ) {
    return true;
  }
  return false;
}

async function saveProgram(
  ctx: Ctx,
  videoId: string,
  r: Resolved,
): Promise<{ contentChanged: boolean }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.programs)
    .where(eq(schema.programs.videoId, videoId));
  const contentChanged = existing
    ? programContentChanged(existing, r)
    : false;
  const values = {
    videoId,
    title: r.title,
    author: r.author,
    authorId: r.authorId,
    published: r.published,
    durationSec: r.durationSec,
    bitrate: r.bitrate,
    instance: r.instance,
    streamUrl: r.streamUrl,
    clen: r.clen,
    aot: r.aot,
    sfi: r.sfi,
    channels: r.channels,
    segmentsJson: JSON.stringify(r.groups),
    scheme: SCHEME,
    storyboardsJson: JSON.stringify(r.storyboards),
    // 内容变了旧封面也可能是旧的，清掉让 ensureCover 重新取。
    ...(contentChanged ? { coverBlobKey: "" } : {}),
    updatedAt: new Date(),
    lastUsedAt: new Date(),
  };
  if (existing) {
    await db
      .update(schema.programs)
      .set(values)
      .where(eq(schema.programs.videoId, videoId));
  } else {
    await db
      .insert(schema.programs)
      .values({ ...values, createdAt: new Date() });
  }
  // 收藏里的标题/时长等元数据跟源节目同步（改名、时长变化都跟上；
  // 分类位置不动）。
  const [fav] = await db
    .select()
    .from(schema.favoritePrograms)
    .where(eq(schema.favoritePrograms.videoId, videoId));
  if (fav) {
    await db
      .update(schema.favoritePrograms)
      .set({
        title: r.title || fav.title,
        author: r.author || fav.author,
        authorId: r.authorId || fav.authorId,
        durationSec: r.durationSec || fav.durationSec,
        published: r.published || fav.published,
      })
      .where(eq(schema.favoritePrograms.videoId, videoId));
  }
  if (contentChanged) {
    // 源节目改了：已拼整档和残余片段都与新内容对不上，全部删除，
    // 这档当没下载过的新节目从零重新下载拼接，百分比重置。
    await deleteStaleProgramCache(ctx, videoId, r.groups.length);
    ctx.invalidateQueries();
  } else if (!existing) {
    // 没有存档却留着整档文件（孤儿缓存）：没法确认它和源节目一
    // 致，按过期处理删掉，重新下载拼接。
    const orphanMerged = await mergedBlobSize(ctx, videoId);
    if (orphanMerged > 0) {
      await deleteStaleProgramCache(ctx, videoId, r.groups.length);
      ctx.invalidateQueries();
      return { contentChanged: true };
    }
  }
  return { contentChanged };
}

/** 记一次「刚听过/刚用过」，缓存清理时最久没用的先清。 */
async function touchProgram(ctx: Ctx, videoId: string) {
  await ctx
    .db<typeof schema>()
    .update(schema.programs)
    .set({ lastUsedAt: new Date() })
    .where(eq(schema.programs.videoId, videoId));
}

/** 整档单文件（v3.8 拼、v3.9 拼好删片段）：全部段拼成的完整文件
 *  存这里，「下载整档」存手机和整档无缝播放共用同一份。拼好并校验
 *  成功后片段删除，只留这一份，不占双份缓存；下次播放直接播它。 */
function mergedBlobKey(videoId: string): string {
  return `download/${videoId}.aac`;
}

/** 封装好的真 .m4a 缓存（v7.0）：整档裸 ADTS 无损封装成标准
 *  M4A 容器后的文件，「下载到本地/统一下载」交给手机和外部
 *  播放器（foobar2000/VLC 等）的是这一份，名实相符。服务端
 *  拼整档时字节在内存里，顺手封装存这里复用；以前已拼好的
 *  旧整档服务端读不回 blob 字节（ctx.blobs 没有 get、getUrl
 *  只给相对地址），客户端取到整档后用同一份封装代码在手机上
 *  封装（见 prepareM4aDownload）。整档重拼/删除/源内容变化
 *  时这份缓存一并删，不留过期文件；它占的空间计入服务端音
 *  频上限，和整档/片段一起统计、一起清理。播放仍用裸 ADTS
 *  整档，不受影响。 */
function m4aBlobKey(videoId: string): string {
  return `download-m4a/${videoId}.m4a`;
}

/** 封装参数：节目存档里的 aot/sfi/channels/bitrate/duration。
 *  没存档时全传未知，封装代码用 ADTS 头兜底。 */
function aacParamsOf(
  program:
    | {
        aot: number;
        sfi: number;
        channels: number;
        bitrate: number;
        durationSec: number;
      }
    | undefined,
): AacStreamParams {
  return {
    aot: program?.aot ?? 0,
    sfi: program?.sfi ?? -1,
    channels: program?.channels ?? 0,
    durationSec: program?.durationSec ?? 0,
    bitrate: program?.bitrate ?? 0,
  };
}

async function mergedBlobSize(ctx: Ctx, videoId: string): Promise<number> {
  const head = await ctx.blobs.head(mergedBlobKey(videoId)).catch(() => null);
  return head ? head.sizeBytes || head.size || 0 : 0;
}

type PreparedRow = typeof schema.preparedSegments.$inferSelect;

/** 整档文件还可不可信：片段还全都在时，整档大小必须正好等于全部
 *  片段大小之和，对不上说明整档拼坏/截断，不能拿它当完整文件、
 *  更不能删片段。片段已删（或只剩兜底重取的几段）时没法这样验，
 *  整档存在且非空就信它（它拼好时已校验过）。 */
function mergedLooksValid(
  mergedSize: number,
  totalSegments: number,
  rows: PreparedRow[],
): boolean {
  if (mergedSize <= 0) return false;
  const v2 = rows.filter((p) => p.blobKey.startsWith("audio/v2/"));
  const covered = new Set(v2.map((p) => p.segmentIndex));
  const fullSet =
    totalSegments > 0 &&
    covered.size >= totalSegments &&
    Array.from({ length: totalSegments }, (_, i) => i).every((i) =>
      covered.has(i),
    );
  if (!fullSet) return true;
  const sum = v2
    .filter((p) => p.segmentIndex < totalSegments)
    .reduce((acc, p) => acc + p.sizeBytes, 0);
  return sum === mergedSize;
}

/** 删掉一档节目的全部片段（blob + prepared_segments 记录）。 */
async function deletePreparedSegmentRows(
  ctx: Ctx,
  videoId: string,
  rows: PreparedRow[],
): Promise<number> {
  if (rows.length === 0) return 0;
  for (const row of rows) {
    await ctx.blobs.delete(row.blobKey).catch(() => undefined);
  }
  await ctx
    .db<typeof schema>()
    .delete(schema.preparedSegments)
    .where(eq(schema.preparedSegments.videoId, videoId));
  return rows.length;
}

/** 整档已拼好后删除片段（v3.9，用户定）：只留完整文件。
 *  force=true 是刚拼好并校验过大小时用，片段全删；force=false 是
 *  事后清理已有整档节目时用，只在片段齐全且大小与整档对得上时
 *  才删——整档播放出错后兜底重取的几段是残缺集合，不在这里删，
 *  免得把正在兜底播放的段删掉。旧分段方案的残留段用不上，整档
 *  可信就一并清。返回整档是否可信。 */
async function cleanupSegmentsAfterMerged(
  ctx: Ctx,
  videoId: string,
  opts?: { force?: boolean; expectedSize?: number },
): Promise<boolean> {
  const size = await mergedBlobSize(ctx, videoId);
  if (size <= 0) return false;
  if (opts?.expectedSize && size !== opts.expectedSize) return false;
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.preparedSegments)
    .where(eq(schema.preparedSegments.videoId, videoId));
  if (rows.length === 0) return true;
  if (opts?.force) {
    await deletePreparedSegmentRows(ctx, videoId, rows);
    ctx.invalidateQueries();
    return true;
  }
  const [program] = await db
    .select()
    .from(schema.programs)
    .where(eq(schema.programs.videoId, videoId));
  let total = 0;
  try {
    const groups = JSON.parse(program?.segmentsJson ?? "[]") as AudioGroup[];
    total = Array.isArray(groups) ? groups.length : 0;
  } catch {
    total = 0;
  }
  if (!mergedLooksValid(size, total, rows)) return false;
  const v2 = rows.filter((p) => p.blobKey.startsWith("audio/v2/"));
  const covered = new Set(v2.map((p) => p.segmentIndex));
  const fullSet =
    total > 0 &&
    Array.from({ length: total }, (_, i) => i).every((i) => covered.has(i));
  if (fullSet) {
    await deletePreparedSegmentRows(ctx, videoId, rows);
    ctx.invalidateQueries();
    return true;
  }
  // 片段残缺：可能是整档出错兜底重取的段，留着；只清旧方案残留。
  const legacy = rows.filter((p) => !p.blobKey.startsWith("audio/v2/"));
  if (legacy.length > 0) {
    for (const row of legacy) {
      await ctx.blobs.delete(row.blobKey).catch(() => undefined);
      await db
        .delete(schema.preparedSegments)
        .where(
          and(
            eq(schema.preparedSegments.videoId, videoId),
            eq(schema.preparedSegments.segmentIndex, row.segmentIndex),
          ),
        );
    }
    ctx.invalidateQueries();
  }
  return true;
}

/** 源节目内容变了（或整档成孤儿没法确认）：删已拼整档、残余片段、
 *  旧封面与帧拼图，下载任务进度重置，这档当没下载过从零处理。
 *  收藏/分类/设置不动。 */
async function deleteStaleProgramCache(
  ctx: Ctx,
  videoId: string,
  newTotalSegments: number,
) {
  const db = ctx.db<typeof schema>();
  const all = await ctx.blobs.list().catch(() => []);
  for (const blob of all) {
    if (cacheBlobProgramId(blob.key) === videoId) {
      await ctx.blobs.delete(blob.key).catch(() => undefined);
    }
  }
  await ctx.blobs.delete(mergedBlobKey(videoId)).catch(() => undefined);
  await ctx.blobs.delete(m4aBlobKey(videoId)).catch(() => undefined);
  await db
    .delete(schema.preparedSegments)
    .where(eq(schema.preparedSegments.videoId, videoId));
  // 源内容变了：旧版手机本地标记一并清掉（legacy），界面
  // 发现标记没了会把本地旧文件换成新内容重新下载存入。
  await db
    .delete(schema.localStoredPrograms)
    .where(eq(schema.localStoredPrograms.videoId, videoId));
  const jobs = await db.select().from(schema.downloadJobs);
  for (const job of jobs.filter((j) => j.videoId === videoId)) {
    if (job.status === "queued" || job.status === "running") {
      await db
        .update(schema.downloadJobs)
        .set({
          doneSegments: 0,
          totalSegments: newTotalSegments,
          message:
            "发现源节目内容已变化，旧整档已删除，正在按新内容重新下载…",
          updatedAt: new Date(),
        })
        .where(eq(schema.downloadJobs.id, job.id));
    } else {
      // 已结束的旧任务记录删掉，百分比/面板不留旧状态。
      await db
        .delete(schema.downloadJobs)
        .where(eq(schema.downloadJobs.id, job.id));
    }
  }
}

/** 整档下载的文件名：用节目名，去掉文件名里不能用的字符，AAC 后缀。 */
function downloadFilename(title: string, videoId: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 80)
    .trim();
  return `${cleaned || videoId}.aac`;
}

/** 云端 range 取一段音频并重打包为 ADTS；取不到/被截断返回 null。
 *  截断的响应 remux 出来也是半段声音，存进缓存会播到一半就跳段，
 *  所以字节数不够的响应一律当失败、交给上层重试。 */
async function fetchSegmentAdts(
  streamUrl: string,
  group: AudioGroup,
  aot: number,
  sfi: number,
  channels: number,
): Promise<Uint8Array | null> {
  try {
    const res = await fetch(streamUrl, {
      signal: AbortSignal.timeout(25_000),
      headers: {
        "user-agent": DESKTOP_UA,
        range: `bytes=${group.start}-${group.end - 1}`,
      },
    });
    if (!res.ok && res.status !== 206) return null;
    let bytes = new Uint8Array(await res.arrayBuffer());
    const expected = group.end - group.start;
    if (res.status === 206) {
      if (bytes.length < expected) return null;
      if (bytes.length > expected) bytes = bytes.slice(0, expected);
    } else if (bytes.length >= group.end) {
      // 个别源忽略 Range 返回整档：切出这一段的字节范围。
      bytes = bytes.slice(group.start, group.end);
    } else {
      return null;
    }
    const adts = remuxToAdts(bytes, aot, sfi, channels);
    return adts && adts.length > 0 ? adts : null;
  } catch {
    return null;
  }
}

/** 把一段 ADTS 存进缓存 blobs 并记 prepared_segments，返回 blob key。 */
async function storePreparedSegment(
  ctx: Ctx,
  videoId: string,
  segmentIndex: number,
  adts: Uint8Array,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const key = `audio/v2/${videoId}/seg-${segmentIndex}.aac`;
  await ctx.blobs.put(key, adts, { contentType: "audio/aac" });
  const [again] = await db
    .select()
    .from(schema.preparedSegments)
    .where(
      and(
        eq(schema.preparedSegments.videoId, videoId),
        eq(schema.preparedSegments.segmentIndex, segmentIndex),
      ),
    );
  if (!again) {
    await db.insert(schema.preparedSegments).values({
      videoId,
      segmentIndex,
      blobKey: key,
      sizeBytes: adts.length,
      createdAt: new Date(),
    });
  } else if (again.blobKey !== key || again.sizeBytes !== adts.length) {
    await db
      .update(schema.preparedSegments)
      .set({ blobKey: key, sizeBytes: adts.length, createdAt: new Date() })
      .where(
        and(
          eq(schema.preparedSegments.videoId, videoId),
          eq(schema.preparedSegments.segmentIndex, segmentIndex),
        ),
      );
  }
  return key;
}

type StreamState = {
  streamUrl: string;
  aot: number;
  sfi: number;
  channels: number;
  groups: AudioGroup[];
};

/** 取一段音频的自动恢复链（v3.4 核心）：存档流地址先取、退避重试；
 *  还不行就重新解析（换新签名地址，解析本身会切换可用实例、换音频
 *  格式）再取、再退避重试；第二轮重新解析后再取。全部失败才返回
 *  null。成功时把最新流状态带回，调用方后续段直接用新地址。 */
async function fetchSegmentWithRecovery(
  ctx: Ctx,
  videoId: string,
  segmentIndex: number,
  state: StreamState,
  rotation = 0,
): Promise<{ adts: Uint8Array; state: StreamState } | null> {
  let current = state;
  const tryFetch = async (): Promise<Uint8Array | null> => {
    const group =
      current.groups[segmentIndex] ??
      current.groups.reduce<AudioGroup | null>((best, g) => {
        const target = state.groups[segmentIndex]?.startSec ?? 0;
        if (!best) return g;
        return Math.abs(g.startSec - target) <
          Math.abs(best.startSec - target)
          ? g
          : best;
      }, null);
    if (!group) return null;
    return fetchSegmentAdts(
      current.streamUrl,
      group,
      current.aot,
      current.sfi,
      current.channels,
    );
  };
  // 1) 存档地址：偶发网络抖动退避重试一次。
  let adts = await tryFetch();
  if (adts) return { adts, state: current };
  await sleep(700);
  adts = await tryFetch();
  if (adts) return { adts, state: current };
  // 2) 两轮重新解析：签名过期/被拒/实例抽风时换新地址（可能换实例、
  //    换音频格式），每轮解析后取两次（第二次退避 2 秒）。rotation 是
  //    客户端持续重试的轮次，逐轮递增，实例/格式随之轮换。
  for (let round = 0; round < 2; round += 1) {
    const resolved = await resolveProgram(
      videoId,
      rotation * 2 + round,
    ).catch(() => null);
    if (resolved) {
      await saveProgram(ctx, videoId, resolved).catch(() => undefined);
      current = {
        streamUrl: resolved.streamUrl,
        aot: resolved.aot,
        sfi: resolved.sfi,
        channels: resolved.channels,
        groups: resolved.groups,
      };
      adts = await tryFetch();
      if (adts) return { adts, state: current };
      await sleep(2_000);
      adts = await tryFetch();
      if (adts) return { adts, state: current };
    } else if (round === 0) {
      // 解析全失败也别放弃：等一等用存档地址再取一次，第二轮再解析。
      await sleep(2_000);
      adts = await tryFetch();
      if (adts) return { adts, state: current };
    }
  }
  return null;
}

type FetchedSegment = { adts: Uint8Array; state: StreamState; key: string };

/** 同一段同时只取一次并存进缓存：客户端看门狗判定一次取段请求挂住、
 *  自动重试时，重试直接接上正在跑的那次（它成功后段已进缓存），
 *  不重复向音频源下载同一段、也不叠多条恢复链。预下载、整档补段、
 *  播放预取、服务端拼整档共用。取完（成败都）即释放。 */
const segmentFetchInFlight = new Map<
  string,
  Promise<FetchedSegment | null>
>();
function fetchAndStoreSegment(
  ctx: Ctx,
  videoId: string,
  segmentIndex: number,
  state: StreamState,
  rotation = 0,
): Promise<FetchedSegment | null> {
  const flightKey = `${videoId}:${segmentIndex}`;
  const existing = segmentFetchInFlight.get(flightKey);
  if (existing) return existing;
  const task = (async (): Promise<FetchedSegment | null> => {
    const got = await fetchSegmentWithRecovery(ctx, videoId, segmentIndex, state, rotation);
    if (!got) return null;
    const key = await storePreparedSegment(ctx, videoId, segmentIndex, got.adts);
    return { adts: got.adts, state: got.state, key };
  })().finally(() => {
    if (segmentFetchInFlight.get(flightKey) === task) {
      segmentFetchInFlight.delete(flightKey);
    }
  });
  segmentFetchInFlight.set(flightKey, task);
  return task;
}

/** Fetch the cover image server-side into this space's blobs (once per
 *  program), so the phone only ever loads our own copy. Failure is
 *  non-fatal: the player shows a title placeholder instead. */
async function ensureCover(ctx: Ctx, videoId: string, sourceUrl: string) {
  if (!sourceUrl) return;
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.programs)
    .where(eq(schema.programs.videoId, videoId));
  if (!row) return;
  if (row.coverBlobKey) {
    const head = await ctx.blobs.head(row.coverBlobKey).catch(() => null);
    if (head) return;
  }
  try {
    const res = await fetch(sourceUrl, {
      signal: AbortSignal.timeout(15_000),
      headers: { "user-agent": DESKTOP_UA, accept: "image/*" },
    });
    if (!res.ok) return;
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.startsWith("image/")) return;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > 5_000_000) return;
    const ext = contentType.includes("png")
      ? "png"
      : contentType.includes("webp")
        ? "webp"
        : "jpg";
    const key = `cover/${videoId}.${ext}`;
    await ctx.blobs.put(key, bytes, { contentType });
    await db
      .update(schema.programs)
      .set({ coverBlobKey: key })
      .where(eq(schema.programs.videoId, videoId));
  } catch {
    // 封面取不到不挡播放，界面显示标题占位。
  }
}

/** 封面获取不阻塞播放/下载（v5.3，用户定息屏不要封面）：
 *  后台下载队列/拼整档（advanceDownloadQueue/buildMergedAudio，
 *  手机息屏时也在云端跑）不再取封面；封面只在亮屏点播/收藏
 *  解析时后台补取，解析不等它完成就返回节目信息让界面准备
 *  音频，界面亮屏后台刷新拿到封面地址后再存手机本地，不让
 *  一张图挡住出声。 */
function ensureCoverInBackground(
  ctx: Ctx,
  videoId: string,
  sourceUrl: string,
) {
  void ensureCover(ctx, videoId, sourceUrl).catch(() => undefined);
}

/** 从频道链接 / 裸频道 ID 里认出频道 ID（UC 开头共 24 位）。 */
export function parseChannelId(input: string): string | null {
  const text = input.trim();
  if (/^UC[\w-]{22}$/.test(text)) return text;
  const match = text.match(/youtube\.com\/channel\/(UC[\w-]{22})(?:[/?&#]|$)/);
  return match?.[1] ?? null;
}

/** 认出频道链接的各种形态：/channel/UC…、/@handle、/c/名称、/user/名称、
 *  裸 @handle、裸频道 ID。返回可交给实例 resolveurl 的标准频道地址，
 *  或已知的频道 ID；都不是频道链接时返回 null。 */
function parseChannelRef(
  input: string,
): { channelId: string } | { channelUrl: string } | null {
  const direct = parseChannelId(input);
  if (direct) return { channelId: direct };
  const text = input.trim();
  const handle = text.match(
    /(?:youtube\.com\/)?(@[\w.-]{3,30})(?:[/?&#]|$)/,
  );
  if (handle?.[1] && (text.startsWith("@") || text.includes("youtube.com/"))) {
    return { channelUrl: `https://www.youtube.com/${handle[1]}` };
  }
  const named = text.match(
    /youtube\.com\/(c|user)\/([^/?&#\s]+)(?:[/?&#]|$)/,
  );
  if (named?.[1] && named[2]) {
    return {
      channelUrl: `https://www.youtube.com/${named[1]}/${named[2]}`,
    };
  }
  return null;
}

/** 经 Invidious 实例取一个 JSON 接口（已知实例优先，失败再动态发现；
 *  一整轮全失败时退避后再试一轮，和节目解析同一套恢复策略）。 */
async function fetchInstanceJson(
  path: string,
): Promise<{ instance: string; data: unknown } | null> {
  const tryInstance = async (instance: string) => {
    const res = await fetch(`${instance}${path}`, {
      signal: AbortSignal.timeout(15_000),
      headers: { "user-agent": DESKTOP_UA, accept: "application/json" },
    });
    if (!res.ok) return null;
    return { instance, data: (await res.json()) as unknown };
  };
  for (let round = 0; round < 2; round += 1) {
    if (round > 0) await sleep(1_200);
    const candidates = [...KNOWN_INSTANCES];
    for (let i = 0; i < 4; i += 1) {
      if (i === KNOWN_INSTANCES.length) {
        for (const instance of await discoverInstances()) {
          if (!candidates.includes(instance)) candidates.push(instance);
        }
      }
      const instance = candidates[i];
      if (!instance) break;
      try {
        const got = await tryInstance(instance);
        if (got) return got;
      } catch {
        // 试下一个实例
      }
    }
  }
  return null;
}

/** 把频道链接（/channel/UC…、/@handle、/c/名称、裸 @handle、裸 ID）
 *  解析成频道 ID；@handle 等形态经实例 resolveurl 换成 UC ID
 *  （2026-12-22 实测返回 ucid）。不是频道链接或解析不到返回 null。 */
async function resolveChannelRef(input: string): Promise<string | null> {
  const ref = parseChannelRef(input);
  if (!ref) return null;
  if ("channelId" in ref) return ref.channelId;
  const got = await fetchInstanceJson(
    `/api/v1/resolveurl?url=${encodeURIComponent(ref.channelUrl)}`,
  );
  if (!got) return null;
  const ucid = String(asRecord(got.data).ucid ?? "");
  return /^UC[\w-]{22}$/.test(ucid) ? ucid : null;
}

type ChannelInfo = { name: string; avatarSourceUrl: string };

function pickAvatarUrl(thumbs: unknown, instance: string): string {
  const list = Array.isArray(thumbs) ? thumbs.map(asRecord) : [];
  // 约 176px 的头像足够列表显示，又不占太多空间。
  const sorted = list
    .filter((t) => typeof t.url === "string")
    .sort(
      (a, b) =>
        Math.abs(Number(a.width) - 176) - Math.abs(Number(b.width) - 176),
    );
  const chosen = sorted[0];
  if (!chosen || typeof chosen.url !== "string") return "";
  try {
    const u = new URL(chosen.url, instance);
    return u.protocol === "https:" && !isPrivateHost(u.hostname)
      ? u.toString()
      : "";
  } catch {
    return "";
  }
}

async function fetchChannelInfo(
  channelId: string,
): Promise<ChannelInfo | null> {
  const got = await fetchInstanceJson(`/api/v1/channels/${channelId}`);
  if (!got) return null;
  const data = asRecord(got.data);
  const name = String(data.author ?? "").trim();
  if (!name) return null;
  return {
    name,
    avatarSourceUrl: pickAvatarUrl(data.authorThumbnails, got.instance),
  };
}

/** 把频道头像转存到本空间 blobs，手机只加载自有副本；失败不挡收藏。 */
async function ensureChannelAvatar(
  ctx: Ctx,
  channelId: string,
  sourceUrl: string,
) {
  if (!sourceUrl) return;
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.favoriteChannels)
    .where(eq(schema.favoriteChannels.channelId, channelId));
  if (!row) return;
  if (row.avatarBlobKey) {
    const head = await ctx.blobs.head(row.avatarBlobKey).catch(() => null);
    if (head) return;
  }
  try {
    const res = await fetch(sourceUrl, {
      signal: AbortSignal.timeout(15_000),
      headers: { "user-agent": DESKTOP_UA, accept: "image/*" },
    });
    if (!res.ok) return;
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.startsWith("image/")) return;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > 2_000_000) return;
    const ext = contentType.includes("png")
      ? "png"
      : contentType.includes("webp")
        ? "webp"
        : "jpg";
    const key = `channel/${channelId}.${ext}`;
    await ctx.blobs.put(key, bytes, { contentType });
    await db
      .update(schema.favoriteChannels)
      .set({ avatarBlobKey: key })
      .where(eq(schema.favoriteChannels.channelId, channelId));
  } catch {
    // 头像取不到就显示频道名首字占位。
  }
}

// ---- 设置与上限 -----------------------------------------------------
// v5.9（用户定）：拼接成整档后只删除片段，整档一直保留在服务端；
// 下载到手机或发到聊天都不删除服务端整档。用户可在「音频文件
// 空间管理」查看并删除服务端整档/片段。服务端音频总存储上限
// 默认 3072MB（3GB）、保存节目上限默认 300 档，都可改、填 0
// 不限制；任一超过，按最早下载的整档先删服务端音频（正在听/
// 刚解析的不清），不删收藏。播放时只备一份到手机内存，不落盘
// 存 Muse 管理的手机本地存储（旧 localLimit* 设置行忽略）。

const DEFAULT_CACHE_LIMIT_MB = 3072;
const DEFAULT_PROGRAM_LIMIT = 300;
const OLD_DEFAULT_CACHE_LIMIT_MB = 2048;
const OLD_DEFAULT_PROGRAM_LIMIT = 30;
const SERVER_AUDIO_LIMITS_V59_KEY = "serverAudioLimitsV59";

type AppSettings = {
  /** 服务端音频总存储上限（MB，默认 3072 即 3GB）。 */
  cacheLimitMb: number;
  /** 服务端保存节目上限（档，默认 300）。 */
  programLimit: number;
  /** 允许 AI 推荐：默认开启（用户定），设置里可关。 */
  aiRecommendEnabled: boolean;
  /** 推荐条件：用户在设置里描述想让 AI 推荐什么样的节目/频道；
   *  空字符串表示没写，按收藏与收听习惯推荐。 */
  aiRecommendCriteria: string;
  /** 外部播放器（v5.5 旧设置，v5.7 起停用）：外部播放器路线
   *  实测走不通（拿不到 https 直链、跳转被 WebView 拦），界
   *  面已改「发到聊天息屏听」；字段保留只为兼容旧存值，不再
   *  显示、也不影响任何行为。 */
  externalPlayer: "vlc" | "infuse" | "nplayer";
};

async function readSettings(ctx: Ctx): Promise<AppSettings> {
  const rows = await ctx.db<typeof schema>().select().from(schema.settings);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const num = (key: string, fallback: number) => {
    const raw = map.get(key);
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  };
  // v5.9 一次性迁移旧默认值：以前保存设置时会把 2048MB/30 档
  // 写进数据库，只改代码默认值的话老用户仍看到旧上限。未迁移
  // 前，缺失/无效或正好等于旧默认的值换成 3072MB/300 档；用户
  // 自己改过的其他值原样保留。迁移标记写好后，用户以后再把
  // 上限改回 2048/30 也不会被再次改掉。
  if (map.get(SERVER_AUDIO_LIMITS_V59_KEY) !== "1") {
    const cacheRaw = map.get("cacheLimitMb");
    const cacheValue = Number(cacheRaw);
    if (
      cacheRaw === undefined ||
      cacheRaw.trim() === "" ||
      !Number.isFinite(cacheValue) ||
      cacheValue < 0 ||
      Math.floor(cacheValue) === OLD_DEFAULT_CACHE_LIMIT_MB
    ) {
      map.set("cacheLimitMb", String(DEFAULT_CACHE_LIMIT_MB));
      await writeSettingValue(
        ctx,
        "cacheLimitMb",
        String(DEFAULT_CACHE_LIMIT_MB),
      );
    }
    const programRaw = map.get("programLimit");
    const programValue = Number(programRaw);
    if (
      programRaw === undefined ||
      programRaw.trim() === "" ||
      !Number.isFinite(programValue) ||
      programValue < 0 ||
      Math.floor(programValue) === OLD_DEFAULT_PROGRAM_LIMIT
    ) {
      map.set("programLimit", String(DEFAULT_PROGRAM_LIMIT));
      await writeSettingValue(
        ctx,
        "programLimit",
        String(DEFAULT_PROGRAM_LIMIT),
      );
    }
    map.set(SERVER_AUDIO_LIMITS_V59_KEY, "1");
    await writeSettingValue(ctx, SERVER_AUDIO_LIMITS_V59_KEY, "1");
  }
  return {
    cacheLimitMb: num("cacheLimitMb", DEFAULT_CACHE_LIMIT_MB),
    programLimit: num("programLimit", DEFAULT_PROGRAM_LIMIT),
    // 没存过这个参数就是默认勾选（开启）；只有明确存了 "0" 才算关掉。
    aiRecommendEnabled: map.get("aiRecommendEnabled") !== "0",
    aiRecommendCriteria: map.get("aiRecommendCriteria") ?? "",
    externalPlayer:
      map.get("externalPlayer") === "infuse"
        ? "infuse"
        : map.get("externalPlayer") === "nplayer"
          ? "nplayer"
          : "vlc",
  };
}

async function writeSettingValue(ctx: Ctx, key: string, value: string) {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, key));
  if (existing) {
    await db
      .update(schema.settings)
      .set({ value })
      .where(eq(schema.settings.key, key));
  } else {
    await db.insert(schema.settings).values({ key, value });
  }
}


/** v6.4 发聊天息屏听子任务状态：已拼好立即发、没拼好补发是
 * 两个并行后台任务，分别记完成没有，全部完成前小窗口一直
 * 显示处理中；任一子任务超过 2 小时没完成就如实提示可能中
 * 断。存在 settings 表，不用新表。 */
type ChatAudioTaskState = {
  atMs: number;
  parts: ("ready" | "pending")[];
  done: ("ready" | "pending")[];
};
async function readChatAudioTaskState(
  ctx: Ctx,
): Promise<ChatAudioTaskState | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "chatAudioTaskState"));
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as ChatAudioTaskState;
    if (
      typeof parsed.atMs !== "number" ||
      !Array.isArray(parsed.parts) ||
      !Array.isArray(parsed.done)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
async function writeChatAudioTaskState(
  ctx: Ctx,
  state: ChatAudioTaskState,
) {
  await writeSettingValue(ctx, "chatAudioTaskState", JSON.stringify(state));
}

/** v6.6 一键拷贝、v6.7 剪短（用户定）：后台把节目备成 .m4a
 * 并在小气泡回复清单后，这条回复下面有一个「一键拷贝」按
 * 钮，拷的指令文字只保留最必要的四样——把备好的节目发到这
 * 个聊天、文件位置、节目清单、逐档先发节目名再发附件；详
 * 细流程、平台限制、备文件办法全部放在界面「?」帮助里，
 * 不要再把说明加回拷贝文字。文件位置只写一次目录（文件名
 * 一般就是节目名+.m4a）；只有备好文件名和节目名对不上时
 * （去掉不合法字符），才在那一档后面补文件名，免得找不到
 * 文件。指令文字由服务端按备好清单统一生成，不靠后台任务
 * 自由发挥，保证格式和节目名准确。 */
type PreparedChatProgram = { title: string; path: string };
function buildChatAudioCopyText(programs: PreparedChatProgram[]): string {
  const seen = new Set<string>();
  const items = programs.filter((p) => {
    const title = p.title.trim();
    if (!title || seen.has(title)) return false;
    seen.add(title);
    return true;
  });
  if (items.length === 0) return "";
  const lines = items.map((p, idx) => {
    const title = p.title.trim();
    const fileName = p.path.trim().split("/").pop() ?? "";
    const suffix =
      fileName && fileName !== `${title}.m4a` ? `（文件：${fileName}）` : "";
    return `${idx + 1}. 「${title}」${suffix}`;
  });
  return [
    "把听油管备好的节目发到这个聊天。",
    "文件位置：~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/",
    "逐档先发节目名，再发附件。",
    ...lines,
  ].join("\n");
}

/** v6.8 做分享链接（用户定）：空间生成不了公开 https 链接
 * （blobs 地址是 hatch-spaces:// 内部协议，空间外打不开），
 * 和发聊天同一套办法——点「做分享链接」自动拷贝精简指令、
 * 后台备好 .m4a 文件，用户回 Muse 聊天室粘贴发送，当前
 * 聊天的 Muse 把备好的音频传到 Muse 文件存储生成分享链
 * 接发回聊天，并说明谁拿到链接谁能打开、链接会过期。拷贝
 * 文字同样只保留最必要的几样，详细流程在界面「?」帮助
 * 「做分享链接给亲友」一段，不要把说明加回拷贝文字。 */
function buildShareLinkCopyText(programs: PreparedChatProgram[]): string {
  const seen = new Set<string>();
  const items = programs.filter((p) => {
    const title = p.title.trim();
    if (!title || seen.has(title)) return false;
    seen.add(title);
    return true;
  });
  if (items.length === 0) return "";
  const lines = items.map((p, idx) => {
    const title = p.title.trim();
    const fileName = p.path.trim().split("/").pop() ?? "";
    const suffix =
      fileName && fileName !== `${title}.m4a` ? `（文件：${fileName}）` : "";
    return `${idx + 1}. 「${title}」${suffix}`;
  });
  return [
    "把听油管备好的节目做成分享链接发给我。",
    "文件位置：~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/",
    "上传到 Muse 文件存储生成分享链接，链接和节目名一起发，说明谁拿到链接谁能打开、链接会过期。",
    ...lines,
  ].join("\n");
}

/** v6.7：v6.7 之前存进 chat_messages.copy_text 的是带一大段
 * 说明的旧拷贝文字。读出来给界面时按清单行（节目名+视频
 * ID/文件）现生成剪短版，不改数据库里的旧行；认不出清单的
 * 原样返回，不丢信息。 */
function shortenStoredChatAudioCopyText(copyText: string): string {
  if (!copyText.startsWith("把听油管备好的节目发到这个聊天")) {
    return copyText;
  }
  const lines: string[] = [];
  for (const line of copyText.split("\n")) {
    const match = line.match(/^\d+\.\s*「(.+?)」(?:（(.+?)）)?\s*$/);
    if (!match) continue;
    const title = (match[1] ?? "").trim();
    if (!title) continue;
    let suffix = (match[2] ?? "").trim();
    // 旧版每档后面写的是完整文件路径，只留文件名。
    if (suffix.startsWith("文件：")) {
      const fileName = suffix.slice("文件：".length).split("/").pop() ?? "";
      suffix = fileName && fileName !== `${title}.m4a` ? `文件：${fileName}` : "";
    }
    lines.push(
      `${lines.length + 1}. 「${title}」${suffix ? `（${suffix}）` : ""}`,
    );
  }
  if (lines.length === 0) return copyText;
  return [
    "把听油管备好的节目发到这个聊天。",
    "文件位置：~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/",
    "逐档先发节目名，再发附件。",
    ...lines,
  ].join("\n");
}

/** v6.6 旧回复补按钮：v6.6 之前备好的清单回复没有存拷贝文字，
 * 但回复里写了备好文件的完整路径（…/chat-audio/<节目名>.m4a），
 * 从路径认出备好了哪些节目，现生成拷贝文字，旧回复下面同样
 * 有「一键拷贝」按钮，用户不用重新点「发聊天息屏听」。只认
 * Muse 的回复、且回复里确实说了备好，避免普通聊天误出按钮。 */
function deriveChatAudioCopyText(role: string, content: string): string {
  if (role !== "muse") return "";
  // 已经发到聊天、明确说不要重复发的旧回复不再出按钮，免得
  // 用户误点重复发一遍。
  if (content.includes("请勿重复") || content.includes("不要重复发")) {
    return "";
  }
  if (
    !content.includes("备好") &&
    !content.includes("已备") &&
    !(content.includes("拼好") && content.includes("chat-audio/"))
  ) {
    return "";
  }
  const programs: PreparedChatProgram[] = [];
  // 文件名就是节目名，可能带空格和【】（）？等标点，只以 .m4a
  // 结尾为界，不拿标点截断。
  const re = /([~\/\w.-]*chat-audio\/[^\n\r"'`]+?\.m4a)/g;
  for (const match of content.matchAll(re)) {
    const path = (match[1] ?? "").trim();
    const fileName = path.split("/").pop() ?? "";
    const title = fileName.replace(/\.m4a$/i, "").trim();
    if (title) programs.push({ title, path });
  }
  // v6.8：做分享链接的备好回复正文会写「分享链接」，认出来
  // 就生成分享指令，别生成发附件的指令让用户粘错。
  return content.includes("分享链接")
    ? buildShareLinkCopyText(programs)
    : buildChatAudioCopyText(programs);
}

async function writeSettings(ctx: Ctx, next: AppSettings) {
  for (const [key, value] of [
    ["cacheLimitMb", String(next.cacheLimitMb)],
    ["programLimit", String(next.programLimit)],
    ["aiRecommendEnabled", next.aiRecommendEnabled ? "1" : "0"],
    ["aiRecommendCriteria", next.aiRecommendCriteria],
    ["externalPlayer", next.externalPlayer],
    [SERVER_AUDIO_LIMITS_V59_KEY, "1"],
  ] as const) {
    await writeSettingValue(ctx, key, value);
  }
}

/** 缓存 blob 属于哪档节目：audio/v2/<id>/…、audio/<id>/…（旧方案）、
 *  cover/<id>.jpg、storyboard/<id>/…、download/<id>.aac（拼好的整档
 *  文件）、download-m4a/<id>.m4a（v7.0 封装好的真 m4a 缓存）。
 *  频道头像等不算节目缓存。 */
function cacheBlobProgramId(key: string): string | null {
  const parts = key.split("/");
  if (parts[0] === "audio") {
    const id = parts[1] === "v2" ? parts[2] : parts[1];
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (parts[0] === "download" && parts[1]) {
    const id = parts[1].replace(/\.[a-z]+$/i, "");
    return /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (parts[0] === "download-m4a" && parts[1]) {
    const id = parts[1].replace(/\.[a-z]+$/i, "");
    return /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (parts[0] === "cover" && parts[1]) {
    const id = parts[1].replace(/\.[a-z]+$/i, "");
    return /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (parts[0] === "storyboard" && parts[1]) {
    return /^[\w-]{11}$/.test(parts[1]) ? parts[1] : null;
  }
  return null;
}

type CacheUsage = {
  /** 服务端音频总占用（整档 + 片段，不含封面/帧拼图）。 */
  usedBytes: number;
  /** 服务端已有音频文件的节目数。 */
  cachedPrograms: number;
  /** 超限清理顺序：已拼整档在前（最早下载的整档先删），
   *  只有片段的节目随后；同类按节目最早下载时间排。 */
  oldestFirst: {
    videoId: string;
    title: string;
    hasMerged: boolean;
    audioBytes: number;
  }[];
  /** 每档节目在服务端的音频 blob（只含整档/片段）。 */
  audioBlobsByProgram: Map<string, { key: string; size: number }[]>;
  /** 服务端已拼好整档的节目。 */
  mergedPrograms: Set<string>;
  /** 计入服务端音频总存储上限的字节数（整档 + 片段）。 */
  enforceableBytes: number;
  /** 计入服务端保存节目上限的节目数。 */
  enforceablePrograms: number;
};

async function cacheUsage(ctx: Ctx): Promise<CacheUsage> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.programs);
  const rowByVideo = new Map(rows.map((r) => [r.videoId, r]));
  const audioBlobsByProgram = new Map<
    string,
    { key: string; size: number }[]
  >();
  const audioBytesByProgram = new Map<string, number>();
  const audioCreatedAtByProgram = new Map<string, number>();
  const mergedPrograms = new Set<string>();
  const all = await ctx.blobs.list().catch(() => []);
  for (const blob of all) {
    const isAudio =
      blob.key.startsWith("audio/") ||
      blob.key.startsWith("download/") ||
      blob.key.startsWith("download-m4a/");
    if (!isAudio) continue;
    const videoId = cacheBlobProgramId(blob.key);
    if (!videoId) continue;
    const size = blob.sizeBytes || blob.size || 0;
    if (size <= 0) continue;
    if (blob.key.startsWith("download/")) mergedPrograms.add(videoId);
    const list = audioBlobsByProgram.get(videoId) ?? [];
    list.push({ key: blob.key, size });
    audioBlobsByProgram.set(videoId, list);
    audioBytesByProgram.set(
      videoId,
      (audioBytesByProgram.get(videoId) ?? 0) + size,
    );
    const createdAtMs = blob.createdAtMs || 0;
    if (createdAtMs > 0) {
      const previous = audioCreatedAtByProgram.get(videoId);
      if (previous === undefined || createdAtMs < previous) {
        audioCreatedAtByProgram.set(videoId, createdAtMs);
      }
    }
  }
  const oldestFirst = [...audioBytesByProgram.entries()]
    .map(([videoId, audioBytes]) => {
      const row = rowByVideo.get(videoId);
      return {
        videoId,
        title: row?.title ?? videoId,
        hasMerged: mergedPrograms.has(videoId),
        audioBytes,
        sortTime:
          row?.createdAt?.getTime() ??
          audioCreatedAtByProgram.get(videoId) ??
          0,
        lastUsedTime: row?.lastUsedAt?.getTime() ?? 0,
      };
    })
    .sort(
      (a, b) =>
        Number(b.hasMerged) - Number(a.hasMerged) ||
        a.sortTime - b.sortTime ||
        a.lastUsedTime - b.lastUsedTime ||
        a.title.localeCompare(b.title),
    )
    .map(({ videoId, title, hasMerged, audioBytes }) => ({
      videoId,
      title,
      hasMerged,
      audioBytes,
    }));
  const enforceableBytes = [...audioBytesByProgram.values()].reduce(
    (sum, size) => sum + size,
    0,
  );
  const enforceablePrograms = audioBytesByProgram.size;
  return {
    usedBytes: enforceableBytes,
    cachedPrograms: enforceablePrograms,
    oldestFirst,
    audioBlobsByProgram,
    mergedPrograms,
    enforceableBytes,
    enforceablePrograms,
  };
}

/** 服务端音频超过总存储或节目数任一上限时，按最早下载的整档
 *  先删服务端音频（整档/片段），直到回到上限内；只有片段的
 *  节目在整档之后。protectVideoId 是正在听/刚解析的节目，永不
 *  清它。只删服务端音频文件和片段记录，不删节目收藏、分类、
 *  频道收藏、最近播放、封面或节目元数据。下载到手机、发到聊天
 *  本身不会调用这里，也不会删除服务端整档。 */
async function enforceCacheLimits(
  ctx: Ctx,
  protectVideoId = "",
): Promise<{ clearedPrograms: number; usedBytes: number; cachedPrograms: number }> {
  const settings = await readSettings(ctx);
  const usage = await cacheUsage(ctx);
  let usedBytes = usage.enforceableBytes;
  let cachedPrograms = usage.enforceablePrograms;
  const byteLimit =
    settings.cacheLimitMb > 0 ? settings.cacheLimitMb * 1024 * 1024 : Infinity;
  const countLimit =
    settings.programLimit > 0 ? settings.programLimit : Infinity;
  let clearedPrograms = 0;
  const db = ctx.db<typeof schema>();
  for (const victim of usage.oldestFirst) {
    if (usedBytes <= byteLimit && cachedPrograms <= countLimit) break;
    if (victim.videoId === protectVideoId) continue;
    const blobs = usage.audioBlobsByProgram.get(victim.videoId) ?? [];
    if (blobs.length === 0 || victim.audioBytes <= 0) continue;
    const prepared = await db
      .select()
      .from(schema.preparedSegments)
      .where(eq(schema.preparedSegments.videoId, victim.videoId));
    const keys = new Set([
      ...blobs.map((b) => b.key),
      ...prepared.map((p) => p.blobKey),
      mergedBlobKey(victim.videoId),
      m4aBlobKey(victim.videoId),
    ]);
    for (const key of keys) {
      await ctx.blobs.delete(key).catch(() => undefined);
    }
    usedBytes -= victim.audioBytes;
    await db
      .delete(schema.preparedSegments)
      .where(eq(schema.preparedSegments.videoId, victim.videoId));
    cachedPrograms -= 1;
    clearedPrograms += 1;
  }
  if (clearedPrograms > 0) ctx.invalidateQueries();
  return { clearedPrograms, usedBytes, cachedPrograms };
}

const settingsView = z.object({
  // 服务端音频上限（小齿轮设置）：总存储上限 MB（默认 3072，
  // 即 3GB）与保存节目上限档数（默认 300），0 表示不限制。
  // 超过任一上限，按最早下载的整档先删服务端音频。
  cacheLimitMb: z.number(),
  programLimit: z.number(),
  aiRecommendEnabled: z.boolean(),
  aiRecommendCriteria: z.string(),
  // 外部播放器旧设置（v5.7 起停用，仅兼容旧存值）。
  externalPlayer: z.enum(["vlc", "infuse", "nplayer"]),
  defaultCacheLimitMb: z.number(),
  defaultProgramLimit: z.number(),
  // 服务端音频当前占用与已有音频文件的节目数。
  usedBytes: z.number(),
  cachedPrograms: z.number(),
  cachedBytes: z.number(),
  cachedProgramCount: z.number(),
  message: z.string(),
});

async function settingsViewOf(
  ctx: Ctx,
  message: string,
): Promise<z.infer<typeof settingsView>> {
  const settings = await readSettings(ctx);
  const usage = await cacheUsage(ctx);
  return {
    cacheLimitMb: settings.cacheLimitMb,
    programLimit: settings.programLimit,
    aiRecommendEnabled: settings.aiRecommendEnabled,
    aiRecommendCriteria: settings.aiRecommendCriteria,
    externalPlayer: settings.externalPlayer,
    defaultCacheLimitMb: DEFAULT_CACHE_LIMIT_MB,
    defaultProgramLimit: DEFAULT_PROGRAM_LIMIT,
    usedBytes: usage.usedBytes,
    cachedPrograms: usage.cachedPrograms,
    cachedBytes: usage.enforceableBytes,
    cachedProgramCount: usage.enforceablePrograms,
    message,
  };
}

const favoriteProgramView = z.object({
  videoId: z.string(),
  title: z.string(),
  author: z.string(),
  authorId: z.string(),
  durationSec: z.number(),
  published: z.number(),
  // 节目分类 id；0 = 未分类。
  categoryId: z.number(),
  // 预下载状态：总段数（还没解析过为 0）、已下载到缓存的段数、已占字节。
  // 整档已拼好时 cachedSegments 等于总段数（100%），片段已删除，
  // cachedBytes 是整档文件大小。
  totalSegments: z.number(),
  cachedSegments: z.number(),
  cachedBytes: z.number(),
  // 整档完整文件已拼好（片段已删，下次播放直接播整档）。
  hasMerged: z.boolean(),
  // 已拼好的完整音频文件地址（hasMerged 时非空）：点播放先播它
  // 出声，后台把整档备到手机内存。
  mergedUrl: z.string(),
  // AI推荐的节目带推荐理由和添加时间（毫秒）；不是 AI 推荐的为空/0。
  aiReason: z.string(),
  aiAddedAtMs: z.number(),
});

const categoryView = z.object({
  id: z.number(),
  name: z.string(),
  // 父分类 id；0 = 最外层。分类可嵌套，里面能再建子分类。
  parentId: z.number(),
  // 这个分类连同子分类里一共多少档节目。
  count: z.number(),
  // 最外层的「AI推荐」文件夹（Muse 后台推荐的节目放这里）。
  isAi: z.boolean(),
});

const favoriteChannelView = z.object({
  channelId: z.string(),
  // 显示名：用户改过的显示名优先，没改过就是油管真名（v6.2 频道
  // 当分类文件夹，改名只改听油管里显示的名字）。
  name: z.string(),
  // 油管真名，改名不改它；displayName 为空表示没改过显示名。
  trueName: z.string(),
  displayName: z.string(),
  // 频道文件夹放在哪个节目分类下面；0 = 频道收藏顶层。
  parentCategoryId: z.number(),
  avatarUrl: z.string(),
});

/** 频道显示名：改过的显示名优先，否则油管真名。 */
function channelDisplayName(row: { name: string; displayName?: string }): string {
  return row.displayName?.trim() ? row.displayName : row.name;
}

/** 每档节目的预下载状态：解析过的节目有分段表（总段数），已备好的段在
 *  prepared_segments 里（只算当前分段方案 audio/v2 的段）。整档已拼好
 *  的节目（v3.9）片段已删除，状态按整档算：已下载段数=总段数
 *  （100%）、字节=整档大小；以前已拼整档但片段还没删的，这里顺手
 *  清理片段（大小对得上才删）。节目收藏清单和频道节目清单共用，
 *  两个列表行右边的下载按钮状态一致。 */
async function cacheStateByVideo(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const programRows = await db.select().from(schema.programs);
  const totalByVideo = new Map<string, number>();
  for (const p of programRows) {
    if (p.scheme !== SCHEME) continue;
    try {
      const groups = JSON.parse(p.segmentsJson) as AudioGroup[];
      if (Array.isArray(groups)) totalByVideo.set(p.videoId, groups.length);
    } catch {
      // 分段表坏了就当没解析过，预下载时会重新解析。
    }
  }
  const preparedRows = await db.select().from(schema.preparedSegments);
  const rowsByVideo = new Map<string, PreparedRow[]>();
  for (const seg of preparedRows) {
    const list = rowsByVideo.get(seg.videoId) ?? [];
    list.push(seg);
    rowsByVideo.set(seg.videoId, list);
  }
  const mergedByVideo = new Map<string, number>();
  const allBlobs = await ctx.blobs.list().catch(() => []);
  for (const blob of allBlobs) {
    if (!blob.key.startsWith("download/")) continue;
    const videoId = cacheBlobProgramId(blob.key);
    const size = blob.sizeBytes || blob.size || 0;
    if (videoId && size > 0) mergedByVideo.set(videoId, size);
  }
  const cachedByVideo = new Map<
    string,
    { count: number; bytes: number; hasMerged: boolean; mergedUrl: string }
  >();
  const videoIds = new Set([
    ...totalByVideo.keys(),
    ...rowsByVideo.keys(),
    ...mergedByVideo.keys(),
  ]);
  for (const videoId of videoIds) {
    const total = totalByVideo.get(videoId) ?? 0;
    const rows = rowsByVideo.get(videoId) ?? [];
    const mergedSize = mergedByVideo.get(videoId) ?? 0;
    if (mergedSize > 0 && total > 0 && mergedLooksValid(mergedSize, total, rows)) {
      // 已有整档的旧节目片段还没删的，清理掉只留整档。
      await cleanupSegmentsAfterMerged(ctx, videoId);
      cachedByVideo.set(videoId, {
        count: total,
        bytes: mergedSize,
        hasMerged: true,
        mergedUrl: await ctx.blobs.getUrl(mergedBlobKey(videoId)),
      });
      continue;
    }
    const v2 = rows.filter((p) => p.blobKey.startsWith("audio/v2/"));
    cachedByVideo.set(videoId, {
      count: v2.length,
      bytes: v2.reduce((sum, p) => sum + p.sizeBytes, 0),
      hasMerged: false,
      mergedUrl: "",
    });
  }
  return { totalByVideo, cachedByVideo };
}

async function listFavoritePrograms(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.favoritePrograms)
    .orderBy(desc(schema.favoritePrograms.addedAt));
  const { totalByVideo, cachedByVideo } = await cacheStateByVideo(ctx);
  const aiRows = await db.select().from(schema.aiRecommendations);
  const aiByVideo = new Map(aiRows.map((r) => [r.videoId, r]));
  return rows.map((r) => ({
    videoId: r.videoId,
    title: r.title,
    author: r.author,
    authorId: r.authorId,
    durationSec: r.durationSec,
    published: r.published,
    categoryId: r.categoryId,
    totalSegments: totalByVideo.get(r.videoId) ?? 0,
    cachedSegments: cachedByVideo.get(r.videoId)?.count ?? 0,
    cachedBytes: cachedByVideo.get(r.videoId)?.bytes ?? 0,
    hasMerged: cachedByVideo.get(r.videoId)?.hasMerged ?? false,
    mergedUrl: cachedByVideo.get(r.videoId)?.mergedUrl ?? "",
    aiReason: aiByVideo.get(r.videoId)?.reason ?? "",
    aiAddedAtMs: aiByVideo.get(r.videoId)?.addedAt?.getTime() ?? 0,
  }));
}

/** 字节数显示为「10.5 MB」这样的大小，音频文件管理用。 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2).replace(/\.?0+$/, "")} GB`;
}

/** 最近播放一行：和节目收藏行同样的字段（预下载状态、整档、AI推荐
 *  理由），另带是否已收藏和最近一次播放时间，界面行样式与节目收藏
 *  一致，星标如实显示收藏状态。 */
const recentPlayedView = favoriteProgramView.extend({
  isFavorite: z.boolean(),
  // 最近一次开始播放的时间（毫秒）。
  playedAtMs: z.number(),
});

/** 最近播放列表：按最近一次播放时间从新到旧，同一档只一条。标题等
 *  元数据优先用节目存档的最新值，其次收藏里的，最后用播放时抄下
 *  的那份——音频缓存清掉后列表照样完整。 */
async function listRecentPlayed(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.playHistory)
    .orderBy(desc(schema.playHistory.playedAt));
  const { totalByVideo, cachedByVideo } = await cacheStateByVideo(ctx);
  const favRows = await db.select().from(schema.favoritePrograms);
  const favByVideo = new Map(favRows.map((r) => [r.videoId, r]));
  const programRows = await db.select().from(schema.programs);
  const programByVideo = new Map(programRows.map((r) => [r.videoId, r]));
  const aiRows = await db.select().from(schema.aiRecommendations);
  const aiByVideo = new Map(aiRows.map((r) => [r.videoId, r]));
  return rows.map((r) => {
    const fav = favByVideo.get(r.videoId);
    const program = programByVideo.get(r.videoId);
    return {
      videoId: r.videoId,
      title: program?.title || fav?.title || r.title,
      author: program?.author || fav?.author || r.author,
      authorId: program?.authorId || fav?.authorId || r.authorId,
      durationSec: program?.durationSec || fav?.durationSec || r.durationSec,
      published: program?.published || fav?.published || r.published,
      categoryId: fav?.categoryId ?? 0,
      totalSegments: totalByVideo.get(r.videoId) ?? 0,
      cachedSegments: cachedByVideo.get(r.videoId)?.count ?? 0,
      cachedBytes: cachedByVideo.get(r.videoId)?.bytes ?? 0,
      hasMerged: cachedByVideo.get(r.videoId)?.hasMerged ?? false,
      mergedUrl: cachedByVideo.get(r.videoId)?.mergedUrl ?? "",
      aiReason: aiByVideo.get(r.videoId)?.reason ?? "",
      aiAddedAtMs: aiByVideo.get(r.videoId)?.addedAt?.getTime() ?? 0,
      isFavorite: Boolean(fav),
      playedAtMs: r.playedAt?.getTime() ?? 0,
    };
  });
}

/** 记一次真实播放（界面在声音真正开始播放时调用）：同一档只保留
 *  一条，播放时间更新为这次，再播就排到最近播放最前面。元数据
 *  优先用调用方给的，其次节目存档/收藏/旧记录，都没有标题就不记
 *  （不编造）。 */
async function recordPlayback(
  ctx: Ctx,
  input: {
    videoId: string;
    title?: string;
    author?: string;
    authorId?: string;
    durationSec?: number;
    published?: number;
  },
): Promise<{ ok: boolean; playedAtMs: number }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.playHistory)
    .where(eq(schema.playHistory.videoId, input.videoId));
  const [program] = await db
    .select()
    .from(schema.programs)
    .where(eq(schema.programs.videoId, input.videoId));
  const [fav] = await db
    .select()
    .from(schema.favoritePrograms)
    .where(eq(schema.favoritePrograms.videoId, input.videoId));
  const title =
    input.title?.trim() || program?.title || fav?.title || existing?.title || "";
  if (!title) return { ok: false, playedAtMs: 0 };
  const now = new Date();
  const values = {
    videoId: input.videoId,
    title,
    author:
      input.author?.trim() || program?.author || fav?.author || existing?.author || "",
    authorId:
      (/^UC[\w-]{22}$/.test(input.authorId ?? "") ? input.authorId : "") ||
      program?.authorId ||
      fav?.authorId ||
      existing?.authorId ||
      "",
    durationSec:
      input.durationSec || program?.durationSec || fav?.durationSec || existing?.durationSec || 0,
    published:
      input.published || program?.published || fav?.published || existing?.published || 0,
    playedAt: now,
  };
  if (existing) {
    await db
      .update(schema.playHistory)
      .set(values)
      .where(eq(schema.playHistory.videoId, input.videoId));
  } else {
    await db.insert(schema.playHistory).values(values);
  }
  ctx.invalidateQueries();
  return { ok: true, playedAtMs: now.getTime() };
}

/** 音频文件空间管理一行（云端缓存）：只列云端已有音频文件的
 *  节目（整档或片段），按大小降序。手机内存副本不落盘、不列。 */
const audioFileView = z.object({
  videoId: z.string(),
  title: z.string(),
  author: z.string(),
  durationSec: z.number(),
  totalSegments: z.number(),
  cachedSegments: z.number(),
  // 这档节目的音频文件总大小（整档文件，或已有片段之和；两种都有
  // 时都算，因为都占着空间）。
  audioBytes: z.number(),
  // 云端整档完整文件已拼好（保留在云端，点播放直接播）。
  hasMerged: z.boolean(),
  // 云端音频大小（整档或已有片段之和），与 audioBytes 相同。
  cloudBytes: z.number(),
  // 节目分类 id；0 = 未分类（界面按频道/分类显示用）。
  categoryId: z.number(),
  authorId: z.string(),
  // 云端整档地址（已拼好时非空）。
  mergedUrl: z.string(),
  // 云端整档（裸 ADTS）本身的大小；audioBytes 还含封装好的
  // m4a 缓存，下载进度按这个算才对。没拼好为 0。
  mergedSizeBytes: z.number(),
  percent: z.number(),
  isFavorite: z.boolean(),
  // 还在云端后台下载队列里（清除音频文件时会先停掉它的任务）。
  isDownloading: z.boolean(),
});

/** 已有音频文件的节目清单，按音频文件总大小从大到小排，最大在最
 *  上面。从未下载、没有音频文件的节目不列。大小按 blobs 里实际
 *  存在的音频文件算（audio/ 片段 + download/ 整档），封面/帧拼图
 *  不算音频文件。 */
async function listAudioFiles(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  // 先走一遍缓存状态：整档已拼好但片段还没删的旧节目在这里顺手
  // 清理片段，下面按实际文件算大小才不会把已删的算进去。
  const { totalByVideo, cachedByVideo } = await cacheStateByVideo(ctx);
  const programRows = await db.select().from(schema.programs);
  const programByVideo = new Map(programRows.map((r) => [r.videoId, r]));
  const favRows = await db.select().from(schema.favoritePrograms);
  const favByVideo = new Map(favRows.map((r) => [r.videoId, r]));
  const historyRows = await db.select().from(schema.playHistory);
  const historyByVideo = new Map(historyRows.map((r) => [r.videoId, r]));
  const preparedRows = await db.select().from(schema.preparedSegments);
  const allBlobs = await ctx.blobs.list().catch(() => []);
  const blobKeys = new Set(allBlobs.map((b) => b.key));
  const bytesByVideo = new Map<string, number>();
  const mergedBytesByVideo = new Map<string, number>();
  for (const blob of allBlobs) {
    if (
      !blob.key.startsWith("audio/") &&
      !blob.key.startsWith("download/") &&
      !blob.key.startsWith("download-m4a/")
    ) {
      continue;
    }
    const videoId = cacheBlobProgramId(blob.key);
    if (!videoId) continue;
    const size = blob.sizeBytes || blob.size || 0;
    if (size <= 0) continue;
    bytesByVideo.set(videoId, (bytesByVideo.get(videoId) ?? 0) + size);
    if (blob.key.startsWith("download/")) {
      mergedBytesByVideo.set(videoId, size);
    }
  }
  const segmentCountByVideo = new Map<string, number>();
  for (const seg of preparedRows) {
    if (!seg.blobKey.startsWith("audio/v2/")) continue;
    if (!blobKeys.has(seg.blobKey)) continue;
    segmentCountByVideo.set(
      seg.videoId,
      (segmentCountByVideo.get(seg.videoId) ?? 0) + 1,
    );
  }
  const activeJobs = await activeDownloadJobs(ctx);
  const downloadingIds = new Set(activeJobs.map((j) => j.videoId));
  const items: z.infer<typeof audioFileView>[] = [];
  for (const videoId of bytesByVideo.keys()) {
    const cloudBytes = bytesByVideo.get(videoId) ?? 0;
    const audioBytes = cloudBytes;
    if (audioBytes <= 0) continue;
    const program = programByVideo.get(videoId);
    const fav = favByVideo.get(videoId);
    const history = historyByVideo.get(videoId);
    const totalSegments = totalByVideo.get(videoId) ?? 0;
    const hasMerged = cachedByVideo.get(videoId)?.hasMerged ?? false;
    const cachedSegments = hasMerged
      ? totalSegments
      : Math.min(
          segmentCountByVideo.get(videoId) ?? 0,
          totalSegments > 0 ? totalSegments : Number.MAX_SAFE_INTEGER,
        );
    items.push({
      videoId,
      title:
        program?.title || fav?.title || history?.title || videoId,
      author:
        program?.author || fav?.author || history?.author || "",
      durationSec:
        program?.durationSec || fav?.durationSec || history?.durationSec || 0,
      totalSegments,
      cachedSegments,
      audioBytes,
      hasMerged,
      cloudBytes,
      categoryId: fav?.categoryId ?? 0,
      authorId:
        program?.authorId || fav?.authorId || history?.authorId || "",
      mergedUrl: cachedByVideo.get(videoId)?.mergedUrl ?? "",
      mergedSizeBytes: mergedBytesByVideo.get(videoId) ?? 0,
      percent:
        totalSegments > 0
          ? Math.min(100, Math.round((cachedSegments / totalSegments) * 100))
          : hasMerged
            ? 100
            : 0,
      isFavorite: Boolean(fav),
      isDownloading: downloadingIds.has(videoId),
    });
  }
  items.sort(
    (a, b) => b.audioBytes - a.audioBytes || a.title.localeCompare(b.title),
  );
  return {
    items,
    totalBytes: items.reduce((sum, item) => sum + item.audioBytes, 0),
  };
}

/** 用户在「音频文件空间管理」删除选中节目的服务端音频：片段和
 *  拼好的服务端整档都删，恢复成还没预下载的状态（百分比回
 *  0）。只删服务端音频文件——节目收藏、分类、频道收藏、最近
 *  播放记录、封面和分段表都保留，再听/再预下载时重新取。还
 *  在后台下载队列里的先停掉它的任务，避免删完又自动下回来。
 *  这是用户主动管理服务端整档的入口；下载到手机/发到聊天不会
 *  调用这里。 */
async function clearAudioFiles(ctx: Ctx, videoIds: string[]) {
  const db = ctx.db<typeof schema>();
  const wanted = new Set(videoIds);
  // 先停后台下载任务：队列推进每取一段前都会复查任务状态，
  // 停掉后不会再接着下这一档。
  const active = await activeDownloadJobs(ctx);
  let stoppedJobs = 0;
  for (const job of active) {
    if (!wanted.has(job.videoId)) continue;
    await updateDownloadJob(ctx, job.id, {
      status: "cancelled",
      message:
        "服务端音频文件已被删除，后台下载已停止；节目收藏还在，再点预下载或播放会重新下载。",
    });
    stoppedJobs += 1;
  }
  let freedBytes = 0;
  const allBlobs = await ctx.blobs.list().catch(() => []);
  for (const blob of allBlobs) {
    if (
      !blob.key.startsWith("audio/") &&
      !blob.key.startsWith("download/") &&
      !blob.key.startsWith("download-m4a/")
    ) {
      continue;
    }
    const owner = cacheBlobProgramId(blob.key);
    if (!owner || !wanted.has(owner)) continue;
    freedBytes += blob.sizeBytes || blob.size || 0;
    await ctx.blobs.delete(blob.key).catch(() => undefined);
  }
  let clearedPrograms = 0;
  for (const videoId of wanted) {
    const prepared = await db
      .select()
      .from(schema.preparedSegments)
      .where(eq(schema.preparedSegments.videoId, videoId));
    for (const seg of prepared) {
      await ctx.blobs.delete(seg.blobKey).catch(() => undefined);
    }
    if (prepared.length > 0) {
      await db
        .delete(schema.preparedSegments)
        .where(eq(schema.preparedSegments.videoId, videoId));
    }
    // 整档和封装好的 m4a 再兜底删一次（blobs 清单里万一没列全）。
    await ctx.blobs.delete(mergedBlobKey(videoId)).catch(() => undefined);
    await ctx.blobs.delete(m4aBlobKey(videoId)).catch(() => undefined);
    clearedPrograms += 1;
  }
  ctx.invalidateQueries();
  const stoppedNote =
    stoppedJobs > 0 ? `其中 ${stoppedJobs} 档正在后台下载的任务已停掉。` : "";
  return {
    ok: true,
    clearedPrograms,
    freedBytes,
    stoppedJobs,
    message:
      freedBytes > 0
        ? `已删除 ${clearedPrograms} 档节目的服务端整档/片段，释放 ${formatBytes(freedBytes)}，预下载百分比已回到 0%。${stoppedNote}节目收藏、分类和最近播放都还在，再听或再预下载时重新下载；下载到手机的那份不受影响。`
        : `选中的节目在服务端本来就没有音频文件，不用删。${stoppedNote}`,
  };
}

/** 用户在节目收藏分类里点「删除节目」（v6.3，用户定）：把勾选
 *  的节目从服务端彻底删掉——节目收藏记录、节目存档（分段表）、
 *  服务端整档和残余片段、封面/帧拼图、最近播放、最近链接、
 *  后台下载任务一起删，正在后台下载的先停掉，避免删完又自动
 *  下回来。只删服务端这边的内容：已下载到手机「文件」的那份
 *  不受影响，频道收藏和分类文件夹不动，频道里刷出来的节目
 *  列表也不受影响（那是现刷的、不是服务端存的，所以频道下面
 *  没有「删除节目」）。AI推荐记录保留，避免删掉的推荐节目被
 *  后台又推荐回来。再收藏/再播放这档会重新解析、重新下载。 */
async function deleteFavoritePrograms(ctx: Ctx, videoIds: string[]) {
  const db = ctx.db<typeof schema>();
  const wanted = new Set(videoIds);
  // 先停后台下载任务：队列推进每取一段前都会复查任务状态，
  // 停掉（或下面把任务行删掉）后不会再接着下这一档。
  const active = await activeDownloadJobs(ctx);
  let stoppedJobs = 0;
  for (const job of active) {
    if (!wanted.has(job.videoId)) continue;
    await updateDownloadJob(ctx, job.id, {
      status: "cancelled",
      message: "这档节目已被删除，后台下载已停止。",
    });
    stoppedJobs += 1;
  }
  // 服务端存的这档节目全部文件：整档（download/）、封装好的
  // m4a（download-m4a/）、片段（audio/）、封面（cover/）、
  // 帧拼图（storyboard/）。
  let freedBytes = 0;
  const allBlobs = await ctx.blobs.list().catch(() => []);
  for (const blob of allBlobs) {
    const owner = cacheBlobProgramId(blob.key);
    if (!owner || !wanted.has(owner)) continue;
    freedBytes += blob.sizeBytes || blob.size || 0;
    await ctx.blobs.delete(blob.key).catch(() => undefined);
  }
  let deletedPrograms = 0;
  for (const videoId of wanted) {
    const prepared = await db
      .select()
      .from(schema.preparedSegments)
      .where(eq(schema.preparedSegments.videoId, videoId));
    for (const seg of prepared) {
      await ctx.blobs.delete(seg.blobKey).catch(() => undefined);
    }
    // 整档和封装好的 m4a 再兜底删一次（blobs 清单里万一没列全）。
    await ctx.blobs.delete(mergedBlobKey(videoId)).catch(() => undefined);
    await ctx.blobs.delete(m4aBlobKey(videoId)).catch(() => undefined);
    const [fav] = await db
      .select()
      .from(schema.favoritePrograms)
      .where(eq(schema.favoritePrograms.videoId, videoId));
    const [program] = await db
      .select()
      .from(schema.programs)
      .where(eq(schema.programs.videoId, videoId));
    if (fav || program || prepared.length > 0) deletedPrograms += 1;
    await db
      .delete(schema.preparedSegments)
      .where(eq(schema.preparedSegments.videoId, videoId));
    await db
      .delete(schema.favoritePrograms)
      .where(eq(schema.favoritePrograms.videoId, videoId));
    await db
      .delete(schema.programs)
      .where(eq(schema.programs.videoId, videoId));
    await db
      .delete(schema.playHistory)
      .where(eq(schema.playHistory.videoId, videoId));
    await db
      .delete(schema.recentLinks)
      .where(eq(schema.recentLinks.videoId, videoId));
    await db
      .delete(schema.localStoredPrograms)
      .where(eq(schema.localStoredPrograms.videoId, videoId));
    await db
      .delete(schema.downloadJobs)
      .where(eq(schema.downloadJobs.videoId, videoId));
    // aiRecommendations 记录故意保留：删掉的 AI 推荐节目不会被
    // 后台又推荐回来（和取消收藏保留记录是同一个道理）。
  }
  ctx.invalidateQueries();
  const stoppedNote =
    stoppedJobs > 0 ? `其中 ${stoppedJobs} 档正在后台下载的任务已停掉。` : "";
  const freedNote =
    freedBytes > 0 ? `，释放服务端空间 ${formatBytes(freedBytes)}` : "";
  return {
    ok: true,
    deletedPrograms,
    freedBytes,
    stoppedJobs,
    message: `已删除 ${deletedPrograms} 档节目：节目收藏、最近播放和服务端整档/片段都删掉了${freedNote}。${stoppedNote}已下载到手机的那份不受影响，频道和分类文件夹还在；以后再收藏或再播放这档，会重新下载。`,
  };
}

/** 旧版手机本地音频清理后清服务端旧标记（legacy，5.4）
 *  时清标记。云端音频不动：本地删了、云端还有整档时状态回到
 *  云端已拼好等存本地；云端也没有时回到还没预下载。 */
async function clearStoredLocallyMarks(ctx: Ctx, videoIds: string[]) {
  const db = ctx.db<typeof schema>();
  let cleared = 0;
  for (const videoId of new Set(videoIds)) {
    const [existing] = await db
      .select()
      .from(schema.localStoredPrograms)
      .where(eq(schema.localStoredPrograms.videoId, videoId));
    if (!existing) continue;
    await db
      .delete(schema.localStoredPrograms)
      .where(eq(schema.localStoredPrograms.videoId, videoId));
    cleared += 1;
  }
  if (cleared > 0) ctx.invalidateQueries();
  return {
    ok: true,
    cleared,
    message:
      cleared > 0
        ? `已清除 ${cleared} 档节目的旧版手机本地标记；收藏保留，再点预下载或播放会重新从云端下载。`
        : "这些节目本来就没有旧版手机本地标记。",
  };
}

async function listCategories(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.categories)
    .orderBy(schema.categories.createdAt);
  const favRows = await db.select().from(schema.favoritePrograms);
  const directCount = new Map<number, number>();
  for (const fav of favRows) {
    directCount.set(fav.categoryId, (directCount.get(fav.categoryId) ?? 0) + 1);
  }
  // 每个分类显示的档数包含子分类里的节目。
  const childrenOf = new Map<number, number[]>();
  for (const r of rows) {
    const list = childrenOf.get(r.parentId) ?? [];
    list.push(r.id);
    childrenOf.set(r.parentId, list);
  }
  const subtreeCount = (id: number, seen: Set<number>): number => {
    if (seen.has(id)) return 0;
    seen.add(id);
    let total = directCount.get(id) ?? 0;
    for (const child of childrenOf.get(id) ?? []) {
      total += subtreeCount(child, seen);
    }
    return total;
  };
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    parentId: r.parentId,
    count: subtreeCount(r.id, new Set()),
    isAi: isAiCategory(r),
  }));
}

/** 在某一层里按名字找分类，没有就新建（同层同名不重复建，不同层可以同名）。 */
async function ensureCategoryByName(
  ctx: Ctx,
  name: string,
  parentId = 0,
): Promise<{ id: number; name: string; created: boolean }> {
  const db = ctx.db<typeof schema>();
  const trimmed = name.trim();
  const rows = await db.select().from(schema.categories);
  const existing = rows.find(
    (r) => r.name === trimmed && r.parentId === parentId,
  );
  if (existing) return { id: existing.id, name: existing.name, created: false };
  const inserted = await db
    .insert(schema.categories)
    .values({ name: trimmed, parentId, createdAt: new Date() })
    .returning({ id: schema.categories.id });
  ctx.invalidateQueries();
  return { id: inserted[0]?.id ?? 0, name: trimmed, created: true };
}

/** 频道节目自动归类的目标分类（v3.4 改位置）：「临时分类」下面与频道
 *  同名的子分类。临时分类不存在先在最外层建；旧规则（v3.2）在最外层
 *  建的同名分类妥善迁移，避免两个同名分类并存：临时分类下还没有
 *  同名子分类时直接把旧分类挪到临时分类下面（节目和子分类原样跟着
 *  走）；已经有同名子分类时把旧分类里的节目/子分类并过去再删掉旧的。 */
const TEMP_CATEGORY_NAME = "临时分类";

async function ensureChannelFilingCategory(
  ctx: Ctx,
  channelName: string,
): Promise<{
  id: number;
  name: string;
  created: boolean;
  migratedLegacy: boolean;
}> {
  const db = ctx.db<typeof schema>();
  const name = channelName.trim();
  const temp = await ensureCategoryByName(ctx, TEMP_CATEGORY_NAME, 0);
  const rows = await db.select().from(schema.categories);
  const sub = rows.find((r) => r.name === name && r.parentId === temp.id);
  // 旧规则建在最外层的同名分类（临时分类本身、AI推荐文件夹不算）。
  const legacy = rows.find(
    (r) =>
      r.name === name &&
      r.parentId === 0 &&
      r.id !== temp.id &&
      !isAiCategory(r),
  );
  if (!sub && legacy) {
    // 直接复用旧分类：挪到临时分类下面，里面的节目不用动。
    await db
      .update(schema.categories)
      .set({ parentId: temp.id })
      .where(eq(schema.categories.id, legacy.id));
    ctx.invalidateQueries();
    return { id: legacy.id, name, created: temp.created, migratedLegacy: true };
  }
  if (sub && legacy) {
    // 两边都有：旧分类的内容并进临时分类下的同名子分类，再删旧的。
    const programs = await db
      .select()
      .from(schema.favoritePrograms)
      .where(eq(schema.favoritePrograms.categoryId, legacy.id));
    for (const prog of programs) {
      await db
        .update(schema.favoritePrograms)
        .set({ categoryId: sub.id })
        .where(eq(schema.favoritePrograms.videoId, prog.videoId));
    }
    const children = rows.filter((r) => r.parentId === legacy.id);
    for (const child of children) {
      const clash = rows.find(
        (r) => r.name === child.name && r.parentId === sub.id,
      );
      if (!clash) {
        await db
          .update(schema.categories)
          .set({ parentId: sub.id })
          .where(eq(schema.categories.id, child.id));
      } else {
        // 子分类也同名：节目和更下层分类并到已有的那个，再删重复的。
        const childPrograms = await db
          .select()
          .from(schema.favoritePrograms)
          .where(eq(schema.favoritePrograms.categoryId, child.id));
        for (const prog of childPrograms) {
          await db
            .update(schema.favoritePrograms)
            .set({ categoryId: clash.id })
            .where(eq(schema.favoritePrograms.videoId, prog.videoId));
        }
        const grandChildren = rows.filter((r) => r.parentId === child.id);
        for (const grand of grandChildren) {
          await db
            .update(schema.categories)
            .set({ parentId: clash.id })
            .where(eq(schema.categories.id, grand.id));
        }
        await db
          .delete(schema.categories)
          .where(eq(schema.categories.id, child.id));
      }
    }
    await db
      .delete(schema.categories)
      .where(eq(schema.categories.id, legacy.id));
    ctx.invalidateQueries();
    return { id: sub.id, name, created: temp.created, migratedLegacy: true };
  }
  if (sub) {
    return { id: sub.id, name, created: temp.created, migratedLegacy: false };
  }
  const created = await ensureCategoryByName(ctx, name, temp.id);
  return {
    id: created.id,
    name,
    created: created.created || temp.created,
    migratedLegacy: false,
  };
}

// ---- AI推荐 ----------------------------------------------------------
// 节目收藏最外层的「AI推荐」文件夹：Muse 在后台根据用户收藏的节目/
// 频道和收听习惯搜索油管节目，加进这个文件夹。设置里「允许 AI 推荐」
// 默认勾选；关掉后后台不再添加，已推荐的保留。主界面信息行显示最近
// 添加了什么、还有几档没看，点开文件夹标为已看。

const AI_CATEGORY_NAME = "AI推荐";
/** 还没看的推荐超过这个数就先不找新的，避免堆积。 */
const AI_UNSEEN_LIMIT = 10;

function isAiCategory(row: { name: string; parentId: number }): boolean {
  return row.parentId === 0 && row.name === AI_CATEGORY_NAME;
}

/** 找最外层的「AI推荐」文件夹，没有就新建。返回分类 id。 */
async function ensureAiCategory(ctx: Ctx): Promise<number> {
  const category = await ensureCategoryByName(ctx, AI_CATEGORY_NAME, 0);
  return category.id;
}

const aiRecommendView = z.object({
  enabled: z.boolean(),
  // 「AI推荐」文件夹的分类 id；0 = 还没有这个文件夹（关掉时可能没有）。
  categoryId: z.number(),
  unseenCount: z.number(),
  totalCount: z.number(),
  recent: z.array(
    z.object({
      videoId: z.string(),
      title: z.string(),
      author: z.string(),
      reason: z.string(),
      addedAtMs: z.number(),
      seen: z.boolean(),
    }),
  ),
});

/** 主界面信息行和「AI推荐」文件夹要的数据。开启时保证文件夹存在。 */
async function aiRecommendInfo(
  ctx: Ctx,
): Promise<z.infer<typeof aiRecommendView>> {
  const settings = await readSettings(ctx);
  const db = ctx.db<typeof schema>();
  let categoryId = 0;
  if (settings.aiRecommendEnabled) {
    categoryId = await ensureAiCategory(ctx);
  } else {
    const rows = await db.select().from(schema.categories);
    categoryId = rows.find(isAiCategory)?.id ?? 0;
  }
  const rows = await db
    .select()
    .from(schema.aiRecommendations)
    .orderBy(desc(schema.aiRecommendations.addedAt));
  return {
    enabled: settings.aiRecommendEnabled,
    categoryId,
    unseenCount: rows.filter((r) => !r.seenAt).length,
    totalCount: rows.length,
    recent: rows.slice(0, 10).map((r) => ({
      videoId: r.videoId,
      title: r.title,
      author: r.author,
      reason: r.reason,
      addedAtMs: r.addedAt?.getTime() ?? 0,
      seen: Boolean(r.seenAt),
    })),
  };
}

async function listFavoriteChannels(ctx: Ctx) {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.favoriteChannels)
    .orderBy(desc(schema.favoriteChannels.addedAt));
  const out: z.infer<typeof favoriteChannelView>[] = [];
  for (const r of rows) {
    let avatarUrl = "";
    if (r.avatarBlobKey) {
      const head = await ctx.blobs.head(r.avatarBlobKey).catch(() => null);
      if (head) avatarUrl = await ctx.blobs.getUrl(r.avatarBlobKey);
    }
    out.push({
      channelId: r.channelId,
      name: channelDisplayName(r),
      trueName: r.name,
      displayName: r.displayName ?? "",
      parentCategoryId: r.parentCategoryId ?? 0,
      avatarUrl,
    });
  }
  return out;
}

type FavoriteMeta = {
  title?: string;
  author?: string;
  authorId?: string;
  durationSec?: number;
  published?: number;
};

/** 把一档节目加入节目收藏（已在收藏里就不重复加）。元数据优先用已
 *  解析存档的，其次用调用方给的，都没有就现解析一次取标题等信息。 */
async function ensureFavoriteProgram(
  ctx: Ctx,
  videoId: string,
  meta: FavoriteMeta = {},
  categoryId = 0,
): Promise<{ ok: boolean; alreadyFavorite: boolean; title: string; message: string }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.favoritePrograms)
    .where(eq(schema.favoritePrograms.videoId, videoId));
  if (existing) {
    // 指定了分类就把已收藏的节目移进那个分类。
    if (categoryId > 0 && existing.categoryId !== categoryId) {
      await db
        .update(schema.favoritePrograms)
        .set({ categoryId })
        .where(eq(schema.favoritePrograms.videoId, videoId));
      ctx.invalidateQueries();
    }
    return {
      ok: true,
      alreadyFavorite: true,
      title: existing.title,
      message: `「${existing.title}」已经在节目收藏里了。`,
    };
  }
  let [program] = await db
    .select()
    .from(schema.programs)
    .where(eq(schema.programs.videoId, videoId));
  if (!program && !meta.title) {
    const resolved = await resolveProgram(videoId).catch(() => null);
    if (resolved) {
      await saveProgram(ctx, videoId, resolved);
      ensureCoverInBackground(ctx, videoId, resolved.coverSourceUrl);
      await enforceCacheLimits(ctx, videoId);
      [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, videoId));
    }
  }
  const title = program?.title || meta.title || "";
  if (!title) {
    return {
      ok: false,
      alreadyFavorite: false,
      title: "",
      message:
        "认出了节目链接，但这次没取到节目信息（解析实例没返回），过一会儿再点「加入收藏」试试。",
    };
  }
  await db.insert(schema.favoritePrograms).values({
    videoId,
    title,
    author: program?.author || meta.author || "",
    authorId:
      program?.authorId ||
      (/^UC[\w-]{22}$/.test(meta.authorId ?? "") ? (meta.authorId ?? "") : ""),
    durationSec: program?.durationSec || meta.durationSec || 0,
    published: program?.published || meta.published || 0,
    categoryId,
    addedAt: new Date(),
  });
  ctx.invalidateQueries();
  return {
    ok: true,
    alreadyFavorite: false,
    title,
    message: `已把「${title}」加入节目收藏。`,
  };
}

/** 把一个频道加入频道收藏（已在收藏里就不重复加）；服务端取频道名
 *  和头像存入本空间。 */
async function ensureFavoriteChannel(
  ctx: Ctx,
  channelId: string,
  nameHint = "",
): Promise<{ ok: boolean; alreadyFavorite: boolean; name: string; message: string }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.favoriteChannels)
    .where(eq(schema.favoriteChannels.channelId, channelId));
  if (existing) {
    return {
      ok: true,
      alreadyFavorite: true,
      name: channelDisplayName(existing),
      message: `频道「${channelDisplayName(existing)}」已经在频道收藏里了。`,
    };
  }
  const info = await fetchChannelInfo(channelId).catch(() => null);
  const name = info?.name || nameHint;
  if (!name) {
    return {
      ok: false,
      alreadyFavorite: false,
      name: "",
      message: "认出了频道链接，但这次没取到频道信息，过一会儿再点「加入收藏」试试。",
    };
  }
  await db.insert(schema.favoriteChannels).values({
    channelId,
    name,
    displayName: "",
    parentCategoryId: 0,
    avatarBlobKey: "",
    addedAt: new Date(),
  });
  if (info) {
    await ensureChannelAvatar(ctx, channelId, info.avatarSourceUrl);
  }
  ctx.invalidateQueries();
  return {
    ok: true,
    alreadyFavorite: false,
    name,
    message: `已把频道「${name}」加入频道收藏。`,
  };
}

/** 按名称经实例搜索频道候选（searchChannels 动作和按名称收藏共用）。 */
async function searchChannelCandidates(
  ctx: Ctx,
  query: string,
): Promise<
  | { ok: true; channels: { channelId: string; name: string; subCount: number; alreadyFavorite: boolean }[] }
  | { ok: false; channels: [] }
> {
  const db = ctx.db<typeof schema>();
  const favRows = await db.select().from(schema.favoriteChannels);
  const favSet = new Set(favRows.map((r) => r.channelId));
  const got = await fetchInstanceJson(
    `/api/v1/search?q=${encodeURIComponent(query)}&type=channel`,
  );
  if (!got || !Array.isArray(got.data)) return { ok: false, channels: [] };
  const channels = got.data
    .map(asRecord)
    .filter(
      (c) =>
        c.type === "channel" &&
        /^UC[\w-]{22}$/.test(String(c.authorId ?? "")) &&
        String(c.author ?? "").trim(),
    )
    .slice(0, 10)
    .map((c) => ({
      channelId: String(c.authorId),
      name: String(c.author),
      subCount: Number(c.subCount) || 0,
      alreadyFavorite: favSet.has(String(c.authorId)),
    }));
  return { ok: true, channels };
}

const segmentView = z.object({
  index: z.number(),
  startSec: z.number(),
  durationSec: z.number(),
  ready: z.boolean(),
});

const recentView = z.object({
  url: z.string(),
  videoId: z.string(),
  title: z.string(),
});

async function listRecents(ctx: Ctx) {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.recentLinks)
    .orderBy(desc(schema.recentLinks.usedAt))
    .limit(12);
  return rows.map((r) => ({ url: r.url, videoId: r.videoId, title: r.title }));
}

async function programView(
  ctx: Ctx,
  videoId: string,
  message: string,
  fast = false,
  contentChanged = false,
) {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.programs)
    .where(eq(schema.programs.videoId, videoId));
  if (!row) return null;
  // Rows resolved under an older segment scheme must be re-resolved so the
  // 30s / 3min / 5min boundaries apply; don't serve stale segment tables.
  if (row.scheme !== SCHEME) return null;
  const groups = JSON.parse(row.segmentsJson) as AudioGroup[];
  const prepared = await db
    .select()
    .from(schema.preparedSegments)
    .where(eq(schema.preparedSegments.videoId, videoId));
  const readyRows = prepared.filter((p) => p.blobKey.startsWith("audio/v2/"));
  const readySet = new Set(readyRows.map((p) => p.segmentIndex));
  // 整档单文件（v3.8 无缝播放、v3.9 拼好删片段）：整档已拼好就把
  // 地址返回，客户端直接单文件连续播放，段号全打勾（100%），不
  // 再发片段地址（片段已删除）。已有整档但片段还没删的旧节目在
  // 这里顺手清理。整档大小与齐全片段对不上时整档不可信，不返回
  // 整档地址，退回分段播放并在后台重新拼。没拼好返回空字符串，
  // 客户端先分段起播、后台拼好再切过去。
  const mergedSize = await mergedBlobSize(ctx, videoId);
  const hasMerged =
    mergedSize > 0 && mergedLooksValid(mergedSize, groups.length, prepared);
  if (hasMerged) {
    await cleanupSegmentsAfterMerged(ctx, videoId);
  }
  const mergedUrl = hasMerged
    ? await ctx.blobs.getUrl(mergedBlobKey(videoId))
    : "";
  // 已缓存分段的播放地址一并返回：点播放时客户端直接用缓存段起播
  // （第一段装当前播放器、第二段装备用播放器预加载），不用先重新
  // 解析、不用再逐段问服务端要地址，缓存命中接近即时出声。
  // fast（缓存优先起播）：不逐段 head 检查、不查 recents，直接拼
  // 地址，起播路径只剩两次 DB 查询；blob 真缺失时客户端播放出错会
  // 清掉地址走持续重试重新取段。整档已拼好时不发片段地址。
  const readySegmentUrls = hasMerged
    ? []
    : fast
      ? await Promise.all(
          readyRows.map(async (p) => ({
            index: p.segmentIndex,
            url: await ctx.blobs.getUrl(p.blobKey),
          })),
        )
      : (
          await Promise.all(
            readyRows.map(async (p) => {
              const head = await ctx.blobs.head(p.blobKey).catch(() => null);
              return head
                ? { index: p.segmentIndex, url: await ctx.blobs.getUrl(p.blobKey) }
                : null;
            }),
          )
        ).filter((x): x is { index: number; url: string } => x !== null);
  let coverUrl = "";
  if (row.coverBlobKey) {
    if (fast) {
      coverUrl = await ctx.blobs.getUrl(row.coverBlobKey);
    } else {
      const head = await ctx.blobs.head(row.coverBlobKey).catch(() => null);
      if (head) coverUrl = await ctx.blobs.getUrl(row.coverBlobKey);
    }
  }
  let hasStoryboard = false;
  try {
    const specs = JSON.parse(row.storyboardsJson) as Storyboard[];
    hasStoryboard = Array.isArray(specs) && specs.length > 0;
  } catch {
    hasStoryboard = false;
  }
  const [favProgram] = await db
    .select()
    .from(schema.favoritePrograms)
    .where(eq(schema.favoritePrograms.videoId, videoId));
  const [favChannel] = row.authorId
    ? await db
        .select()
        .from(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, row.authorId))
    : [];
  return {
    ok: true,
    message,
    videoId,
    title: row.title,
    author: row.author,
    authorId: row.authorId,
    published: row.published,
    isFavoriteProgram: Boolean(favProgram),
    isFavoriteChannel: Boolean(favChannel),
    durationSec: row.durationSec,
    bitrateKbps: Math.round(row.bitrate / 1000),
    instance: row.instance.replace(/^https:\/\//, ""),
    coverUrl,
    hasStoryboard,
    segments: groups.map((g, index) => ({
      index,
      startSec: g.startSec,
      durationSec: g.durationSec,
      // 整档已拼好就算全部备好（100%），片段已删除不影响。
      ready: hasMerged || readySet.has(index),
    })),
    readySegmentUrls,
    mergedUrl,
    contentChanged,
    recents: fast ? [] : await listRecents(ctx),
  };
}

const resolveResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  videoId: z.string(),
  title: z.string(),
  author: z.string(),
  authorId: z.string(),
  published: z.number(),
  isFavoriteProgram: z.boolean(),
  isFavoriteChannel: z.boolean(),
  durationSec: z.number(),
  bitrateKbps: z.number(),
  instance: z.string(),
  coverUrl: z.string(),
  hasStoryboard: z.boolean(),
  segments: z.array(segmentView),
  readySegmentUrls: z.array(
    z.object({ index: z.number(), url: z.string() }),
  ),
  // 全部段拼成的整档单文件播放地址（v3.8）；还没拼好为空字符串。
  // 整档已拼好时片段已删除（v3.9），segments 仍全 ready。
  mergedUrl: z.string(),
  // 这次重新解析发现源节目内容已变化（v3.9）：旧整档与片段已删，
  // 客户端要切回分段重新下载。没变化/没重新解析为 false。
  contentChanged: z.boolean(),
  recents: z.array(recentView),
});

/** 云端后台下载队列（v3.5）：点预下载/下载整档后任务进 download_jobs，
 *  服务端逐段取进缓存，关掉空间、手机离线也继续。推进有三条路，
 *  互相兜底：①入队时派后台 agent 任务循环调 advanceDownloadQueue；
 *  ②空间自带定时任务每 2 分钟调一次 advanceDownloadQueue；
 *  ③空间开着时界面顺手循环推进（进度更新最快）。同一时间只推进
 *  一轮（进程内互斥），同一段取段本身也去重，不重复下载。 */
const downloadJobView = z.object({
  id: z.number(),
  videoId: z.string(),
  title: z.string(),
  // playback = 点播放时自动加入的边播边下任务（v3.6），队列里优先推进。
  kind: z.enum(["predownload", "whole", "playback"]),
  status: z.enum(["queued", "running", "done", "failed", "cancelled"]),
  totalSegments: z.number(),
  doneSegments: z.number(),
  percent: z.number(),
  message: z.string(),
  updatedAtMs: z.number(),
});
type DownloadJobRow = typeof schema.downloadJobs.$inferSelect;
function downloadJobViewOf(job: DownloadJobRow): z.infer<typeof downloadJobView> {
  return {
    id: job.id,
    videoId: job.videoId,
    title: job.title,
    kind: job.kind,
    status: job.status,
    totalSegments: job.totalSegments,
    doneSegments: job.doneSegments,
    percent:
      job.totalSegments > 0
        ? Math.round((job.doneSegments / job.totalSegments) * 100)
        : job.status === "done"
          ? 100
          : 0,
    message: job.message,
    updatedAtMs: job.updatedAt.getTime(),
  };
}

const JOB_KIND_PRIORITY: Record<DownloadJobRow["kind"], number> = {
  playback: 0,
  whole: 1,
  predownload: 2,
};

/** 队列顺序：正在播放的节目（边播边下）最优先，其次整档、预下载，
 *  同类按入队先后。 */
async function activeDownloadJobs(ctx: Ctx): Promise<DownloadJobRow[]> {
  const rows = await ctx.db<typeof schema>().select().from(schema.downloadJobs);
  return rows
    .filter((j) => j.status === "queued" || j.status === "running")
    .sort(
      (a, b) =>
        JOB_KIND_PRIORITY[a.kind] - JOB_KIND_PRIORITY[b.kind] || a.id - b.id,
    );
}

/** v3.6 持续重试标记：某轮推进取不到段/解析不到时任务不标失败停下，
 *  而是回到 queued 并写这个前缀，约 90 秒后再试下一轮（空间自带定时
 *  任务每 2 分钟推进一轮，界面开着时也会顺手推进）。实例间歇性抽风
 *  熬过去后自动接着下，不用用户再点一次。 */
const JOB_RETRY_PREFIX = "后台持续重试中：";
const JOB_RETRY_AFTER_MS = 90_000;
function jobRetryAfterSec(job: DownloadJobRow): number {
  if (job.status !== "queued" || !job.message.startsWith(JOB_RETRY_PREFIX)) {
    return 0;
  }
  const remainMs = JOB_RETRY_AFTER_MS - (Date.now() - job.updatedAt.getTime());
  return remainMs > 0 ? Math.ceil(remainMs / 1000) : 0;
}

async function updateDownloadJob(
  ctx: Ctx,
  id: number,
  patch: Partial<{
    status: DownloadJobRow["status"];
    kind: DownloadJobRow["kind"];
    title: string;
    totalSegments: number;
    doneSegments: number;
    message: string;
  }>,
) {
  await ctx
    .db<typeof schema>()
    .update(schema.downloadJobs)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(schema.downloadJobs.id, id));
}

/** 一档节目现在已缓存几段/共几段（还没解析过 total=0）。整档已拼
 *  好（v3.9 片段已删）算全部完成，hasMerged=true；整档大小与齐全
 *  片段对不上时整档不可信，按片段数算。 */
async function programCacheCounts(
  ctx: Ctx,
  videoId: string,
): Promise<{
  total: number;
  done: number;
  ready: Set<number>;
  hasMerged: boolean;
}> {
  const db = ctx.db<typeof schema>();
  const [program] = await db
    .select()
    .from(schema.programs)
    .where(eq(schema.programs.videoId, videoId));
  if (!program || program.scheme !== SCHEME) {
    return { total: 0, done: 0, ready: new Set(), hasMerged: false };
  }
  let total = 0;
  try {
    const groups = JSON.parse(program.segmentsJson) as AudioGroup[];
    total = Array.isArray(groups) ? groups.length : 0;
  } catch {
    total = 0;
  }
  const prepared = await db
    .select()
    .from(schema.preparedSegments)
    .where(eq(schema.preparedSegments.videoId, videoId));
  const mergedSize = await mergedBlobSize(ctx, videoId);
  if (
    total > 0 &&
    mergedSize > 0 &&
    mergedLooksValid(mergedSize, total, prepared)
  ) {
    return {
      total,
      done: total,
      ready: new Set(Array.from({ length: total }, (_, i) => i)),
      hasMerged: true,
    };
  }
  const ready = new Set<number>();
  for (const seg of prepared) {
    if (!seg.blobKey.startsWith("audio/v2/")) continue;
    const head = await ctx.blobs.head(seg.blobKey).catch(() => null);
    if (head) ready.add(seg.segmentIndex);
  }
  return { total, done: ready.size, ready, hasMerged: false };
}

type AdvanceResult = {
  active: boolean;
  remainingJobs: number;
  job: z.infer<typeof downloadJobView> | null;
  message: string;
  // >0 表示队首任务在退避等待下一轮持续重试，调用方不用立刻再调，
  // 定时推进到点会接着下。
  retryAfterSec: number;
};

let advanceInFlight: Promise<AdvanceResult> | null = null;

/** 推进下载队列一轮：取最前面一个任务，在时间预算内逐段下载
 *  （每段走自动恢复链），进度写回 download_jobs。预算到了就停，
 *  下一轮（agent/定时/界面）接着下；全部段齐了标 done；这一轮
 *  把缺的段都试过还是失败标 failed（用户可重点再排）。 */
function advanceDownloadQueueOnce(ctx: Ctx): Promise<AdvanceResult> {
  if (advanceInFlight) return advanceInFlight;
  const task = (async (): Promise<AdvanceResult> => {
    const db = ctx.db<typeof schema>();
    const active = await activeDownloadJobs(ctx);
    // 退避等待中的任务先跳过，推进后面能下的；全部都在等就如实回报
    // 还要等多久，不空转重试挤解析实例。
    const job = active.find((j) => jobRetryAfterSec(j) === 0);
    if (!job) {
      const waiting = active[0];
      if (!waiting) {
        return {
          active: false,
          remainingJobs: 0,
          job: null,
          message: "后台下载队列是空的。",
          retryAfterSec: 0,
        };
      }
      return {
        active: true,
        remainingJobs: active.length,
        job: downloadJobViewOf(waiting),
        message: waiting.message,
        retryAfterSec: Math.min(...active.map(jobRetryAfterSec)),
      };
    }
    await updateDownloadJob(ctx, job.id, {
      status: "running",
      message: "云端正在后台下载…",
    });
    // 没解析过/旧方案：先解析（换实例/换格式的恢复都在里面）。
    let [program] = await db
      .select()
      .from(schema.programs)
      .where(eq(schema.programs.videoId, job.videoId));
    if (!program || program.scheme !== SCHEME) {
      const resolved = await resolveProgram(
        job.videoId,
        Math.floor(Date.now() / JOB_RETRY_AFTER_MS) % 12,
      ).catch(() => null);
      if (!resolved) {
        // 解析实例间歇性抽风：不标失败，排队等下一轮换实例/格式再试。
        const message = `${JOB_RETRY_PREFIX}这档节目这次没解析到（解析实例暂时没返回），云端会换实例/格式持续重试，关掉空间也会继续。`;
        await updateDownloadJob(ctx, job.id, { status: "queued", message });
        ctx.invalidateQueries();
        const rest = await activeDownloadJobs(ctx);
        const [row] = await db
          .select()
          .from(schema.downloadJobs)
          .where(eq(schema.downloadJobs.id, job.id));
        return {
          active: rest.length > 0,
          remainingJobs: rest.length,
          job: row ? downloadJobViewOf(row) : null,
          message,
          retryAfterSec: Math.ceil(JOB_RETRY_AFTER_MS / 1000),
        };
      }
      await saveProgram(ctx, job.videoId, resolved);
      // v5.3：后台队列息屏也在跑，不取封面、不等封面；封面
      // 亮屏点播解析时再取并存手机本地。
      [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, job.videoId));
    }
    if (!program) {
      await updateDownloadJob(ctx, job.id, {
        status: "failed",
        message: "节目存档读不回来，后台下载停了，过一会儿再点预下载重试。",
      });
      ctx.invalidateQueries();
      const rest = await activeDownloadJobs(ctx);
      return {
        active: rest.length > 0,
        remainingJobs: rest.length,
        job: null,
        message: "节目存档读不回来。",
        retryAfterSec: 0,
      };
    }
    let groups: AudioGroup[] = [];
    try {
      groups = JSON.parse(program.segmentsJson) as AudioGroup[];
    } catch {
      groups = [];
    }
    let counts = await programCacheCounts(ctx, job.videoId);
    let total = groups.length;
    let done = counts.done;
    await updateDownloadJob(ctx, job.id, {
      totalSegments: total,
      doneSegments: done,
      title: job.title || program.title,
      message: counts.hasMerged
        ? "整档已拼好，正在确认源节目有没有变化…"
        : `云端正在后台下载，已下载 ${done}/${total} 段…`,
    });
    if (total > 0 && done >= total) {
      const finishDone = async (message: string) => {
        await updateDownloadJob(ctx, job.id, {
          status: "done",
          totalSegments: total,
          doneSegments: total,
          message,
        });
        await touchProgram(ctx, job.videoId);
        ctx.invalidateQueries();
        const rest = await activeDownloadJobs(ctx);
        const [row] = await db
          .select()
          .from(schema.downloadJobs)
          .where(eq(schema.downloadJobs.id, job.id));
        return {
          active: rest.length > 0,
          remainingJobs: rest.length,
          job: row ? downloadJobViewOf(row) : null,
          message,
          retryAfterSec: 0,
        };
      };
      if (!counts.hasMerged) {
        // 分段下齐但整档还没拼：拼成整档并删除片段（v3.9），以后
        // 直接播整档。服务端读不回已存片段的字节（blobs 只有地址，
        // 相对地址取不回），拼的时候逐段重新取一遍字节再拼；拼接
        // 受阻也不算下载失败，片段保留、播放时还会再拼。
        await updateDownloadJob(ctx, job.id, {
          message: "分段已下齐，正在拼成整档完整文件…",
        });
        const merged = await buildMergedAudio(ctx, job.videoId, true);
        return finishDone(
          merged.ok
            ? "已全部下载并拼成整档，片段已删除，整档保留在云端；之后点播放先播云端整档出声，后台把整档备到手机内存。"
            : "已全部预下载到缓存，播放时会自动拼成整档。",
        );
      }
      // 整档已拼好：重新解析确认源节目没被修改（v3.9）。没变化就
      // 保留整档（顺手清理还没删的片段）；变了 saveProgram 已删旧
      // 整档与片段，下面按新内容从零重新下载拼接。解析实例没返回
      // 时先保留整档，下次播放/预下载再确认，不把能听的整档弄丢。
      const resolved = await resolveProgram(job.videoId, 0).catch(
        () => null,
      );
      if (!resolved) {
        return finishDone(
          "整档已拼好；这次没连上解析实例确认源节目有没有变化，先保留整档，下次播放或预下载时再确认。",
        );
      }
      const saved = await saveProgram(ctx, job.videoId, resolved);
      // v5.3：同上，后台确认源变化不取封面。
      if (!saved.contentChanged) {
        await cleanupSegmentsAfterMerged(ctx, job.videoId);
        return finishDone(
          "已确认源节目没变化，整档已拼好，片段已删除，整档保留在云端。",
        );
      }
      // 内容变了：旧整档已删，重新读新分段表，从零下载。
      [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, job.videoId));
      if (!program) {
        await updateDownloadJob(ctx, job.id, {
          status: "failed",
          message: "节目存档读不回来，后台下载停了，过一会儿再点预下载重试。",
        });
        ctx.invalidateQueries();
        const rest = await activeDownloadJobs(ctx);
        return {
          active: rest.length > 0,
          remainingJobs: rest.length,
          job: null,
          message: "节目存档读不回来。",
          retryAfterSec: 0,
        };
      }
      try {
        groups = JSON.parse(program.segmentsJson) as AudioGroup[];
      } catch {
        groups = [];
      }
      counts = await programCacheCounts(ctx, job.videoId);
      total = groups.length;
      done = counts.done;
      await updateDownloadJob(ctx, job.id, {
        totalSegments: total,
        doneSegments: done,
        title: program.title,
        message:
          "发现源节目内容已变化，旧整档已删除，正在按新内容重新下载…",
      });
    }
    let state: StreamState = {
      streamUrl: program.streamUrl,
      aot: program.aot,
      sfi: program.sfi,
      channels: program.channels,
      groups,
    };
    const missing: number[] = [];
    for (let seg = 0; seg < total; seg += 1) {
      if (!counts.ready.has(seg)) missing.push(seg);
    }
    const deadline = Date.now() + 35_000;
    let attempted = 0;
    const failedSegs: number[] = [];
    for (const seg of missing) {
      if (attempted > 0 && Date.now() > deadline) break;
      // 用户点了停止：立刻停，不再取下一段。
      const [fresh] = await db
        .select()
        .from(schema.downloadJobs)
        .where(eq(schema.downloadJobs.id, job.id));
      if (!fresh || fresh.status === "cancelled") {
        ctx.invalidateQueries();
        const rest = await activeDownloadJobs(ctx);
        return {
          active: rest.length > 0,
          remainingJobs: rest.length,
          job: fresh ? downloadJobViewOf(fresh) : null,
          message: "后台下载已停止，已下载好的段保留。",
          retryAfterSec: 0,
        };
      }
      attempted += 1;
      const got = await fetchAndStoreSegment(
        ctx,
        job.videoId,
        seg,
        state,
        (Math.floor(Date.now() / JOB_RETRY_AFTER_MS) + seg) % 12,
      );
      if (got) {
        state = got.state;
        done += 1;
        await updateDownloadJob(ctx, job.id, {
          doneSegments: done,
          message: `云端正在后台下载，已下载 ${done}/${total} 段…`,
        });
      } else {
        failedSegs.push(seg);
      }
    }
    await touchProgram(ctx, job.videoId);
    await enforceCacheLimits(ctx, job.videoId);
    const after = await programCacheCounts(ctx, job.videoId);
    done = after.done;
    if (total > 0 && done >= total) {
      // 下齐就拼成整档并删除片段（v3.9），关掉空间也一样；服务端
      // 读不回已存片段字节，拼的时候逐段重新取字节。拼接受阻时
      // 分段保留，播放时自动再拼，不算下载失败。
      if (!after.hasMerged) {
        await updateDownloadJob(ctx, job.id, {
          message: "分段已下齐，正在拼成整档完整文件…",
        });
      }
      const merged = after.hasMerged
        ? null
        : await buildMergedAudio(ctx, job.videoId, true);
      await updateDownloadJob(ctx, job.id, {
        status: "done",
        doneSegments: total,
        message:
          after.hasMerged || merged?.ok
            ? "已全部下载并拼成整档，片段已删除，整档保留在云端；之后点播放先播云端整档出声，后台把整档备到手机内存。"
            : "已全部预下载到缓存，播放时会自动拼成整档。",
      });
    } else if (total === 0) {
      await updateDownloadJob(ctx, job.id, {
        status: "failed",
        doneSegments: 0,
        message: "这档节目没有分段信息，后台下载停了，重新点一次播放解析后再试。",
      });
    } else if (attempted >= missing.length && failedSegs.length > 0) {
      // v3.6：这一轮没取到的段不标失败停下。实例/音频源间歇性不可用
      // 时短窗口重试熬不过去，任务回到队列约 90 秒后再试一轮（换实例/
      // 格式轮换），持续到下完；用户点停止才会真的停。
      await updateDownloadJob(ctx, job.id, {
        status: "queued",
        doneSegments: done,
        message: `${JOB_RETRY_PREFIX}第 ${failedSegs.map((n) => n + 1).join("、")} 段这次没取到（解析实例或音频源暂时没返回），已下载 ${done}/${total} 段保留，云端会换实例/格式持续重试，关掉空间也会继续。`,
      });
    } else {
      await updateDownloadJob(ctx, job.id, {
        status: "queued",
        doneSegments: done,
        message: `云端正在后台下载，已下载 ${done}/${total} 段，关掉空间也会继续…`,
      });
    }
    ctx.invalidateQueries();
    const rest = await activeDownloadJobs(ctx);
    const [row] = await db
      .select()
      .from(schema.downloadJobs)
      .where(eq(schema.downloadJobs.id, job.id));
    return {
      active: rest.length > 0,
      remainingJobs: rest.length,
      job: row ? downloadJobViewOf(row) : null,
      message: row?.message ?? "",
      retryAfterSec: row ? jobRetryAfterSec(row) : 0,
    };
  })().finally(() => {
    if (advanceInFlight === task) advanceInFlight = null;
  });
  advanceInFlight = task;
  return task;
}

/** 整档单文件（v3.8 无缝播放的核心）：把全部 ADTS 分段按顺序拼成
 *  一个连续文件 download/<id>.aac。分段是在 DASH 边界按完整 AAC
 *  帧切的，拼回去就是原始帧序列，单文件连续解码段口没有静默
 *  （实测分开解码每段段首约 22 毫秒 priming 静默，连续解码段口
 *  最大静默 6 个采样）。「下载整档」存手机和整档无缝播放共用
 *  这一份文件。requireAllCached=true（播放用）时分段没下齐直接
 *  返回不拼，不为了拼文件去等音频源；下齐了先试着用已缓存分段
 *  的字节拼（blob 地址能服务端取回时零外网流量），取不回再走
 *  逐段重新取的自动恢复链。cachedOnly=true（后台队列/整档下载
 *  快速路径）时只用已缓存分段字节拼，取不回就返回失败、片段
 *  保留，不为了拼文件把全部段向音频源重取一遍。拼好并校验文件
 *  大小后删除片段（v3.9），只留整档；已有整档但片段还没删的
 *  旧节目在这里清理，整档大小与齐全片段对不上时重新拼。同一档
 *  同时只拼一次，重复调用接上正在拼的那次。 */
type MergedAudioResult = {
  ok: boolean;
  url: string;
  filename: string;
  sizeBytes: number;
  totalSegments: number;
  readySegments: number;
  message: string;
};
const mergedBuildInFlight = new Map<string, Promise<MergedAudioResult>>();
function buildMergedAudio(
  ctx: Ctx,
  videoId: string,
  requireAllCached: boolean,
  cachedOnly = false,
): Promise<MergedAudioResult> {
  const existing = mergedBuildInFlight.get(videoId);
  if (existing) return existing;
  const task = (async (): Promise<MergedAudioResult> => {
    const db = ctx.db<typeof schema>();
    const fail = (
      message: string,
      totalSegments = 0,
      readySegments = 0,
    ): MergedAudioResult => ({
      ok: false,
      url: "",
      filename: "",
      sizeBytes: 0,
      totalSegments,
      readySegments,
      message,
    });
    let [program] = await db
      .select()
      .from(schema.programs)
      .where(eq(schema.programs.videoId, videoId));
    if (!program || program.scheme !== SCHEME) {
      if (requireAllCached) {
        return fail("这档节目还没存档分段表，整档还没法拼。");
      }
      const resolved = await resolveProgram(videoId).catch(() => null);
      if (!resolved) {
        return fail(
          "这档节目这次没解析到（解析实例没返回），拼不了整档，过一会儿再点「下载整档」重试。",
        );
      }
      await saveProgram(ctx, videoId, resolved);
      // v5.3：拼整档不等封面，封面亮屏点播时再取。
      await enforceCacheLimits(ctx, videoId);
      [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, videoId));
    }
    if (!program) return fail("这档节目存档后读不回来，过一会儿再试。");
    let groups: AudioGroup[];
    try {
      groups = JSON.parse(program.segmentsJson) as AudioGroup[];
    } catch {
      return fail("这档节目的分段表读不出来，重新点一次播放解析后再下载整档。");
    }
    if (!Array.isArray(groups) || groups.length === 0) {
      return fail("这档节目没有分段信息，重新点一次播放解析后再下载整档。");
    }
    const filename = downloadFilename(program.title, videoId);
    const mergedKey = mergedBlobKey(videoId);
    const prepared = await db
      .select()
      .from(schema.preparedSegments)
      .where(eq(schema.preparedSegments.videoId, videoId));
    const readyRows = prepared.filter((p) =>
      p.blobKey.startsWith("audio/v2/"),
    );
    const readyByIndex = new Map(readyRows.map((p) => [p.segmentIndex, p]));
    const readySegments = groups.filter((_, i) => readyByIndex.has(i)).length;
    const existingSize = await mergedBlobSize(ctx, videoId);
    if (
      existingSize > 0 &&
      mergedLooksValid(existingSize, groups.length, prepared)
    ) {
      // 已有整档：清理还没删的片段（大小对得上才删），直接返回。
      await cleanupSegmentsAfterMerged(ctx, videoId);
      await touchProgram(ctx, videoId);
      return {
        ok: true,
        url: await ctx.blobs.getUrl(mergedKey),
        filename,
        sizeBytes: existingSize,
        totalSegments: groups.length,
        readySegments: groups.length,
        message: "整档文件已经拼好了，片段已删除，整档保留在云端。",
      };
    }
    if (requireAllCached && readySegments < groups.length) {
      return fail(
        `分段还没下齐（${readySegments}/${groups.length} 段），下齐后自动拼成整档无缝播放。`,
        groups.length,
        readySegments,
      );
    }
    // 先试用已缓存分段的字节拼：blob 地址是绝对地址且能取回完整
    // 字节时，不用再向音频源重新取全部段。取不回（相对地址等）
    // 就落到下面的逐段重新取。
    let parts: Uint8Array[] | null = null;
    if (readySegments === groups.length) {
      const cachedParts: Uint8Array[] = [];
      let cachedOk = true;
      for (let index = 0; index < groups.length; index += 1) {
        const row = readyByIndex.get(index);
        if (!row) {
          cachedOk = false;
          break;
        }
        try {
          const url = await ctx.blobs.getUrl(row.blobKey);
          if (!/^https?:\/\//.test(url)) {
            cachedOk = false;
            break;
          }
          const res = await fetch(url, {
            signal: AbortSignal.timeout(30_000),
          });
          if (!res.ok) {
            cachedOk = false;
            break;
          }
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.length === 0 || bytes.length !== row.sizeBytes) {
            cachedOk = false;
            break;
          }
          cachedParts.push(bytes);
        } catch {
          cachedOk = false;
          break;
        }
      }
      if (cachedOk && cachedParts.length === groups.length) {
        parts = cachedParts;
      }
    }
    if (!parts && cachedOnly) {
      return fail(
        "分段已下齐，但云端这次没法直接用已缓存分段拼整档，片段保留着；播放时会自动再拼。",
        groups.length,
        readySegments,
      );
    }
    if (!parts) {
      // 逐段取回 ADTS（顺手存进缓存，缺的段就此补齐），每段都走
      // 自动恢复链（退避重试、重新解析换地址、换实例/格式），新
      // 地址带到下一段继续用；全部取齐后按顺序拼成一个文件。
      let state: StreamState = {
        streamUrl: program.streamUrl,
        aot: program.aot,
        sfi: program.sfi,
        channels: program.channels,
        groups,
      };
      const fetched: Uint8Array[] = [];
      for (let index = 0; index < groups.length; index += 1) {
        if (!groups[index]) {
          return fail(`分段表里缺第 ${index + 1} 段。`, groups.length, readySegments);
        }
        const got = await fetchAndStoreSegment(ctx, videoId, index, state, index);
        if (!got) {
          return fail(
            `第 ${index + 1} / ${groups.length} 段自动重试多次还是没取到，整档还没拼成。已经下载好的段都保留着，过一会儿再点「下载整档」会接着补齐再拼。`,
            groups.length,
            readySegments,
          );
        }
        state = got.state;
        fetched.push(got.adts);
      }
      parts = fetched;
    }
    const totalBytes = parts.reduce((sum, part) => sum + part.length, 0);
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.length;
    }
    // 整档要重写了，旧的封装 m4a 先删，免得和新整档对不上还
    // 被下载到手机（v7.0）。
    await ctx.blobs.delete(m4aBlobKey(videoId)).catch(() => undefined);
    await ctx.blobs.put(mergedKey, merged, { contentType: "audio/aac" });
    // 校验整档文件真的存好了（大小对上）才删除片段（v3.9）；
    // 校验不过片段保留，下次还能接着拼/分段播放。
    const verified = await cleanupSegmentsAfterMerged(ctx, videoId, {
      force: true,
      expectedSize: totalBytes,
    });
    if (!verified) {
      return fail(
        "整档文件这次没存好，片段都保留着，过一会儿再试。",
        groups.length,
        groups.length,
      );
    }
    // v7.0：整档字节还在内存里，顺手无损封装一份真 .m4a 缓存
    // （download-m4a/<id>.m4a），下载到手机直接取这一份。封装
    // 失败不影响整档和播放——下载时客户端还能自己封装。
    try {
      const { m4a } = remuxAdtsToM4a(merged, aacParamsOf(program));
      if (m4a.length > 0) {
        await ctx.blobs.put(m4aBlobKey(videoId), m4a, {
          contentType: "audio/mp4",
        });
      }
    } catch {
      // 封装不了就先不缓存，下载到手机时客户端封装兜底。
    }
    await touchProgram(ctx, videoId);
    await enforceCacheLimits(ctx, videoId);
    ctx.invalidateQueries();
    return {
      ok: true,
      url: await ctx.blobs.getUrl(mergedKey),
      filename,
      sizeBytes: totalBytes,
      totalSegments: groups.length,
      readySegments: groups.length,
      message: `已把 ${groups.length} 段拼成一个完整文件，片段已删除，整档保留在云端。`,
    };
  })().finally(() => {
    if (mergedBuildInFlight.get(videoId) === task) {
      mergedBuildInFlight.delete(videoId);
    }
  });
  mergedBuildInFlight.set(videoId, task);
  return task;
}

export const Actions = {
  getRecents: defineAction({
    description: "取最近输入过的节目链接，供输入框自动补全建议。",
    request: z.object({}),
    response: z.object({ recents: z.array(recentView) }),
    async handler(ctx) {
      return { recents: await listRecents(ctx) };
    },
  }),

  getLibrary: defineAction({
    description:
      "取节目收藏（每档带所属分类、预下载状态——云端整档已拼好为 100% 且 hasMerged=true——和 AI 推荐理由）、节目分类（文件夹，含最外层「AI推荐」）、频道收藏（频道当分类文件夹：name 是听油管显示名、trueName 是油管真名、parentCategoryId 是频道文件夹所在的节目分类，0 为频道收藏顶层）、最近播放档数，以及 AI推荐状态（是否开启、文件夹 id、没看的档数、最近添加的推荐，供主界面信息行显示）。",
    request: z.object({}),
    response: z.object({
      favoritePrograms: z.array(favoriteProgramView),
      categories: z.array(categoryView),
      favoriteChannels: z.array(favoriteChannelView),
      // 最近播放里有几档（首页「最近播放」入口显示用）。
      recentPlayedCount: z.number(),
      aiRecommend: aiRecommendView,
    }),
    async handler(ctx) {
      // 先保证「AI推荐」文件夹存在（开启时），分类列表里才有它。
      const aiRecommend = await aiRecommendInfo(ctx);
      const historyRows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.playHistory);
      return {
        favoritePrograms: await listFavoritePrograms(ctx),
        categories: await listCategories(ctx),
        favoriteChannels: await listFavoriteChannels(ctx),
        recentPlayedCount: historyRows.length,
        aiRecommend,
      };
    },
  }),

  getRecentPlayed: defineAction({
    description:
      "取最近播放列表：真实播放过的节目按最近一次播放时间从新到旧排序，同一档只一条；每档带预下载状态（云端整档已拼好为 100% 且 hasMerged=true）、是否已在节目收藏里和最近播放时间。用户问最近听了什么时用这个，不要拿最近输入链接冒充播放记录。",
    request: z.object({}),
    response: z.object({
      programs: z.array(recentPlayedView),
    }),
    async handler(ctx) {
      return { programs: await listRecentPlayed(ctx) };
    },
  }),

  recordPlayback: defineAction({
    description:
      "记录一次真实播放到最近播放（界面在声音真正开始播放时自动调用，播放界面、节目收藏/频道列表行内播放、最近播放里再播都算）：同一档只保留一条，播放时间更新为这次。不要手动调用它伪造播放记录。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
      title: z.string().trim().max(500).optional(),
      author: z.string().trim().max(200).optional(),
      authorId: z.string().trim().max(40).optional(),
      durationSec: z.number().int().min(0).max(86400).optional(),
      published: z.number().int().min(0).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      playedAtMs: z.number(),
    }),
    async handler(ctx, args) {
      return recordPlayback(ctx, args);
    },
  }),

  getAudioFiles: defineAction({
    description:
      "取音频文件空间管理清单（服务端音频）：列服务端已有音频文件的节目（整档已拼好 hasMerged=true，或只有部分片段；audioBytes/cloudBytes 是服务端大小）；从未下载的不要。按大小从大到小排序，带频道/作者、分类、是否已收藏、是否还在后台下载队列。用户问服务端音频占了多少、哪些节目已拼好整档、占空间最大时用这个。拼接后只删片段、整档保留在服务端；下载到手机或发到聊天都不删除服务端整档。播放时整档只备到手机内存，不存 Muse 管理的手机本地存储。",
    request: z.object({}),
    response: z.object({
      items: z.array(audioFileView),
      totalBytes: z.number(),
    }),
    async handler(ctx) {
      return listAudioFiles(ctx);
    },
  }),

  clearAudioFiles: defineAction({
    description:
      "删除选中节目的服务端音频文件（用户在音频文件空间管理勾选后点「删除服务端整档/片段」时调用，也可以应用户语音要求删除服务端整档）：服务端片段和已拼好的整档都删，释放服务端空间；不删节目收藏、不动分类/频道收藏/最近播放记录，也不删已下载到手机的那份。还在后台下载队列里的节目会先停掉它的下载任务。返回释放了多少字节。",
    request: z.object({
      videoIds: z.array(z.string().regex(/^[\w-]{11}$/)).min(1).max(200),
    }),
    response: z.object({
      ok: z.boolean(),
      clearedPrograms: z.number(),
      freedBytes: z.number(),
      stoppedJobs: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      return clearAudioFiles(ctx, args.videoIds);
    },
  }),

  deleteFavoritePrograms: defineAction({
    description:
      "彻底删除勾选的节目（用户在节目收藏分类上方点「删除节目」、确认后调用，也可以应用户语音要求删除某档节目）：节目收藏记录、最近播放、服务端整档和片段、封面、节目存档一起删，正在后台下载的先停掉任务；不删已下载到手机的那份，不动频道收藏和分类文件夹。频道下面没有这个功能——频道节目是现刷出来的、不是服务端存的内容。返回删了几档、释放了多少字节。",
    request: z.object({
      videoIds: z.array(z.string().regex(/^[\w-]{11}$/)).min(1).max(200),
    }),
    response: z.object({
      ok: z.boolean(),
      deletedPrograms: z.number(),
      freedBytes: z.number(),
      stoppedJobs: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      return deleteFavoritePrograms(ctx, args.videoIds);
    },
  }),

  clearStoredLocallyMark: defineAction({
    description:
      "清旧版「已存手机本地」标记（legacy：5.4 打开空间清理旧版 IndexedDB 音频后自动调用）。云端音频不动；不要手动调用来改变播放状态，旧标记本来就不影响播放/预下载。",
    request: z.object({
      videoIds: z.array(z.string().regex(/^[\w-]{11}$/)).min(1).max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      cleared: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      return clearStoredLocallyMarks(ctx, args.videoIds);
    },
  }),

  favoriteLink: defineAction({
    description:
      "把输入框里的链接加入收藏：是节目链接（watch/youtu.be/shorts/裸视频 ID）就加入节目收藏，是频道链接（/channel/UC…、/@handle、/c/名称、裸频道 ID）就加入频道收藏；已经在收藏里会如实说明，不会取消收藏。",
    request: z.object({
      url: z.string().trim().min(1).max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      kind: z.enum(["program", "channel", ""]),
      alreadyFavorite: z.boolean(),
      title: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const videoId = parseVideoId(args.url);
      if (videoId) {
        const added = await ensureFavoriteProgram(ctx, videoId);
        return {
          ok: added.ok,
          kind: "program" as const,
          alreadyFavorite: added.alreadyFavorite,
          title: added.title,
          message: added.message,
        };
      }
      const channelId = await resolveChannelRef(args.url).catch(() => null);
      if (channelId) {
        const added = await ensureFavoriteChannel(ctx, channelId);
        return {
          ok: added.ok,
          kind: "channel" as const,
          alreadyFavorite: added.alreadyFavorite,
          title: added.name,
          message: added.message,
        };
      }
      return {
        ok: false,
        kind: "" as const,
        alreadyFavorite: false,
        title: "",
        message:
          "没认出这是节目链接还是频道链接。节目链接是 watch / youtu.be / shorts 那种，频道链接是 youtube.com/@频道名 或 youtube.com/channel/UC… 那种。",
      };
    },
  }),

  addFavoriteProgram: defineAction({
    description:
      "把一档节目加入节目收藏（用户通过语音聊天让 Muse 添加节目时用）：传节目链接（watch/youtu.be/shorts）或 11 位视频 ID，服务端取节目信息存入收藏；可带 categoryName 把节目放进那个节目分类（分类不存在会自动新建，已收藏的节目会被移进该分类）。已在收藏里不会重复加，也不会取消。想取消收藏用 toggleFavoriteProgram。",
    request: z.object({
      url: z.string().trim().min(1).max(500),
      categoryName: z.string().trim().min(1).max(60).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      alreadyFavorite: z.boolean(),
      title: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const videoId = parseVideoId(args.url);
      if (!videoId) {
        return {
          ok: false,
          alreadyFavorite: false,
          title: "",
          message:
            "没认出这是节目链接或视频 ID。要加频道收藏请用 addFavoriteChannel。",
        };
      }
      let categoryId = 0;
      let categoryNote = "";
      if (args.categoryName) {
        const category = await ensureCategoryByName(ctx, args.categoryName);
        categoryId = category.id;
        categoryNote = category.created
          ? `，并新建了分类「${category.name}」`
          : `，放进了分类「${category.name}」`;
      }
      const added = await ensureFavoriteProgram(ctx, videoId, {}, categoryId);
      return {
        ...added,
        message: added.ok
          ? `${added.message.replace(/。$/, "")}${categoryNote}。`
          : added.message,
      };
    },
  }),

  addFavoriteChannel: defineAction({
    description:
      "把一个频道加入频道收藏（用户通过语音聊天让 Muse 添加频道时用）：传频道链接（/channel/UC…、/@handle、/c/名称）、频道 ID，或频道名称（名称与搜索结果完全一致时直接加入，否则返回候选名称供确认）；已在收藏里不会重复加，也不会取消。想取消收藏用 toggleFavoriteChannel。",
    request: z.object({
      url: z.string().trim().min(1).max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      alreadyFavorite: z.boolean(),
      name: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const channelId = await resolveChannelRef(args.url).catch(() => null);
      if (channelId) return ensureFavoriteChannel(ctx, channelId);
      if (/^https?:\/\//i.test(args.url) || args.url.includes("youtube.com")) {
        return {
          ok: false,
          alreadyFavorite: false,
          name: "",
          message:
            "没认出这是频道链接。频道链接是 youtube.com/@频道名 或 youtube.com/channel/UC… 那种；节目链接请用 addFavoriteProgram。",
        };
      }
      // 当作频道名称：与搜索结果完全同名才直接加入，避免加错频道。
      const found = await searchChannelCandidates(ctx, args.url);
      if (!found.ok) {
        return {
          ok: false,
          alreadyFavorite: false,
          name: "",
          message: "这次没搜到频道（解析实例没返回），过一会儿再试。",
        };
      }
      const exact = found.channels.find((c) => c.name === args.url.trim());
      if (exact) {
        return ensureFavoriteChannel(ctx, exact.channelId, exact.name);
      }
      const names = found.channels.slice(0, 5).map((c) => `「${c.name}」`);
      return {
        ok: false,
        alreadyFavorite: false,
        name: "",
        message:
          names.length > 0
            ? `没找到完全同名的频道，搜到的有：${names.join("、")}。确认是哪一个后，用它的频道链接或 ID 再加。`
            : "没搜到这个名称的频道，换个说法或给频道链接再试。",
      };
    },
  }),

  getSettings: defineAction({
    description:
      "取设置和当前占用：是否允许 AI 推荐（默认开启）、用户写的 AI 推荐条件 aiRecommendCriteria（想让 AI 推荐什么样的节目/频道，空字符串表示没写、按收藏与收听习惯推荐）、服务端音频总存储上限 cacheLimitMb（MB，默认 3072MB 即 3GB）和服务端保存节目上限 programLimit（档，默认 300，0 表示不限制；小齿轮设置里改，超过任一上限按最早下载的整档先删服务端音频，不删收藏），以及服务端音频当前占用和已有音频文件的节目数。",
    request: z.object({}),
    response: settingsView,
    async handler(ctx) {
      return settingsViewOf(ctx, "");
    },
  }),

  updateSettings: defineAction({
    description:
      "保存设置：是否允许 AI 推荐（默认开启；关掉后 Muse 后台不再往「AI推荐」文件夹加节目，已推荐的保留）、AI 推荐条件 aiRecommendCriteria（用户描述想让 AI 推荐什么样的节目/频道，如慢速英语、时事谈话、收藏的频道更新时优先推新节目；每天推荐时先读它并按它找，传空字符串表示清空、改回按收藏与收听习惯推荐，不传则保持原样；用户语音说想让 AI 推荐什么时，先 getSettings 取现有设置，再带上新条件调用本动作）、服务端音频总存储上限 cacheLimitMb（MB，默认 3072 即 3GB，0 表示不限制）和服务端保存节目上限 programLimit（档，默认 300，0 表示不限制；用户说「把服务端存储上限改成 5GB」「最多留 500 档」就是改这两个，先 getSettings 取现有值再带上改）。上限只算服务端音频文件（整档+片段），超过任一上限按最早下载的整档先删服务端音频（正在听的不清，收藏保留）；保存后立刻按新上限清理。",
    request: z.object({
      cacheLimitMb: z.number().int().min(0).max(102400),
      programLimit: z.number().int().min(0).max(10000),
      aiRecommendEnabled: z.boolean(),
      aiRecommendCriteria: z.string().trim().max(1000).optional(),
      externalPlayer: z.enum(["vlc", "infuse", "nplayer"]).optional(),
    }),
    response: settingsView,
    async handler(ctx, args) {
      const current = await readSettings(ctx);
      const criteria =
        args.aiRecommendCriteria ?? current.aiRecommendCriteria;
      await writeSettings(ctx, {
        ...current,
        cacheLimitMb: args.cacheLimitMb,
        programLimit: args.programLimit,
        aiRecommendEnabled: args.aiRecommendEnabled,
        aiRecommendCriteria: criteria,
        externalPlayer: args.externalPlayer ?? current.externalPlayer,
      });
      if (args.aiRecommendEnabled) await ensureAiCategory(ctx);
      const result = await enforceCacheLimits(ctx);
      ctx.invalidateQueries();
      const aiNote = args.aiRecommendEnabled
        ? criteria
          ? "AI推荐已开启，Muse 会在后台按你写的推荐条件为你找节目，放进节目收藏最外层的「AI推荐」文件夹。"
          : "AI推荐已开启，Muse 会在后台为你找节目，放进节目收藏最外层的「AI推荐」文件夹。"
        : "AI推荐已关掉，后台不再添加新节目；「AI推荐」文件夹里已有的节目保留不动。";
      return settingsViewOf(
        ctx,
        result.clearedPrograms > 0
          ? `设置已保存，并按新上限删除了 ${result.clearedPrograms} 档最早下载的服务端音频（整档优先）。${aiNote}`
          : `设置已保存。${aiNote}`,
      );
    },
  }),

  requestAiRecommendations: defineAction({
    description:
      "让 Muse 在后台为用户找 AI 推荐节目：先读设置里用户写的推荐条件（想让 AI 推荐什么样的节目/频道），写了就按条件搜索油管，没写则根据用户收藏的节目/频道和收听习惯搜索；找到的节目加进节目收藏最外层的「AI推荐」文件夹，主界面信息行会提醒。每天定时自动调用一次，用户在「AI推荐」文件夹里点「现在找一找」也会调用；设置里关掉「允许 AI 推荐」后调用不会找、不会加。还没看的推荐太多时也会先停一停，避免堆积。",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      started: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx) {
      const settings = await readSettings(ctx);
      if (!settings.aiRecommendEnabled) {
        return {
          ok: true,
          started: false,
          message:
            "AI推荐在设置里是关掉的，后台不会添加节目。想开启的话，点首页右上角齿轮，勾上「允许 AI 推荐」。",
        };
      }
      await ensureAiCategory(ctx);
      const db = ctx.db<typeof schema>();
      const aiRows = await db.select().from(schema.aiRecommendations);
      const unseen = aiRows.filter((r) => !r.seenAt).length;
      if (unseen >= AI_UNSEEN_LIMIT) {
        return {
          ok: true,
          started: false,
          message: `「AI推荐」文件夹里还有 ${unseen} 档没看的节目，先不找新的了。看过之后 Muse 会继续为你找。`,
        };
      }
      const now = new Date();
      const bucket = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${now.getHours()}`;
      const criteria = settings.aiRecommendCriteria.trim();
      const task = await ctx.agent.spawnTask(
        [
          `为听油管空间（slug: you-guan-yin-pin-ce-shi）的用户找 AI 推荐节目（本轮标识 ${bucket}）。`,
          ...(criteria
            ? [
                `用户在设置里写了推荐条件，这是本轮找节目的首要依据，请按它来找：「${criteria}」`,
                "条件里如果提到某个频道更新了就优先推它的新节目，就先看那个频道最近发布的新节目；条件里写了题材、类型、时长等要求，就按那些要求搜索。条件没覆盖到的方面，再参考用户收藏的节目/频道和收听习惯。",
              ]
            : [
                "用户没有在设置里写推荐条件，按用户收藏的节目/频道和收听习惯来找。",
              ]),
          "先调用这个空间的 getLibrary 动作，看用户收藏的节目、节目分类、频道收藏，以及已经推荐过什么（aiRecommend.recent 和带 aiReason 的节目），据此判断用户喜欢听什么；也可以结合你对用户习惯的了解。",
          "然后在网上搜索真实存在的油管（YouTube）节目：优先最近发布的、适合只听声音的谈话/讲解类节目（用户主要听声音），和用户收藏的频道、节目题材相关但不要重复。每一档都必须核实是真实节目、拿到准确的 11 位视频 ID，不要编造链接或 ID。",
          "选 2 到 4 档用户还没收藏、以前也没推荐过的节目，为每一档写一句简短的推荐理由（为什么觉得用户会感兴趣）。",
          "最后调用 addAiRecommendations 把选好的节目加进去（每档给视频 ID 或链接加推荐理由）。如果实在没找到合适的，也调用 addAiRecommendations 传空列表，不要硬凑。",
          "不要给用户发消息，不要改动用户已有的收藏和分类。",
        ].join("\n"),
        { expectsAction: "addAiRecommendations", dedupeKey: `ai-recommend-${bucket}` },
      );
      if (!task.ok) {
        return {
          ok: false,
          started: false,
          message: "这次没能启动后台查找，过一会儿再点「现在找一找」试试。",
        };
      }
      return {
        ok: true,
        started: true,
        message:
          "Muse 已经在后台为你找节目了，找到的会放进「AI推荐」文件夹，主界面信息行也会提醒你。可以先去听别的，不用等在这里。",
      };
    },
  }),

  addAiRecommendations: defineAction({
    description:
      "把 Muse 后台找到的推荐节目加进节目收藏最外层的「AI推荐」文件夹（后台推荐任务找完后调用；用户语音让 Muse 推荐几档节目时也可以用）。每档给节目链接或 11 位视频 ID，加一句推荐理由。已经收藏、以前推荐过的不会重复加，也不会动用户已有的收藏位置。设置里关掉「允许 AI 推荐」时不会添加。传空列表表示这轮没找到合适的。",
    request: z.object({
      items: z
        .array(
          z.object({
            url: z.string().trim().min(1).max(500),
            reason: z.string().trim().max(200).optional(),
          }),
        )
        .max(10),
    }),
    response: z.object({
      ok: z.boolean(),
      added: z.number(),
      skipped: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const settings = await readSettings(ctx);
      if (!settings.aiRecommendEnabled) {
        return {
          ok: false,
          added: 0,
          skipped: args.items.length,
          message: "AI推荐在设置里是关掉的，这次没有添加节目。",
        };
      }
      if (args.items.length === 0) {
        return {
          ok: true,
          added: 0,
          skipped: 0,
          message: "这轮没找到合适的推荐节目，下次再找。",
        };
      }
      const categoryId = await ensureAiCategory(ctx);
      const db = ctx.db<typeof schema>();
      let added = 0;
      let skipped = 0;
      const addedTitles: string[] = [];
      for (const item of args.items) {
        if (added >= 4) {
          skipped += 1;
          continue;
        }
        const videoId = parseVideoId(item.url);
        if (!videoId) {
          skipped += 1;
          continue;
        }
        const [alreadyRecommended] = await db
          .select()
          .from(schema.aiRecommendations)
          .where(eq(schema.aiRecommendations.videoId, videoId));
        const [alreadyFavorite] = await db
          .select()
          .from(schema.favoritePrograms)
          .where(eq(schema.favoritePrograms.videoId, videoId));
        if (alreadyRecommended || alreadyFavorite) {
          // 以前推荐过或用户已经收藏了：不重复加，也不挪动用户的位置。
          skipped += 1;
          continue;
        }
        const result = await ensureFavoriteProgram(ctx, videoId, {}, categoryId);
        if (!result.ok) {
          skipped += 1;
          continue;
        }
        const [fav] = await db
          .select()
          .from(schema.favoritePrograms)
          .where(eq(schema.favoritePrograms.videoId, videoId));
        await db.insert(schema.aiRecommendations).values({
          videoId,
          title: fav?.title || result.title,
          author: fav?.author || "",
          reason: item.reason?.trim() ?? "",
          addedAt: new Date(),
          seenAt: null,
        });
        added += 1;
        addedTitles.push(fav?.title || result.title);
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        added,
        skipped,
        message:
          added > 0
            ? `已为你添加 ${added} 档 AI 推荐节目到「AI推荐」文件夹：${addedTitles.map((t) => `「${t}」`).join("、")}。${skipped > 0 ? `另外 ${skipped} 档已经收藏或推荐过了，没有重复加。` : ""}`
            : "这几档节目已经收藏或推荐过了，没有重复添加。",
      };
    },
  }),

  markAiRecommendationsSeen: defineAction({
    description:
      "把 AI 推荐节目标为已看（用户打开「AI推荐」文件夹时调用），主界面信息行的「还没看」提醒随之消失。",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), marked: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.aiRecommendations);
      const unseen = rows.filter((r) => !r.seenAt);
      for (const row of unseen) {
        await db
          .update(schema.aiRecommendations)
          .set({ seenAt: new Date() })
          .where(eq(schema.aiRecommendations.videoId, row.videoId));
      }
      if (unseen.length > 0) ctx.invalidateQueries();
      return { ok: true, marked: unseen.length };
    },
  }),

  toggleFavoriteProgram: defineAction({
    description:
      "收藏或取消收藏一档节目（节目收藏列表一行一档，点一行就播放）。已收藏的再调用一次即取消。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
      title: z.string().trim().max(300).optional(),
      author: z.string().trim().max(200).optional(),
      authorId: z.string().trim().max(40).optional(),
      durationSec: z.number().int().min(0).max(86400).optional(),
      published: z.number().int().min(0).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      favorited: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.favoritePrograms)
        .where(eq(schema.favoritePrograms.videoId, args.videoId));
      if (existing) {
        await db
          .delete(schema.favoritePrograms)
          .where(eq(schema.favoritePrograms.videoId, args.videoId));
        ctx.invalidateQueries();
        return { ok: true, favorited: false, message: "已取消收藏这档节目。" };
      }
      const added = await ensureFavoriteProgram(ctx, args.videoId, args);
      return {
        ok: added.ok,
        favorited: added.ok,
        message: added.ok ? "已收藏到「节目收藏」。" : added.message,
      };
    },
  }),

  toggleFavoriteChannel: defineAction({
    description:
      "收藏或取消收藏一个频道（频道收藏列表一行一个频道，点进去看这个频道的节目）。已收藏的再调用一次即取消；收藏时服务端取频道名和头像存入本空间。",
    request: z.object({
      channelId: z.string().regex(/^UC[\w-]{22}$/),
      name: z.string().trim().max(200).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      favorited: z.boolean(),
      name: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      if (existing) {
        await db
          .delete(schema.favoriteChannels)
          .where(eq(schema.favoriteChannels.channelId, args.channelId));
        ctx.invalidateQueries();
        return {
          ok: true,
          favorited: false,
          name: channelDisplayName(existing),
          message: `已取消收藏频道「${channelDisplayName(existing)}」。`,
        };
      }
      const added = await ensureFavoriteChannel(
        ctx,
        args.channelId,
        args.name ?? "",
      );
      return {
        ok: added.ok,
        favorited: added.ok,
        name: added.name,
        message: added.ok
          ? `已收藏频道「${added.name}」到「频道收藏」。`
          : added.message,
      };
    },
  }),

  searchChannels: defineAction({
    description:
      "查找要收藏的频道：输入频道链接（/channel/UC…、/@handle、/c/名称）或频道 ID 直接认出那个频道；输入频道名称则经 Invidious 实例搜索频道，返回候选列表供点选收藏。",
    request: z.object({
      query: z.string().trim().min(1).max(300),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      channels: z.array(
        z.object({
          channelId: z.string(),
          name: z.string(),
          subCount: z.number(),
          alreadyFavorite: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const favRows = await db.select().from(schema.favoriteChannels);
      const favSet = new Set(favRows.map((r) => r.channelId));
      const directId = await resolveChannelRef(args.query).catch(() => null);
      if (directId) {
        const info = await fetchChannelInfo(directId).catch(() => null);
        if (!info) {
          return {
            ok: false,
            message: "认出了频道链接，但这次没取到频道信息，过一会儿再试。",
            channels: [],
          };
        }
        return {
          ok: true,
          message: "",
          channels: [
            {
              channelId: directId,
              name: info.name,
              subCount: 0,
              alreadyFavorite: favSet.has(directId),
            },
          ],
        };
      }
      const found = await searchChannelCandidates(ctx, args.query);
      if (!found.ok) {
        return {
          ok: false,
          message: "这次没搜到频道（解析实例没返回），过一会儿再试。",
          channels: [],
        };
      }
      return {
        ok: true,
        message:
          found.channels.length === 0
            ? "没搜到这个名称的频道，换个说法再试。"
            : "",
        channels: found.channels,
      };
    },
  }),

  getChannelPrograms: defineAction({
    description:
      "取一个频道的节目列表（v6.2 频道当分类文件夹，点进频道就是节目收藏分类那套节目列表界面），按发布时间排序（sort=newest 从新到旧、oldest 从旧到新），服务端经 Invidious 实例取回；channelName 是听油管里显示的名字（用户改过显示名就用显示名），trueChannelName 是油管真名，parentCategoryId 是频道文件夹所在的节目分类（0 = 频道收藏顶层）；每档标注是否已在节目收藏里，并带预下载状态（总段数/已下载段数/已占字节，云端整档已拼好为 100% 且 hasMerged=true），和节目收藏清单一样能在行里直接播放、预下载、发聊天息屏听、下载到本地，也能勾选批量操作。",
    request: z.object({
      channelId: z.string().regex(/^UC[\w-]{22}$/),
      sort: z.enum(["newest", "oldest"]),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      channelId: z.string(),
      channelName: z.string(),
      trueChannelName: z.string(),
      parentCategoryId: z.number(),
      programs: z.array(
        z.object({
          videoId: z.string(),
          title: z.string(),
          durationSec: z.number(),
          published: z.number(),
          isLive: z.boolean(),
          isFavorite: z.boolean(),
          // 预下载状态，同节目收藏清单：总段数（还没解析过为 0）、
          // 已下载到缓存的段数、已占字节。整档已拼好时段数=总段数
          // （100%）、字节=整档大小、hasMerged=true。
          totalSegments: z.number(),
          cachedSegments: z.number(),
          cachedBytes: z.number(),
          hasMerged: z.boolean(),
          // 已拼好的完整音频文件地址（hasMerged 时非空）。
          mergedUrl: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [favChannel] = await db
        .select()
        .from(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      const got = await fetchInstanceJson(
        `/api/v1/channels/${args.channelId}/videos?sort_by=${args.sort}`,
      );
      const data = got ? asRecord(got.data) : {};
      const videos = Array.isArray(data.videos)
        ? data.videos.map(asRecord)
        : [];
      if (!got || videos.length === 0) {
        return {
          ok: false,
          message:
            "这个频道的节目这次没取到（解析实例没返回），过一会儿再点进来试试。",
          channelId: args.channelId,
          channelName: favChannel ? channelDisplayName(favChannel) : "",
          trueChannelName: favChannel?.name ?? "",
          parentCategoryId: favChannel?.parentCategoryId ?? 0,
          programs: [],
        };
      }
      const favRows = await db.select().from(schema.favoritePrograms);
      const favSet = new Set(favRows.map((r) => r.videoId));
      const { totalByVideo, cachedByVideo } = await cacheStateByVideo(ctx);
          const seen = new Set<string>();
      const programs = videos
        .filter((v) => {
          const id = String(v.videoId ?? "");
          if (!/^[\w-]{11}$/.test(id) || seen.has(id)) return false;
          seen.add(id);
          return true;
        })
        .map((v) => ({
          videoId: String(v.videoId),
          title: String(v.title ?? "（无标题）"),
          durationSec: Number(v.lengthSeconds) || 0,
          published: Number(v.published) || 0,
          isLive: Boolean(v.liveNow),
          isFavorite: favSet.has(String(v.videoId)),
          totalSegments: totalByVideo.get(String(v.videoId)) ?? 0,
          cachedSegments: cachedByVideo.get(String(v.videoId))?.count ?? 0,
          cachedBytes: cachedByVideo.get(String(v.videoId))?.bytes ?? 0,
          hasMerged: cachedByVideo.get(String(v.videoId))?.hasMerged ?? false,
          mergedUrl: cachedByVideo.get(String(v.videoId))?.mergedUrl ?? "",
        }))
        .sort((a, b) =>
          args.sort === "newest"
            ? b.published - a.published
            : a.published - b.published,
        );
      const trueChannelName =
        favChannel?.name ||
        String(videos[0]?.author ?? "").trim() ||
        "频道";
      const channelName = favChannel
        ? channelDisplayName(favChannel)
        : trueChannelName;
      return {
        ok: true,
        message: "",
        channelId: args.channelId,
        channelName,
        trueChannelName,
        parentCategoryId: favChannel?.parentCategoryId ?? 0,
        programs,
      };
    },
  }),

  renameFavoriteChannel: defineAction({
    description:
      "给频道收藏里的一个频道改名（v6.2 频道当分类文件夹，上方「频道改名」按钮）：只改听油管里显示的名字，油管上的频道真名不变；填回真名就恢复用真名显示。节目收藏、已下载音频都不动。",
    request: z.object({
      channelId: z.string().regex(/^UC[\w-]{22}$/),
      name: z.string().trim().min(1).max(60),
    }),
    response: z.object({
      ok: z.boolean(),
      name: z.string(),
      trueName: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      if (!row) {
        return {
          ok: false,
          name: "",
          trueName: "",
          message: "这个频道已经不在频道收藏里了。",
        };
      }
      const displayName = args.name === row.name ? "" : args.name;
      await db
        .update(schema.favoriteChannels)
        .set({ displayName })
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      ctx.invalidateQueries();
      return {
        ok: true,
        name: displayName || row.name,
        trueName: row.name,
        message: displayName
          ? `频道在听油管里改名为「${displayName}」；油管上的真名仍是「${row.name}」，没有改。`
          : `频道已恢复用油管真名「${row.name}」显示。`,
      };
    },
  }),

  moveFavoriteChannel: defineAction({
    description:
      "把频道收藏里的一个频道文件夹整体移到别处（v6.2 频道当分类文件夹，上方「移动分类」按钮）：parentCategoryId 传某个节目分类的 id，就把这个频道文件夹移到那个分类下面（在那个分类里也能看到并点进去，频道收藏里也保留入口）；传 0 移回频道收藏顶层、不放在任何分类下面。里面的节目是油管频道节目列表，跟着频道走；节目收藏和已下载音频不动。例外：AI推荐开启时不能把频道文件夹移进「AI推荐」分类。",
    request: z.object({
      channelId: z.string().regex(/^UC[\w-]{22}$/),
      parentCategoryId: z.number().int().min(0),
    }),
    response: z.object({
      ok: z.boolean(),
      parentCategoryId: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      if (!row) {
        return {
          ok: false,
          parentCategoryId: 0,
          message: "这个频道已经不在频道收藏里了。",
        };
      }
      const display = channelDisplayName(row);
      if ((row.parentCategoryId ?? 0) === args.parentCategoryId) {
        return {
          ok: false,
          parentCategoryId: args.parentCategoryId,
          message:
            args.parentCategoryId === 0
              ? `频道文件夹「${display}」已经在频道收藏顶层了。`
              : `频道文件夹「${display}」已经在这个分类下面了。`,
        };
      }
      let parentName = "";
      if (args.parentCategoryId > 0) {
        const [parent] = await db
          .select()
          .from(schema.categories)
          .where(eq(schema.categories.id, args.parentCategoryId));
        if (!parent) {
          return {
            ok: false,
            parentCategoryId: row.parentCategoryId ?? 0,
            message: "要移进的那个分类已经不在了。",
          };
        }
        if (isAiCategory(parent) && (await readSettings(ctx)).aiRecommendEnabled) {
          return {
            ok: false,
            parentCategoryId: row.parentCategoryId ?? 0,
            message:
              "「AI推荐」是 Muse 后台放推荐节目的文件夹，AI推荐开启时不能把频道文件夹移进去。想移的话先在设置里关掉「允许 AI 推荐」。",
          };
        }
        parentName = parent.name;
      }
      await db
        .update(schema.favoriteChannels)
        .set({ parentCategoryId: args.parentCategoryId })
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      ctx.invalidateQueries();
      return {
        ok: true,
        parentCategoryId: args.parentCategoryId,
        message:
          args.parentCategoryId === 0
            ? `已把频道文件夹「${display}」移回频道收藏顶层，不放在任何分类下面。`
            : `已把频道文件夹「${display}」移到分类「${parentName}」下面：在那个分类里能看到这个频道文件夹，频道收藏里也保留入口。`,
      };
    },
  }),

  deleteFavoriteChannel: defineAction({
    description:
      "删除频道收藏里的一个频道文件夹（v6.2 频道当分类文件夹，上方「删除分类」按钮）：等于取消收藏这个频道；节目收藏里已收藏的节目、分类、最近播放和已下载音频都不删，以后重新收藏频道还能再看它的节目。",
    request: z.object({
      channelId: z.string().regex(/^UC[\w-]{22}$/),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      if (!row) return { ok: false, message: "这个频道已经不在频道收藏里了。" };
      await db
        .delete(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `已删除频道文件夹「${channelDisplayName(row)}」（取消收藏这个频道）；节目收藏和已下载音频保留。`,
      };
    },
  }),

  createCategory: defineAction({
    description:
      "在节目收藏里新建一个节目分类（文件夹）：parentId 传 0 建在最外层，传某个分类的 id 就建在那个分类里面（子分类）；同一层已有同名分类时不重复建。",
    request: z.object({
      name: z.string().trim().min(1).max(60),
      parentId: z.number().int().min(0).default(0),
    }),
    response: z.object({
      ok: z.boolean(),
      id: z.number(),
      name: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let parentName = "";
      if (args.parentId > 0) {
        const [parent] = await db
          .select()
          .from(schema.categories)
          .where(eq(schema.categories.id, args.parentId));
        if (!parent) {
          return {
            ok: false,
            id: 0,
            name: args.name,
            message: "要建子分类的那个分类已经不在了，先刷新再试。",
          };
        }
        parentName = parent.name;
      }
      const category = await ensureCategoryByName(ctx, args.name, args.parentId);
      return {
        ok: true,
        id: category.id,
        name: category.name,
        message: category.created
          ? `已${parentName ? `在分类「${parentName}」里` : ""}新建分类「${category.name}」。选中节目后点「移到分类」就能把节目放进去。`
          : `这一层已经有分类「${category.name}」了。`,
      };
    },
  }),

  renameCategory: defineAction({
    description: "给节目收藏里的一个节目分类（文件夹）改名。",
    request: z.object({
      id: z.number().int().min(1),
      name: z.string().trim().min(1).max(60),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.categories);
      const target = rows.find((r) => r.id === args.id);
      if (!target) return { ok: false, message: "这个分类已经不在了。" };
      if (isAiCategory(target) && (await readSettings(ctx)).aiRecommendEnabled) {
        return {
          ok: false,
          message:
            "「AI推荐」是 Muse 后台放推荐节目的文件夹，AI推荐开启时不能改名。想改的话先在设置里关掉「允许 AI 推荐」。",
        };
      }
      if (
        rows.some(
          (r) =>
            r.id !== args.id &&
            r.parentId === target.parentId &&
            r.name === args.name,
        )
      ) {
        return {
          ok: false,
          message: `这一层已经有分类叫「${args.name}」了，换个名字。`,
        };
      }
      await db
        .update(schema.categories)
        .set({ name: args.name })
        .where(eq(schema.categories.id, args.id));
      ctx.invalidateQueries();
      return { ok: true, message: `分类已改名为「${args.name}」。` };
    },
  }),

  deleteCategory: defineAction({
    description:
      "删除节目收藏里的一个节目分类（文件夹）；里面的节目、子分类和频道文件夹不会被删，会回到上一层（最外层的节目回到未分类，频道文件夹回到频道收藏顶层）。",
    request: z.object({
      id: z.number().int().min(1),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [target] = await db
        .select()
        .from(schema.categories)
        .where(eq(schema.categories.id, args.id));
      if (!target) return { ok: false, message: "这个分类已经不在了。" };
      if (isAiCategory(target) && (await readSettings(ctx)).aiRecommendEnabled) {
        return {
          ok: false,
          message:
            "「AI推荐」是 Muse 后台放推荐节目的文件夹，AI推荐开启时不能删除。想删的话先在设置里关掉「允许 AI 推荐」；里面的节目可以逐档取消收藏。",
        };
      }
      await db
        .update(schema.favoritePrograms)
        .set({ categoryId: target.parentId })
        .where(eq(schema.favoritePrograms.categoryId, args.id));
      await db
        .update(schema.categories)
        .set({ parentId: target.parentId })
        .where(eq(schema.categories.parentId, args.id));
      // v6.2：放在这个分类下面的频道文件夹跟着回到上一层
      // （上一层是最外层时回到频道收藏顶层），不删频道。
      await db
        .update(schema.favoriteChannels)
        .set({ parentCategoryId: target.parentId })
        .where(eq(schema.favoriteChannels.parentCategoryId, args.id));
      await db
        .delete(schema.categories)
        .where(eq(schema.categories.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: `已删除分类「${target.name}」，里面的节目、子分类和频道文件夹回到上一层。`,
      };
    },
  }),

  moveCategory: defineAction({
    description:
      "把节目收藏里的一个节目分类（文件夹）整体移到别处，像移动文件夹一样：所有分类（包括「临时分类」和它下面的频道同名子分类、用户自建分类）都能移，parentId 传 0 移到节目收藏最外层，传某个分类的 id 就移进那个分类下面；里面的节目和子分类跟着一起走。不能移进它自己或它下面的子分类里（防循环嵌套），目标层已有同名分类时不移动并说明。例外：「AI推荐」文件夹在 AI推荐开启时不能移动、也不能把别的分类移进去（它是 Muse 后台放推荐节目的地方），关掉 AI推荐后可以。",
    request: z.object({
      id: z.number().int().min(1),
      parentId: z.number().int().min(0),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.categories);
      const target = rows.find((r) => r.id === args.id);
      if (!target) return { ok: false, message: "这个分类已经不在了。" };
      if (isAiCategory(target) && (await readSettings(ctx)).aiRecommendEnabled) {
        return {
          ok: false,
          message:
            "「AI推荐」是 Muse 后台放推荐节目的文件夹，AI推荐开启时不能移动。想移的话先在设置里关掉「允许 AI 推荐」。",
        };
      }
      if (args.parentId === target.parentId) {
        return {
          ok: false,
          message:
            args.parentId === 0
              ? `「${target.name}」已经在节目收藏最外层了。`
              : `「${target.name}」已经在这个分类下面了。`,
        };
      }
      let parentName = "";
      if (args.parentId > 0) {
        const parent = rows.find((r) => r.id === args.parentId);
        if (!parent) return { ok: false, message: "要移进的那个分类已经不在了。" };
        if (isAiCategory(parent) && (await readSettings(ctx)).aiRecommendEnabled) {
          return {
            ok: false,
            message:
              "「AI推荐」是 Muse 后台放推荐节目的文件夹，AI推荐开启时不能把别的分类移进去。想移的话先在设置里关掉「允许 AI 推荐」。",
          };
        }
        parentName = parent.name;
        // 不能移进自己或自己的子分类下面（会成环、找不回来）。
        let cursor: number | undefined = args.parentId;
        const seen = new Set<number>();
        while (cursor && !seen.has(cursor)) {
          if (cursor === args.id) {
            return {
              ok: false,
              message: `不能把「${target.name}」移进它自己或它下面的子分类里。`,
            };
          }
          seen.add(cursor);
          cursor = rows.find((r) => r.id === cursor)?.parentId;
        }
      }
      if (
        rows.some(
          (r) =>
            r.id !== args.id &&
            r.parentId === args.parentId &&
            r.name === target.name,
        )
      ) {
        return {
          ok: false,
          message:
            args.parentId === 0
              ? `节目收藏最外层已经有分类叫「${target.name}」了，先给其中一个改名再移。`
              : `「${parentName}」里面已经有分类叫「${target.name}」了，先给其中一个改名再移。`,
        };
      }
      await db
        .update(schema.categories)
        .set({ parentId: args.parentId })
        .where(eq(schema.categories.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        message:
          args.parentId === 0
            ? `已把分类「${target.name}」连同里面的节目移到节目收藏最外层。`
            : `已把分类「${target.name}」连同里面的节目移到「${parentName}」下面。`,
      };
    },
  }),

  moveProgramsToCategory: defineAction({
    description:
      "把选中的收藏节目批量移到一个节目分类（categoryId 传分类 id；传 0 移回未分类）。",
    request: z.object({
      videoIds: z.array(z.string().regex(/^[\w-]{11}$/)).min(1).max(200),
      categoryId: z.number().int().min(0),
    }),
    response: z.object({
      ok: z.boolean(),
      moved: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let categoryName = "未分类";
      if (args.categoryId > 0) {
        const [category] = await db
          .select()
          .from(schema.categories)
          .where(eq(schema.categories.id, args.categoryId));
        if (!category) {
          return { ok: false, moved: 0, message: "这个分类已经不在了。" };
        }
        categoryName = category.name;
      }
      let moved = 0;
      for (const videoId of args.videoIds) {
        const [fav] = await db
          .select()
          .from(schema.favoritePrograms)
          .where(eq(schema.favoritePrograms.videoId, videoId));
        if (!fav) continue;
        await db
          .update(schema.favoritePrograms)
          .set({ categoryId: args.categoryId })
          .where(eq(schema.favoritePrograms.videoId, videoId));
        moved += 1;
      }
      ctx.invalidateQueries();
      return {
        ok: moved > 0,
        moved,
        message:
          moved > 0
            ? `已把 ${moved} 档节目移到「${categoryName}」。`
            : "选中的节目不在节目收藏里，没有移动。",
      };
    },
  }),

  addProgramsToFavorites: defineAction({
    description:
      "把选中的节目批量加入节目收藏（在频道节目列表里勾选后用）：两种放法——categoryId 传已有分类的 id 放进那个分类（0 为未分类），或传 createCategoryName 以这个名字在最外层新建一个分类文件夹（比如用频道名称；同名已存在就用已有的）把节目放进去。已经收藏的不会重复加，指定了分类时会移进该分类。",
    request: z.object({
      programs: z
        .array(
          z.object({
            videoId: z.string().regex(/^[\w-]{11}$/),
            title: z.string().trim().max(300).optional(),
            author: z.string().trim().max(200).optional(),
            authorId: z.string().trim().max(40).optional(),
            durationSec: z.number().int().min(0).max(86400).optional(),
            published: z.number().int().min(0).optional(),
          }),
        )
        .min(1)
        .max(100),
      categoryId: z.number().int().min(0),
      createCategoryName: z.string().trim().min(1).max(60).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      added: z.number(),
      alreadyFavorite: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let categoryName = "未分类";
      let categoryId = args.categoryId;
      let createdCategory = false;
      if (args.createCategoryName) {
        const category = await ensureCategoryByName(
          ctx,
          args.createCategoryName,
          0,
        );
        categoryId = category.id;
        categoryName = category.name;
        createdCategory = category.created;
      } else if (categoryId > 0) {
        const [category] = await db
          .select()
          .from(schema.categories)
          .where(eq(schema.categories.id, categoryId));
        if (!category) {
          return {
            ok: false,
            added: 0,
            alreadyFavorite: 0,
            message: "这个分类已经不在了，先刷新再试。",
          };
        }
        categoryName = category.name;
      }
      let added = 0;
      let alreadyFavorite = 0;
      let failed = 0;
      for (const prog of args.programs) {
        const result = await ensureFavoriteProgram(
          ctx,
          prog.videoId,
          prog,
          categoryId,
        );
        if (!result.ok) failed += 1;
        else if (result.alreadyFavorite) alreadyFavorite += 1;
        else added += 1;
      }
      ctx.invalidateQueries();
      const parts: string[] = [];
      if (createdCategory) parts.push(`新建了分类「${categoryName}」`);
      if (added > 0) parts.push(`新加入 ${added} 档`);
      if (alreadyFavorite > 0) {
        parts.push(
          categoryId > 0
            ? `${alreadyFavorite} 档原来就收藏了，已移到「${categoryName}」`
            : `${alreadyFavorite} 档原来就收藏了`,
        );
      }
      if (failed > 0) parts.push(`${failed} 档没取到节目信息，没加上`);
      return {
        ok: failed === 0,
        added,
        alreadyFavorite,
        message:
          parts.length > 0
            ? `${parts.join("；")}。${categoryId > 0 && added > 0 ? `新加入的在分类「${categoryName}」里。` : ""}`
            : "没有节目被加入。",
      };
    },
  }),

  fileChannelPlayedProgram: defineAction({
    description:
      "用户在频道收藏的某个频道节目列表里播放了一档节目时自动调用（列表内小播放按钮、点节目名进播放界面播放都算）：在节目收藏「临时分类」下面确保有与该频道同名的子分类（临时分类不存在先建，子分类没有就新建、已有就用已有的；旧规则在最外层建的同名分类会迁移到临时分类下面，不留两个同名分类），把这档节目放进该子分类；已在该子分类里不重复加，原来收藏在别的分类（含未分类）就移到这个同名子分类，不留两份。两边是同一档节目、同一份 program 记录和已下载音频段/封面缓存，不复制、不重复占缓存。仅浏览频道列表、勾选或预下载不调用这个动作。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
      channelId: z.string().regex(/^UC[\w-]{22}$/),
      title: z.string().trim().max(300).optional(),
      durationSec: z.number().int().min(0).max(86400).optional(),
      published: z.number().int().min(0).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      categoryId: z.number(),
      categoryName: z.string(),
      createdCategory: z.boolean(),
      alreadyFavorite: z.boolean(),
      // 节目原来就已经在这个频道同名分类里（这次没有变化，界面不用提示）。
      alreadyInCategory: z.boolean(),
      moved: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [favChannel] = await db
        .select()
        .from(schema.favoriteChannels)
        .where(eq(schema.favoriteChannels.channelId, args.channelId));
      if (!favChannel) {
        return {
          ok: false,
          categoryId: 0,
          categoryName: "",
          createdCategory: false,
          alreadyFavorite: false,
          alreadyInCategory: false,
          moved: false,
          message: "这个频道不在频道收藏里，没有自动归类。",
        };
      }
      // 分类名以听油管里显示的频道名为准（v6.2 改过显示名就用
      // 显示名，节目作者仍记油管真名）：放在「临时分类」下面与
      // 频道同名的子分类里；旧规则建在最外层的同名分类会迁移过去。
      const category = await ensureChannelFilingCategory(
        ctx,
        channelDisplayName(favChannel),
      );
      const categoryPath = `${TEMP_CATEGORY_NAME} / ${category.name}`;
      const [existing] = await db
        .select()
        .from(schema.favoritePrograms)
        .where(eq(schema.favoritePrograms.videoId, args.videoId));
      const alreadyInCategory =
        Boolean(existing) &&
        existing?.categoryId === category.id &&
        !category.migratedLegacy;
      const moved = Boolean(existing) && existing?.categoryId !== category.id;
      const result = await ensureFavoriteProgram(
        ctx,
        args.videoId,
        {
          title: args.title,
          author: favChannel.name,
          authorId: args.channelId,
          durationSec: args.durationSec,
          published: args.published,
        },
        category.id,
      );
      if (!result.ok) {
        return {
          ok: false,
          categoryId: category.id,
          categoryName: category.name,
          createdCategory: category.created,
          alreadyFavorite: false,
          alreadyInCategory: false,
          moved: false,
          message: result.message,
        };
      }
      ctx.invalidateQueries();
      const migratedNote = category.migratedLegacy
        ? `原来最外层的「${category.name}」分类已移到「${TEMP_CATEGORY_NAME}」下面，`
        : "";
      const message = alreadyInCategory
        ? `「${result.title}」已经在节目收藏的「${categoryPath}」分类里。`
        : category.migratedLegacy && !moved
          ? `${migratedNote}「${result.title}」就在「${categoryPath}」分类里，和频道列表里是同一档节目、共用同一份已下载缓存，不重复占空间。`
        : moved
          ? `${migratedNote}${category.created && !category.migratedLegacy ? `已在「${TEMP_CATEGORY_NAME}」下面新建「${category.name}」子分类，` : ""}「${result.title}」原来在节目收藏别处，已移到「${categoryPath}」分类；和频道列表里是同一档节目、共用同一份已下载缓存，不重复占空间。`
          : category.created
            ? `${migratedNote}已在「${TEMP_CATEGORY_NAME}」下面新建「${category.name}」子分类，并把刚播放的「${result.title}」放进去；和频道列表里是同一档节目、共用同一份已下载缓存，不重复占空间。`
            : `${migratedNote}已把刚播放的「${result.title}」放进节目收藏的「${categoryPath}」分类；和频道列表里是同一档节目、共用同一份已下载缓存，不重复占空间。`;
      return {
        ok: true,
        categoryId: category.id,
        categoryName: category.name,
        createdCategory: category.created,
        alreadyFavorite: result.alreadyFavorite,
        alreadyInCategory,
        moved,
        message,
      };
    },
  }),

  requestBackgroundDownload: defineAction({
    description:
      "把节目加入云端后台下载队列（kind=playback 点播放时自动加入、边播边把全部剩余分段下进缓存且优先推进，kind=predownload 预下载到云端缓存，kind=whole 先补齐分段拼整档）：服务端逐段把音频取进云端缓存，下齐后拼成整档完整文件并删除片段、整档保留在云端（之后点播放先播云端整档出声，后台把整档备到手机内存），关掉空间、手机离线也继续下载，重开空间用 getDownloadJobs 看百分比进度（整档已拼好为 100%）。单档或批量都走这里；已在队列里的不重复排；整档已拼好的也会排一个确认任务，重新解析比对源节目时长/分段结构，内容变了删旧整档从零重新下载拼接，没变保留；旧版已存手机本地标记忽略，云端没有整档就重新下载；某轮取不到段不标失败，排队换实例/格式持续重试。",
    request: z.object({
      targets: z
        .array(
          z.object({
            videoId: z.string().regex(/^[\w-]{11}$/),
            title: z.string().max(500).default(""),
          }),
        )
        .min(1)
        .max(50),
      kind: z.enum(["predownload", "whole", "playback"]).default("predownload"),
    }),
    response: z.object({
      ok: z.boolean(),
      jobs: z.array(downloadJobView),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const jobs: z.infer<typeof downloadJobView>[] = [];
      let queued = 0;
      let checking = 0;
      for (const target of args.targets) {
        const active = (await activeDownloadJobs(ctx)).find(
          (j) => j.videoId === target.videoId,
        );
        if (active) {
          // 正在播放的节目优先推进；整档下载不降级。已在队列就不重复排，
          // 点播放/暂停/切走都不会叠出多条任务。
          const nextKind =
            args.kind === "whole"
              ? "whole"
              : args.kind === "playback" && active.kind === "predownload"
                ? "playback"
                : active.kind;
          if (nextKind !== active.kind) {
            await updateDownloadJob(ctx, active.id, { kind: nextKind });
          }
          const [row] = await db
            .select()
            .from(schema.downloadJobs)
            .where(eq(schema.downloadJobs.id, active.id));
          if (row) jobs.push(downloadJobViewOf(row));
          continue;
        }
        const counts = await programCacheCounts(ctx, target.videoId);
        // 整档已拼好（100%）也排任务：推进时重新解析确认源节目
        // 有没有被修改，变了删旧整档从零重新下载拼接（v3.9）；
        // 分段下齐但整档没拼的，推进时拼整档删片段。已存手机
        // 本地（v5.2，云端整档已删）同样只排确认任务，不重下全部段。
        const complete =
          (counts.total > 0 && counts.done >= counts.total);
        const [inserted] = await db
          .insert(schema.downloadJobs)
          .values({
            videoId: target.videoId,
            title: target.title,
            kind: args.kind,
            status: "queued",
            totalSegments: counts.total,
            doneSegments: counts.done,
            message: counts.hasMerged
                ? "整档已拼好，正在确认源节目有没有变化…"
                : complete
                  ? "分段已下齐，正在拼成整档…"
                  : args.kind === "playback"
                    ? "正在边播边下载：全部剩余分段已加入云端后台队列，暂停或关掉空间也会继续下完，下齐拼成整档保留在云端。"
                    : "已加入云端后台下载队列，关掉空间也会继续下载，下齐拼成整档保留在云端。",
          })
          .returning();
        if (inserted) jobs.push(downloadJobViewOf(inserted));
        if (complete) checking += 1;
        else queued += 1;
      }
      // 清理很久以前的已结束任务，只留最近 50 条记录。
      const all = await db.select().from(schema.downloadJobs);
      const finished = all
        .filter((j) => j.status !== "queued" && j.status !== "running")
        .sort((a, b) => b.id - a.id)
        .slice(50);
      for (const old of finished) {
        await db
          .delete(schema.downloadJobs)
          .where(eq(schema.downloadJobs.id, old.id));
      }
      // 派后台 agent 任务循环推进队列：关掉空间也继续。派不出去也
      // 没关系，每 2 分钟的空间自带定时推进和界面推进会兜底。
      if (queued + checking > 0) {
        const bucket = Math.floor(Date.now() / (10 * 60 * 1000));
        await ctx.agent
          .spawnTask(
            [
              "听油管空间（slug: you-guan-yin-pin-ce-shi）有云端后台下载任务在排队（用户点了预下载/完整音频下载，可能已经关掉空间）。",
              "请反复调用这个空间的 advanceDownloadQueue 动作推进下载队列：每次调用后看返回的 active、remainingJobs 和 retryAfterSec。active 为 true 且 retryAfterSec 为 0 就继续调用下一次；retryAfterSec 大于 0 表示任务在退避等待下一轮持续重试，这时停下即可，空间自带定时任务每 2 分钟会接着推进。active 为 false 也停下（最多调用 80 次）。",
              "不要做其它任何事，不要给用户发消息，不要改动收藏、分类或设置。advanceDownloadQueue 返回失败或队列为空时就停下。",
            ].join("\n"),
            {
              expectsAction: "advanceDownloadQueue",
              dedupeKey: `bg-download-${bucket}`,
            },
          )
          .catch(() => null);
      }
      ctx.invalidateQueries();
      const parts: string[] = [];
      if (queued > 0) parts.push(`${queued} 档已加入云端后台下载，关掉这个空间也会继续下载，下齐拼成整档保留在云端`);
      if (checking > 0) parts.push(`${checking} 档已拼好整档，正在确认源节目有没有变化`);
      return {
        ok: true,
        jobs,
        message: parts.length > 0 ? `${parts.join("；")}。` : "已在后台下载队列里。",
      };
    },
  }),

  advanceDownloadQueue: defineAction({
    description:
      "推进云端后台下载队列一轮：取最前面一个任务（正在播放边播边下的优先，其次整档、预下载），在服务端逐段把音频下载进缓存（每段自动重试、重新解析、换实例/格式轮换），进度写回队列；分段下齐后拼成整档完整文件并删除片段，整档保留在云端。整档已拼好的任务先重新解析确认源节目有没有被修改（比对时长/分段结构），变了删旧整档从零重新下载拼接，没变保留；旧版手机本地标记忽略，云端缺失就重新下载。某轮取不到段不标失败，任务排队约 90 秒后下一轮持续重试，retryAfterSec 大于 0 表示在退避等待。后台 agent 任务、每 2 分钟的空间自带定时任务和界面都会调用它；返回 active=false 表示队列已空。不要直接用它下载指定节目，先用 requestBackgroundDownload 入队。",
    request: z.object({}),
    response: z.object({
      active: z.boolean(),
      remainingJobs: z.number(),
      job: downloadJobView.nullable(),
      message: z.string(),
      retryAfterSec: z.number(),
    }),
    async handler(ctx) {
      return advanceDownloadQueueOnce(ctx);
    },
  }),

  getDownloadJobs: defineAction({
    description:
      "取云端后台下载队列的最近任务（排队/正在下载/已完成/失败/已停止，带已下载段数和百分比），界面显示每行预下载百分比和进度面板、重开空间看后台下载进度都用它。",
    request: z.object({}),
    response: z.object({
      jobs: z.array(downloadJobView),
      activeCount: z.number(),
    }),
    async handler(ctx) {
      const rows = await ctx.db<typeof schema>().select().from(schema.downloadJobs);
      const sorted = [...rows].sort((a, b) => b.id - a.id).slice(0, 30);
      return {
        jobs: sorted.map(downloadJobViewOf),
        activeCount: rows.filter(
          (j) => j.status === "queued" || j.status === "running",
        ).length,
      };
    },
  }),

  cancelBackgroundDownload: defineAction({
    description:
      "停止云端后台下载：给了 videoIds 就停这几档的排队/正在下载任务，不给就停全部。已下载好的段保留，再点预下载会接着下。",
    request: z.object({
      videoIds: z.array(z.string().regex(/^[\w-]{11}$/)).max(50).default([]),
    }),
    response: z.object({
      ok: z.boolean(),
      cancelled: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const active = await activeDownloadJobs(ctx);
      const targets =
        args.videoIds.length > 0
          ? active.filter((j) => args.videoIds.includes(j.videoId))
          : active;
      for (const job of targets) {
        await updateDownloadJob(ctx, job.id, {
          status: "cancelled",
          message: "已停止后台下载，已下载好的段保留，再点预下载会接着下。",
        });
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        cancelled: targets.length,
        message:
          targets.length > 0
            ? "已停止后台下载，已下载好的段保留，再点预下载会接着下。"
            : "没有正在后台下载的节目。",
      };
    },
  }),

  prepareProgram: defineAction({
    description:
      "预下载一档节目前的准备：解析节目（没解析过或旧分段方案时）并返回总段数和已下载到缓存的段号；整档已拼好的节目返回全部段号（100%）。客户端随后逐段调用 getSegment 把缺的段下载进云端缓存，下齐拼成整档保留在云端，之后点播放先播云端整档、后台备到手机内存。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
    }),
    response: z.object({
      ok: z.boolean(),
      totalSegments: z.number(),
      readySegments: z.array(z.number()),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, args.videoId));
      if (!program || program.scheme !== SCHEME) {
        const resolved = await resolveProgram(args.videoId).catch(() => null);
        if (!resolved) {
          return {
            ok: false,
            totalSegments: 0,
            readySegments: [],
            message:
              "这档节目这次没解析到（解析实例没返回），预下载不了，过一会儿再试。",
          };
        }
        await saveProgram(ctx, args.videoId, resolved);
        ensureCoverInBackground(ctx, args.videoId, resolved.coverSourceUrl);
        await enforceCacheLimits(ctx, args.videoId);
        [program] = await db
          .select()
          .from(schema.programs)
          .where(eq(schema.programs.videoId, args.videoId));
      }
      if (!program) {
        return {
          ok: false,
          totalSegments: 0,
          readySegments: [],
          message: "这档节目存档后读不回来，过一会儿再试。",
        };
      }
      await touchProgram(ctx, args.videoId);
      const groups = JSON.parse(program.segmentsJson) as AudioGroup[];
      const counts = await programCacheCounts(ctx, args.videoId);
      ctx.invalidateQueries();
      return {
        ok: true,
        totalSegments: groups.length,
        readySegments: [...counts.ready].sort((a, b) => a - b),
        message: counts.hasMerged
          ? "整档已拼好，片段已删除，下次播放直接播整档。"
          : "",
      };
    },
  }),

  clearProgramCache: defineAction({
    description:
      "清掉选中节目的云端已下载缓存（整档、残余音频段、封面、帧拼图和分段表），释放云端空间；节目收藏本身保留。再听或再预下载时重新下载到云端缓存。",
    request: z.object({
      videoIds: z.array(z.string().regex(/^[\w-]{11}$/)).min(1).max(200),
    }),
    response: z.object({
      ok: z.boolean(),
      clearedPrograms: z.number(),
      freedBytes: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const wanted = new Set(args.videoIds);
      let freedBytes = 0;
      const all = await ctx.blobs.list().catch(() => []);
      for (const blob of all) {
        const owner = cacheBlobProgramId(blob.key);
        if (!owner || !wanted.has(owner)) continue;
        freedBytes += blob.sizeBytes || blob.size || 0;
        await ctx.blobs.delete(blob.key).catch(() => undefined);
      }
      let clearedPrograms = 0;
      for (const videoId of wanted) {
        const prepared = await db
          .select()
          .from(schema.preparedSegments)
          .where(eq(schema.preparedSegments.videoId, videoId));
        for (const seg of prepared) {
          await ctx.blobs.delete(seg.blobKey).catch(() => undefined);
        }
        await db
          .delete(schema.preparedSegments)
          .where(eq(schema.preparedSegments.videoId, videoId));
        const [program] = await db
          .select()
          .from(schema.programs)
          .where(eq(schema.programs.videoId, videoId));
        if (program) {
          await db
            .delete(schema.programs)
            .where(eq(schema.programs.videoId, videoId));
          clearedPrograms += 1;
        } else if (prepared.length > 0) {
          clearedPrograms += 1;
        }
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        clearedPrograms,
        freedBytes,
        message:
          freedBytes > 0
            ? `已清掉 ${args.videoIds.length} 档节目的已下载内容，释放约 ${Math.max(1, Math.round(freedBytes / 1024 / 1024))} MB。收藏还在，再听时重新下载。`
            : "选中的节目本来就没有已下载内容，不用清。",
      };
    },
  }),

  getCachedProgram: defineAction({
    description:
      "取一档节目已存档的分段表和播放地址（不重新解析、不等解析实例）：云端整档已拼好的返回整档地址、段号全 ready（片段已删除），点播放先播云端整档、后台备到手机内存；还没拼整档的返回已缓存分段地址立即边播边下。解析刷新（确认源节目有没有变化）和后续段下载放后台并行；没存档返回 ok=false，客户端再走 resolveVideo 解析。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
    }),
    response: resolveResponse,
    async handler(ctx, args): Promise<z.infer<typeof resolveResponse>> {
      const view = await programView(
        ctx,
        args.videoId,
        "已用缓存起播：整档已拼好的直接播完整文件，还没拼好的后台继续下载剩余段。",
        true,
      );
      if (view) {
        void touchProgram(ctx, args.videoId).catch(() => undefined);
        return view;
      }
      return {
        ok: false,
        message: "这档节目还没存档，需要先解析。",
        videoId: args.videoId,
        title: "",
        author: "",
        authorId: "",
        published: 0,
        isFavoriteProgram: false,
        isFavoriteChannel: false,
        durationSec: 0,
        bitrateKbps: 0,
        instance: "",
        coverUrl: "",
        hasStoryboard: false,
        segments: [],
        readySegmentUrls: [],
        mergedUrl: "",
        contentChanged: false,
        recents: await listRecents(ctx),
      };
    },
  }),

  resolveVideo: defineAction({
    description:
      "解析一个 YouTube 节目链接（watch/youtu.be/shorts/裸视频 ID 都认）：服务端经公开 Invidious 实例取标题、封面、时长、storyboard 规格和最低码率 AAC 音频的分段表（第一段 30 秒、第二段 3 分钟、之后每段 5 分钟），保存到最近链接；云端整档已拼好的返回整档地址。重新解析时比对时长/分段结构，发现源节目内容已变化就删除旧整档与片段、返回 contentChanged=true，这档从零重新下载拼接；解析不到时如实报错并尽量用存档。",
    request: z.object({
      url: z.string().trim().min(1).max(500),
      // 客户端持续重试的轮次，服务端据此轮换实例顺序与音频格式。
      attempt: z.number().int().min(0).max(1000).default(0),
    }),
    response: resolveResponse,
    async handler(ctx, args): Promise<z.infer<typeof resolveResponse>> {
      const videoId = parseVideoId(args.url);
      if (!videoId) {
        return {
          ok: false,
          message:
            "没认出这是油管节目链接。可以粘贴 watch、youtu.be、shorts 链接，或者只输入 11 位视频 ID。",
          videoId: "",
          title: "",
          author: "",
          authorId: "",
          published: 0,
          isFavoriteProgram: false,
          isFavoriteChannel: false,
          durationSec: 0,
          bitrateKbps: 0,
          instance: "",
          coverUrl: "",
          hasStoryboard: false,
          segments: [],
          readySegmentUrls: [],
          mergedUrl: "",
          contentChanged: false,
          recents: await listRecents(ctx),
        };
      }
      const resolved = await resolveProgram(videoId, args.attempt);
      if (!resolved) {
        // 实例这次没通，但以前解析过这档节目：用存档的分段表，
        // 已备好的段照样能听；没备好的段取的时候会再试解析。
        const cached = await programView(
          ctx,
          videoId,
          "这次没连上解析实例，先用上次存的分段表；已准备好的段可以照常听。",
        );
        if (cached) {
          await touchProgram(ctx, videoId);
          return cached;
        }
        return {
          ok: false,
          message:
            "这次没取到这档节目的声音：服务端用的公开解析实例没返回可用音频（油管会拦云端直连）。过一会儿再点「确定」试试。",
          videoId,
          title: "",
          author: "",
          authorId: "",
          published: 0,
          isFavoriteProgram: false,
          isFavoriteChannel: false,
          durationSec: 0,
          bitrateKbps: 0,
          instance: "",
          coverUrl: "",
          hasStoryboard: false,
          segments: [],
          readySegmentUrls: [],
          mergedUrl: "",
          contentChanged: false,
          recents: await listRecents(ctx),
        };
      }
      const saved = await saveProgram(ctx, videoId, resolved);
      ensureCoverInBackground(ctx, videoId, resolved.coverSourceUrl);
      await enforceCacheLimits(ctx, videoId);
      const db = ctx.db<typeof schema>();
      const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
      const [recent] = await db
        .select()
        .from(schema.recentLinks)
        .where(eq(schema.recentLinks.url, canonicalUrl));
      if (recent) {
        await db
          .update(schema.recentLinks)
          .set({ title: resolved.title, usedAt: new Date() })
          .where(eq(schema.recentLinks.url, canonicalUrl));
      } else {
        await db.insert(schema.recentLinks).values({
          url: canonicalUrl,
          videoId,
          title: resolved.title,
          usedAt: new Date(),
        });
      }
      ctx.invalidateQueries();
      const view = await programView(
        ctx,
        videoId,
        saved.contentChanged
          ? "发现源节目内容已变化，旧整档已删除，正在按新内容重新下载拼接。"
          : `已解析：低码率 AAC 约 ${Math.round(resolved.bitrate / 1000)} kbps，共 ${resolved.groups.length} 段（第一段 30 秒、第二段 3 分钟、之后每段 5 分钟）；整档已拼好的直接播完整文件，还没拼好的逐段准备、逐段播放并在后台拼整档。`,
        false,
        saved.contentChanged,
      );
      if (!view) throw new Error("节目存档后读不回来");
      return view;
    },
  }),

  getSegment: defineAction({
    description:
      "取一档节目的一段音频（第一段 30 秒、第二段 3 分钟、之后每段 5 分钟）：服务端云端 range 下载并重打包为 ADTS 存入本空间，返回本空间自有播放地址；整档已拼好、片段已删除时，整档播放出错兜底也会走这里重新取段接着听。取段失败会自动退避重试、重新解析音频流地址、切换可用 Invidious 实例/音频格式，重新解析时发现源节目内容已变化会删除旧整档与片段。attempt 是客户端持续重试的轮次，服务端据此轮换实例/格式；retryable=true 表示解析实例或音频源暂时没返回、值得持续重试，false 表示没有这一段等确定性失败。手机不直连 YouTube/googlevideo。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
      segment: z.number().int().min(0).max(2000),
      attempt: z.number().int().min(0).max(1000).default(0),
    }),
    response: z.object({
      ok: z.boolean(),
      url: z.string(),
      startSec: z.number(),
      durationSec: z.number(),
      sizeBytes: z.number(),
      message: z.string(),
      retryable: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const fail = (message: string, retryable = false) => ({
        ok: false,
        url: "",
        startSec: 0,
        durationSec: 0,
        sizeBytes: 0,
        message,
        retryable,
      });
      const [prepared] = await db
        .select()
        .from(schema.preparedSegments)
        .where(
          and(
            eq(schema.preparedSegments.videoId, args.videoId),
            eq(schema.preparedSegments.segmentIndex, args.segment),
          ),
        );
      const [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, args.videoId));
      if (!program) return fail("这档节目还没解析，先点「确定」。");
      if (program.scheme !== SCHEME) {
        return fail("这档节目是旧分段方案存的，请返回输入界面重新点「确定」解析。");
      }
      const groups = JSON.parse(program.segmentsJson) as AudioGroup[];
      const group = groups[args.segment];
      if (!group) return fail(`没有第 ${args.segment + 1} 段。`);
      if (prepared && prepared.blobKey.startsWith("audio/v2/")) {
        const head = await ctx.blobs.head(prepared.blobKey).catch(() => null);
        if (head) {
          await touchProgram(ctx, args.videoId);
          return {
            ok: true,
            url: await ctx.blobs.getUrl(prepared.blobKey),
            startSec: group.startSec,
            durationSec: group.durationSec,
            sizeBytes: prepared.sizeBytes,
            message: "",
            retryable: false,
          };
        }
      }
      // 云端 range 下载这一段，走自动恢复链：退避重试、重新解析换新
      // 地址、切换可用实例/音频格式，全部失败才报错（客户端还会再
      // 自动重试，预取失败不打断当前段）。
      const got = await fetchAndStoreSegment(
        ctx,
        args.videoId,
        args.segment,
        {
          streamUrl: program.streamUrl,
          aot: program.aot,
          sfi: program.sfi,
          channels: program.channels,
          groups,
        },
        args.attempt,
      );
      if (got) {
        await touchProgram(ctx, args.videoId);
        await enforceCacheLimits(ctx, args.videoId);
        ctx.invalidateQueries();
        return {
          ok: true,
          url: await ctx.blobs.getUrl(got.key),
          startSec: group.startSec,
          durationSec: group.durationSec,
          sizeBytes: got.adts.length,
          message: "",
          retryable: false,
        };
      }
      return fail(
        `第 ${args.segment + 1} 段这次没取到：解析实例或音频源暂时没返回，正在后台持续重试并轮换实例/格式。已下载好的段不受影响。`,
        true,
      );
    },
  }),

  prepareMergedAudio: defineAction({
    description:
      "为整档无缝播放准备单文件：这档节目全部分段都已下载进缓存时，把它们拼成一个连续 AAC 文件并返回播放地址，客户端切过去单文件连续播放，段与段之间没有切换停顿、没有每段解码开头的静默，息屏播放照常。拼好并校验成功后删除片段，整档保留在云端，之后点播放先播云端整档、后台备到手机内存。分段还没下齐时返回 ok=false 和已下载段数，不为了拼文件去等音频源；已拼好的直接返回地址并清理还没删的片段。cachedOnly=true 时只用已缓存分段字节拼，拼不成返回 ok=false、片段保留，不向音频源重取全部段（后台队列和整档下载快速路径用）。播放界面在分段下齐后自动调用。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
      cachedOnly: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      url: z.string(),
      sizeBytes: z.number(),
      totalSegments: z.number(),
      readySegments: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const res = await buildMergedAudio(
        ctx,
        args.videoId,
        true,
        args.cachedOnly,
      );
      return {
        ok: res.ok,
        url: res.url,
        sizeBytes: res.sizeBytes,
        totalSegments: res.totalSegments,
        readySegments: res.readySegments,
        message: res.message,
      };
    },
  }),

  prepareM4aDownload: defineAction({
    description:
      "为「下载到本地/下载到手机/统一下载」准备一档节目的真 .m4a 文件（v7.0）：云端整档是裸 ADTS AAC，直接改名 .m4a 存到手机会被 foobar2000 等严格播放器拒绝（Unsupported format or corrupted file），所以交给手机前必须无损封装成标准 M4A 容器。服务端拼整档时已顺手封装缓存的（cached=true），返回封装好的 .m4a 地址和大小，客户端直接取；以前已拼好的旧整档服务端读不回字节、还没封装缓存的（cached=false），返回整档地址和封装参数（aot/sfi/channels/bitrate/durationSec），客户端取到整档后用同一份封装代码在手机上封装再保存，产出的同样是真 .m4a。整档还没拼好返回 ok=false，先预下载到 100% 再下载。下载不删除服务端整档。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
    }),
    response: z.object({
      ok: z.boolean(),
      // 服务端已有封装好的真 .m4a 缓存，url/sizeBytes 是它的。
      cached: z.boolean(),
      url: z.string(),
      sizeBytes: z.number(),
      // 裸 ADTS 整档地址和大小（cached=false 时客户端取它封装）。
      mergedUrl: z.string(),
      mergedSizeBytes: z.number(),
      // 封装参数（节目存档值；没存档时 aot=0、sfi=-1、其余 0，
      // 客户端用 ADTS 头兜底）。
      aot: z.number(),
      sfi: z.number(),
      channels: z.number(),
      bitrate: z.number(),
      durationSec: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, args.videoId));
      const params = aacParamsOf(program);
      const base = {
        url: "",
        sizeBytes: 0,
        mergedUrl: "",
        mergedSizeBytes: 0,
        aot: params.aot,
        sfi: params.sfi,
        channels: params.channels,
        bitrate: params.bitrate,
        durationSec: params.durationSec,
      };
      const mergedHead = await ctx.blobs
        .head(mergedBlobKey(args.videoId))
        .catch(() => null);
      const mergedSize = mergedHead
        ? mergedHead.sizeBytes || mergedHead.size || 0
        : 0;
      if (!mergedHead || mergedSize <= 0) {
        return {
          ...base,
          ok: false,
          cached: false,
          message:
            "这档节目的云端整档还没拼好，先点「预下载」等它到 100%，再点「下载到本地」。",
        };
      }
      if (program) await touchProgram(ctx, args.videoId);
      const m4aHead = await ctx.blobs
        .head(m4aBlobKey(args.videoId))
        .catch(() => null);
      const m4aSize = m4aHead ? m4aHead.sizeBytes || m4aHead.size || 0 : 0;
      // 封装缓存比整档还旧，说明整档后来重拼过、这份 m4a 和新
      // 整档对不上：删掉不用，客户端取整档重新封装。
      const m4aStale =
        m4aHead !== null &&
        m4aSize > 0 &&
        m4aHead.updatedAtMs > 0 &&
        mergedHead.updatedAtMs > 0 &&
        m4aHead.updatedAtMs < mergedHead.updatedAtMs - 1000;
      if (m4aStale) {
        await ctx.blobs.delete(m4aBlobKey(args.videoId)).catch(() => undefined);
      }
      if (m4aHead && m4aSize > 0 && !m4aStale) {
        return {
          ...base,
          ok: true,
          cached: true,
          url: await ctx.blobs.getUrl(m4aBlobKey(args.videoId)),
          sizeBytes: m4aSize,
          mergedUrl: await ctx.blobs.getUrl(mergedBlobKey(args.videoId)),
          mergedSizeBytes: mergedSize,
          message: "已封装好的标准 .m4a 文件在云端备好了，正在取到手机…",
        };
      }
      return {
        ...base,
        ok: true,
        cached: false,
        mergedUrl: await ctx.blobs.getUrl(mergedBlobKey(args.videoId)),
        mergedSizeBytes: mergedSize,
        message:
          "整档已拼好，取到手机后封装成标准 .m4a 再保存（foobar2000、VLC 等都能直接播）…",
      };
    },
  }),

  captureFrame: defineAction({
    description:
      "截取一档节目在某个播放位置附近的画面：服务端按 Invidious 返回的 storyboard 规格取帧拼图转存本空间，返回拼图地址和该帧在拼图中的裁剪位置；这是当前时刻附近的 storyboard 帧（分辨率较低、可能差几秒），不是逐帧精确截图。拿不到 storyboard 时如实报错。",
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
      positionSec: z.number().min(0).max(86400),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      sheetUrl: z.string(),
      cropX: z.number(),
      cropY: z.number(),
      frameWidth: z.number(),
      frameHeight: z.number(),
      frameTimeSec: z.number(),
      intervalSec: z.number(),
    }),
    async handler(ctx, args) {
      const fail = (message: string) => ({
        ok: false,
        message,
        sheetUrl: "",
        cropX: 0,
        cropY: 0,
        frameWidth: 0,
        frameHeight: 0,
        frameTimeSec: 0,
        intervalSec: 0,
      });
      const db = ctx.db<typeof schema>();
      const [program] = await db
        .select()
        .from(schema.programs)
        .where(eq(schema.programs.videoId, args.videoId));
      if (!program) return fail("这档节目还没解析，先点「确定」。");
      let specs: Storyboard[] = [];
      try {
        const parsed = JSON.parse(program.storyboardsJson) as Storyboard[];
        if (Array.isArray(parsed)) specs = parsed;
      } catch {
        specs = [];
      }
      // Largest frames available (e.g. 160x90 every 10s).
      const spec = [...specs].sort((a, b) => b.width - a.width)[0];
      if (!spec) {
        return fail(
          "这档节目没有可用的 storyboard 帧，截不了当前画面，保留原封面。",
        );
      }
      const frameIndex = Math.min(
        spec.count - 1,
        Math.max(0, Math.round((args.positionSec * 1000) / spec.interval)),
      );
      const framesPerSheet = spec.storyboardWidth * spec.storyboardHeight;
      const sheetIndex = Math.floor(frameIndex / framesPerSheet);
      const inSheet = frameIndex % framesPerSheet;
      const col = inSheet % spec.storyboardWidth;
      const row = Math.floor(inSheet / spec.storyboardWidth);
      const sheetSourceUrl = spec.templateUrl.replace(/\$M/g, String(sheetIndex));
      try {
        const u = new URL(sheetSourceUrl);
        if (u.protocol !== "https:" || isPrivateHost(u.hostname)) {
          return fail("storyboard 帧地址不合规，截不了，保留原封面。");
        }
      } catch {
        return fail("storyboard 帧地址认不出，截不了，保留原封面。");
      }
      const key = `storyboard/${args.videoId}/${spec.width}x${spec.height}-sheet-${sheetIndex}.jpg`;
      const existing = await ctx.blobs.head(key).catch(() => null);
      if (!existing) {
        try {
          const res = await fetch(sheetSourceUrl, {
            signal: AbortSignal.timeout(20_000),
            headers: { "user-agent": DESKTOP_UA, accept: "image/*" },
          });
          if (!res.ok) {
            return fail(
              `当前画面这次没取到（帧拼图返回 ${res.status}），保留原封面，稍后再试。`,
            );
          }
          const contentType = res.headers.get("content-type") ?? "";
          if (!contentType.startsWith("image/")) {
            return fail("取回的不是图片，截不了当前画面，保留原封面。");
          }
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.length === 0 || bytes.length > 5_000_000) {
            return fail("帧拼图大小不正常，截不了当前画面，保留原封面。");
          }
          await ctx.blobs.put(key, bytes, { contentType });
        } catch {
          return fail("当前画面这次没取到（网络出错），保留原封面，稍后再试。");
        }
      }
      await touchProgram(ctx, args.videoId);
      await enforceCacheLimits(ctx, args.videoId);
      return {
        ok: true,
        message: "",
        sheetUrl: await ctx.blobs.getUrl(key),
        cropX: col * spec.width,
        cropY: row * spec.height,
        frameWidth: spec.width,
        frameHeight: spec.height,
        frameTimeSec: (frameIndex * spec.interval) / 1000,
        intervalSec: spec.interval / 1000,
      };
    },
  }),
  getChatMessages: defineAction({
    description:
      "取聊天气泡小窗口里的对话记录（用户和 Muse 在空间里聊的话），界面打开小窗口和等回复时轮询用；pending 为 true 表示用户最后一句还没等到 Muse 回复。",
    request: z.object({}),
    response: z.object({
      messages: z.array(
        z.object({
          id: z.number(),
          role: z.enum(["user", "muse", "system"]),
          content: z.string(),
          // v6.6：一键拷贝的指令文字，非空时界面在这条回复下面
          // 显示「一键拷贝」按钮（备好清单的回复才有）。
          copyText: z.string(),
          createdAtMs: z.number(),
        }),
      ),
      pending: z.boolean(),
      // v6.4：最后一条是「发聊天息屏听」请求记录、超过 2 小时
      // 还没有任何结果回复 = 后台任务多半中断了，界面要如实
      // 提示再点一次，不能一直装作还在处理、也不能假报已发。
      staleChatAudio: z.boolean(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.chatMessages)
        .orderBy(desc(schema.chatMessages.id))
        .limit(100);
      rows.reverse();
      const last = rows[rows.length - 1];
      const lastIsChatAudioRequest = Boolean(
        last &&
          last.role === "system" &&
          (last.content.startsWith("已自动发出") ||
            last.content.startsWith("正在后台备文件")),
      );
      const lastAgeMs = last ? Date.now() - last.createdAt.getTime() : 0;
      // 没拼好的节目云端逐档串行下载拼接，几档长节目能等
      // 很久，等待窗口放宽到 2 小时；普通聊天还是 15 分钟。
      const pending = Boolean(
        last &&
          ((last.role === "user" && lastAgeMs < 15 * 60 * 1000) ||
            (lastIsChatAudioRequest && lastAgeMs < 2 * 60 * 60 * 1000)),
      );
      const chatAudioState = await readChatAudioTaskState(ctx);
      const chatAudioUnfinished = Boolean(
        chatAudioState &&
          chatAudioState.parts.some(
            (part) => !chatAudioState.done.includes(part),
          ),
      );
      const chatAudioAgeMs = chatAudioState
        ? Date.now() - chatAudioState.atMs
        : 0;
      const staleChatAudio = chatAudioState
        ? chatAudioUnfinished && chatAudioAgeMs >= 2 * 60 * 60 * 1000
        : Boolean(
            lastIsChatAudioRequest && lastAgeMs >= 2 * 60 * 60 * 1000,
          );
      const pendingFinal =
        pending ||
        (chatAudioUnfinished && chatAudioAgeMs < 2 * 60 * 60 * 1000);
      return {
        messages: rows.map((r) => ({
          id: r.id,
          role: r.role,
          content: r.content,
          // v6.7：旧行存的长说明拷贝文字读出时剪短（见
          // shortenStoredChatAudioCopyText），新行本来就是短的。
          copyText: r.copyText
            ? shortenStoredChatAudioCopyText(r.copyText)
            : deriveChatAudioCopyText(r.role, r.content),
          createdAtMs: r.createdAt.getTime(),
        })),
        pending: pendingFinal,
        staleChatAudio,
      };
    },
  }),

  sendChatMessage: defineAction({
    description:
      "用户在听油管空间的聊天气泡小窗口里给 Muse 发一句话：存进对话记录，并派一个后台任务让 Muse 处理（可以顺手操作这个空间，如增删收藏节目/频道、建分类、改设置），Muse 的回复经 appendChatReply 写回小窗口。context 是用户当前所在界面和正在听的节目，供 Muse 参考。",
    request: z.object({
      text: z.string().trim().min(1).max(2000),
      context: z.string().max(500).default(""),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.chatMessages)
        .values({ role: "user", content: args.text });
      const recent = await db
        .select()
        .from(schema.chatMessages)
        .orderBy(desc(schema.chatMessages.id))
        .limit(13);
      recent.reverse();
      const history = recent
        .slice(0, -1)
        .map((r) => `${r.role === "user" ? "用户" : "Muse"}：${r.content}`)
        .join("\n");
      const task = await ctx.agent.spawnTask(
        [
          "用户正在听油管空间（slug: you-guan-yin-pin-ce-shi）里，通过界面上的聊天气泡小窗口跟你说话。用户可能一边听节目一边打字（或用键盘麦克风语音输入），请直接处理他这句话。",
          args.context ? `用户当前的情况：${args.context}` : "",
          history ? `小窗口里最近的对话（供上下文参考）：\n${history}` : "",
          `用户这次说：「${args.text}」`,
          "你可以操作这个空间来完成他的要求：getLibrary 看收藏/分类/频道，getRecentPlayed 看最近播放，getAudioFiles 看哪些节目已有音频文件、占多大空间（按大小从大到小），clearAudioFiles 删除选中节目的服务端音频文件（服务端片段和整档都删、百分比回 0，不删收藏/分类/最近播放，也不删已下载到手机的那份，还在后台下载的会先停掉任务），deleteFavoritePrograms 彻底删除节目（节目收藏、最近播放、服务端整档/片段一起删，他说「删除这档节目」时用这个；只是取消收藏用 toggleFavoriteProgram，只删服务端音频保留收藏用 clearAudioFiles），addFavoriteProgram / addFavoriteChannel 添加收藏，toggleFavoriteProgram / toggleFavoriteChannel 取消或恢复收藏，createCategory / renameCategory / deleteCategory / moveCategory / moveProgramsToCategory / addProgramsToFavorites 管理分类，频道当分类文件夹：renameFavoriteChannel 只改频道在听油管里显示的名字（油管真名不变）、moveFavoriteChannel 把频道文件夹移到某个节目分类下面或移回频道收藏顶层、deleteFavoriteChannel 删除频道文件夹（取消收藏频道，节目收藏保留），getSettings / updateSettings 读改设置（含 AI 推荐开关和推荐条件），requestAiRecommendations 立即找一轮推荐，clearProgramCache 清某档节目的已下载缓存（连封面一起清）。需要查节目或频道时先在网上核实真实链接/ID，不要编造。",
          "如果他提的是改空间功能/界面的要求，按平时改空间的正常途径安排，并在回复里说明已经安排、做好了会更新；不要假装已经改好。",
          "如果他想在这里打开 Muse 的语音聊天：如实告诉他，空间里面还不能直接打开语音聊天，也没法在空间里判断他的账号有没有开通语音聊天；想语音聊要先回到聊天界面点语音图标；在这个小窗口里可以用键盘上的麦克风语音输入，同样能让你办事。",
          "处理完之后，必须调用 appendChatReply 把你的回复写回小窗口（用户只看得到写回小窗口的话，不要另外给他发聊天消息）。回复用中文，简短清楚，适合在手机小窗口里看；做了什么操作就写明结果（比如加了哪个频道、放进了哪个分类），没做成也如实说明原因。",
        ]
          .filter(Boolean)
          .join("\n"),
        { expectsAction: "appendChatReply" },
      );
      if (!task.ok) {
        await db.insert(schema.chatMessages).values({
          role: "system",
          content:
            "这句话这次没能送到 Muse，过一会儿再发一次试试。节目播放不受影响。",
        });
        ctx.invalidateQueries();
        return {
          ok: false,
          message: "这句话这次没能送到 Muse，过一会儿再发一次试试。",
        };
      }
      ctx.invalidateQueries();
      return { ok: true, message: "" };
    },
  }),

  appendChatReply: defineAction({
    description:
      "把 Muse 对聊天气泡小窗口里用户那句话的回复写回小窗口（后台聊天任务处理完后调用，用户在小窗口里就能看到）。回复用中文，简短清楚，做了什么操作写明结果。「发聊天息屏听」或「做分享链接」备好文件后回复时，必须把这次真正备好的节目逐档放进 preparedPrograms（节目名+备好文件的完整路径，没备成的不要放），做分享链接的还要带 purpose: \"share\"：服务端据此在这条回复下面生成「一键拷贝」按钮，用户点一下把指令文字拷走、回 Muse 聊天室粘贴发送，当前聊天的 Muse 就逐档发节目名+附件（发聊天）或把备好的音频传到 Muse 文件存储生成分享链接发回聊天并说明谁拿到链接谁能打开、会过期（做分享链接）；回复正文里也要写明点下面「一键拷贝」或指令已自动拷贝回聊天室粘贴。",
    request: z.object({
      text: z.string().trim().min(1).max(8000),
      // v6.4：发聊天息屏听的两个子任务（ready=已拼好立即发、
      // pending=没拼好补发）全部处理完写总结时带上，标记这
      // 一部分结束；进度回复和普通聊天回复不带。
      finalPart: z.enum(["ready", "pending"]).optional(),
      // v6.6 一键拷贝：这次回复里真正备好的节目（按顺序）。
      // 进度回复放刚备好的那档，总结回复放这一部分备好的
      // 全部；一档都没备成或普通聊天回复不带/传空数组。
      preparedPrograms: z
        .array(
          z.object({
            title: z.string().trim().min(1).max(500),
            path: z.string().trim().max(1000).default(""),
          }),
        )
        .max(100)
        .default([]),
      // v6.8：这次备文件是为了做分享链接（share）还是发聊天
      // 息屏听（chat，默认）。决定「一键拷贝」按钮拷的是哪
      // 种指令文字；漏传时服务端从回复正文认「分享链接」。
      purpose: z.enum(["chat", "share"]).default("chat"),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // 优先用后台明确传的备好清单；没传但正文里写了备好文件
      // 路径时，从路径认（和旧回复补按钮同一套），保证按钮
      // 不因漏传参数就消失。
      const copyText =
        (args.purpose === "share"
          ? buildShareLinkCopyText(args.preparedPrograms)
          : buildChatAudioCopyText(args.preparedPrograms)) ||
        deriveChatAudioCopyText("muse", args.text);
      await db
        .insert(schema.chatMessages)
        .values({ role: "muse", content: args.text, copyText });
      if (args.finalPart) {
        const state = await readChatAudioTaskState(ctx);
        if (state && !state.done.includes(args.finalPart)) {
          state.done.push(args.finalPart);
          await writeChatAudioTaskState(ctx, state);
        }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // 发到聊天息屏听（v5.7，取代 v5.5/v5.6 外部播放器路线；
  // v6.0 统一发聊天）：实测确认平台拿不到 https 公开直链——
  // getUrl(public+expires) 返回相对路径 ./blobs/…，客户端拼
  // 出的绝对地址是 hatch-spaces:// 自定义协议，只有 Muse
  // 自己认，VLC 粘贴播放失败（用户截图），真链接跳转也被
  // WebView 拦。所以不给外部播放器链接：点「发到聊天息屏
  // 听」经聊天气泡机制给 Muse 发一条请求（带节目名和视频
  // ID），Muse 把整档音频作为聊天附件发到用户当前
  // 正在用的聊天室（v6.4，用户定：不写死名为「听油管」
  // 的聊天室，也不写死主聊天），用户点附
  // 件用 Muse 原生播放器息屏听（此路已真机验证可息屏不
  // 断）。v6.0 起单档和批量（programs 清单，按列表顺序）
  // 都走这里一次发给 Muse，聊天里每档两条记录：先一条节
  // 目名，紧跟一条音频附件，不把多档拼成一个大文件。整档
  // 还没拼好时先入队云端下载合并，拼好后按序补发。
  requestChatAudio: defineAction({
    description:
      "用户点「发到聊天息屏听」或勾选多档点「统一发聊天息屏听」：经聊天气泡机制给 Muse 一次发一条请求（单档传 videoId/title，多档传 programs 清单、按列表顺序），请 Muse 把每档节目的整档音频备成 .m4a 文件（放到空间 chat-audio/ 目录）。注意平台限制（2026-12-24 实测）：空间后台任务没有往聊天室发文件附件的工具，空间也拿不到用户当前聊天 ID，所以附件不能由空间自动发到当前聊天窗口；点按钮时界面已自动把写清所选节目的指令文字拷贝到剪贴板（备好回复下面另有「一键拷贝」按钮作补救），用户回 Muse 聊天室粘贴发送，当前聊天的 Muse 再按每档两条（先节目名、紧跟音频附件）发出，用户点附件用 Muse 原生播放器息屏听。整档已拼好的立即备文件、不等下载；还没拼好的先加入云端后台下载队列下齐拼整档，另一个后台任务拼好一档备一档。发到聊天不删除服务端整档，整档仍保留在服务端。v6.8 起 purpose=share 是「做分享链接」：空间生成不了公开 https 链接（blobs 地址是 hatch-spaces:// 内部协议），同一套备文件通道，点按钮自动拷贝分享指令、后台备好 .m4a，用户回 Muse 聊天室粘贴发送，当前聊天的 Muse 把备好的音频传到 Muse 文件存储生成分享链接发回聊天，并说明谁拿到链接谁能打开、链接会过期；点完按钮链接还没有生成，界面和回复都必须写清。",
    request: z.object({
      videoId: z
        .string()
        .regex(/^[\w-]{11}$/)
        .optional(),
      title: z.string().max(500).default(""),
      programs: z
        .array(
          z.object({
            videoId: z.string().regex(/^[\w-]{11}$/),
            title: z.string().max(500).default(""),
          }),
        )
        .max(100)
        .default([]),
      // v6.8 做分享链接：purpose=share 时备文件是为了让当前
      // 聊天的 Muse 把备好的音频传到 Muse 文件存储生成分
      // 享链接发回聊天（空间生成不了公开 https 链接，点按
      // 钮只是自动拷贝指令+备文件，链接还没有生成）；默认
      // chat 是发聊天息屏听。备文件/拼接通道两边共用。
      purpose: z.enum(["chat", "share"]).default("chat"),
    }),
    response: z.object({
      ok: z.boolean(),
      ready: z.boolean(),
      percent: z.number(),
      total: z.number(),
      readyCount: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const isShare = args.purpose === "share";
      const db = ctx.db<typeof schema>();
      const raw =
        args.programs.length > 0
          ? args.programs
          : args.videoId
            ? [{ videoId: args.videoId, title: args.title }]
            : [];
      // 去重但保留清单顺序：同一档只发一次。
      const seen = new Set<string>();
      const targets = raw.filter((p) => {
        if (seen.has(p.videoId)) return false;
        seen.add(p.videoId);
        return true;
      });
      if (targets.length === 0) {
        return {
          ok: false,
          ready: false,
          percent: 0,
          total: 0,
          readyCount: 0,
          message: isShare
            ? "还没有选中节目。点一档节目的「做分享链接」再试。"
            : "还没有选中节目。先勾选要发的节目，再点「统一发聊天息屏听」。",
        };
      }
      const activeJobs = await activeDownloadJobs(ctx);
      const items: {
        videoId: string;
        title: string;
        hasMerged: boolean;
        percent: number;
      }[] = [];
      for (const target of targets) {
        const counts = await programCacheCounts(ctx, target.videoId);
        const [programRow] = await db
          .select({ title: schema.programs.title })
          .from(schema.programs)
          .where(eq(schema.programs.videoId, target.videoId));
        const title = programRow?.title || target.title || target.videoId;
        const percent = counts.hasMerged
          ? 100
          : counts.total > 0
            ? Math.round((counts.done / counts.total) * 100)
            : 0;
        if (!counts.hasMerged) {
          // 还没拼好：加入云端后台下载队列（整档优先），下齐
          // 拼成整档后后台任务再按序补发到聊天；已在队列里的
          // 不重复排，只把优先级升到 whole。
          const active = activeJobs.find((j) => j.videoId === target.videoId);
          if (active) {
            if (active.kind !== "whole") {
              await updateDownloadJob(ctx, active.id, { kind: "whole" });
            }
          } else {
            await db.insert(schema.downloadJobs).values({
              videoId: target.videoId,
              title,
              kind: "whole",
              status: "queued",
              totalSegments: counts.total,
              doneSegments: counts.done,
              message: isShare
                ? "为做分享链接准备整档：云端下载全部片段拼成完整文件，拼好后备成文件，回聊天室粘贴指令让 Muse 生成分享链接。"
                : "为发到聊天息屏听准备整档：云端下载全部片段拼成完整文件，拼好后 Muse 把整档音频发到聊天。",
            });
          }
        }
        items.push({
          videoId: target.videoId,
          title,
          hasMerged: counts.hasMerged,
          percent,
        });
      }
      const readyItems = items.filter((i) => i.hasMerged);
      const pendingItems = items.filter((i) => !i.hasMerged);
      const isBatch = items.length > 1;
      const listOf = (list: typeof items) =>
        list
          .map(
            (i, idx) =>
              `${idx + 1}. 「${i.title}」（视频 ID：${i.videoId}，${
                i.hasMerged ? "整档已拼好" : `还没拼好，已下载约 ${i.percent}%`
              }）`,
          )
          .join("\n");
      const listText = listOf(items);
      // v6.4 目的地（用户定）：发到用户当前正在用的聊天室，
      // 不写死名为「听油管」的聊天室（别人用时可能没有这个
      // 名字的聊天），也不写死主聊天。平台不把当前聊天 ID
      // 传给空间，后台任务只能按请求时刻认：点按钮时用户
      // 所在、最近活跃的那个聊天。请求时刻写进任务里锚定。
      const requestTimeText = new Date().toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai",
        hour12: false,
      });
      // 请求记录用 system 角色并写明已自动发出（v6.1，用户
      // 实测反馈）：以前记成用户消息，用户以为还要在小气泡
      // 里再点一次发送。其实点按钮那一下请求就已经自动发给
      // Muse、后台任务已经在跑，这里只是留一条状态记录。
      await db.insert(schema.chatMessages).values({
        role: "system",
        content: isShare
          ? `正在后台备文件（分享链接还没有生成，指令文字已自动拷贝、要回聊天室粘贴发送）：把「${items[0]?.title}」的整档音频备成 .m4a 文件。先说清：空间本身生成不了公开 https 链接（空间里的文件地址是 Muse 内部协议，拿到空间外面打不开），点按钮不是链接已经生成了。${items[0]?.hasMerged ? "整档已拼好，立即备文件。" : "整档还没拼好，云端下载拼接，拼好后备文件。"}指令文字点按钮时已自动拷贝（界面顶部有成功/失败提示），退出听油管、回 Muse 聊天室粘贴发送，它就把备好的音频传到 Muse 文件存储生成分享链接发回聊天，并说明谁拿到链接谁能打开、链接会过期；自动拷贝没成功的话，备好回复下面还有「一键拷贝」按钮补救。链接生成后你再转给亲友，亲友点开就能听/下载。`
          : isBatch
          ? `正在后台备文件（还没有发到聊天窗口，指令文字已自动拷贝、要回聊天室粘贴发送）：统一发聊天息屏听，共 ${items.length} 档。先说清：空间后台没有往聊天室发附件的工具，附件没法由空间自动发到当前聊天窗口（实测确认，不是没修好）。这一步 Muse 先把整档备成 .m4a 文件：已拼好的 ${readyItems.length} 档立即备；还没拼好的 ${pendingItems.length} 档云端下载拼接，拼好后按顺序备。指令文字点按钮时已自动拷贝（界面顶部有成功/失败提示），退出听油管、回 Muse 聊天室粘贴发送，它就按每档先节目名、再音频附件发到当前聊天；自动拷贝没成功的话，备好清单下面还有「一键拷贝」按钮补救。想立刻息屏听，也可以用节目行里的「下载到本地」存到手机「文件」点开听。\n${listText}`
          : `正在后台备文件（还没有发到聊天窗口，指令文字已自动拷贝、要回聊天室粘贴发送）：把「${items[0]?.title}」的整档音频备成 .m4a 文件。先说清：空间后台没有往聊天室发附件的工具，附件没法由空间自动发到当前聊天窗口（实测确认，不是没修好）。${items[0]?.hasMerged ? "整档已拼好，立即备文件。" : "整档还没拼好，云端下载拼接，拼好后备文件。"}指令文字点按钮时已自动拷贝（界面顶部有成功/失败提示），退出听油管、回 Muse 聊天室粘贴发送，它就先发节目名、再发音频附件到当前聊天；自动拷贝没成功的话，备好回复下面还有「一键拷贝」按钮补救。想立刻息屏听，也可以用节目行里的「下载到本地」存到手机「文件」点开听。`,
      });
      // v6.5 平台限制（2026-12-24 用户实测确认，取代 v6.4
      // 「后台任务认当前聊天室直接发」的假设）：空间后台任务
      // 没有往聊天室发文件附件的工具，空间也拿不到用户当前
      // 聊天 ID，后台只能在小气泡留言转交，节目名和附件都
      // 发不到当前聊天窗口；只有当前聊天里的 Muse 能在对话
      // 里发附件。所以后台任务只做它真能做的：把整档备成
      // .m4a 文件并核实，在小气泡列明备好清单和完整路径，
      // 用户点回复下面的「一键拷贝」把指令文字拷走、回聊天室粘贴发送，当前聊天的 Muse 按每档两条
      // （节目名+附件）发出。绝不让后台任务再去试认聊天室/
      // 找发送工具白等，也绝不声称已发到聊天。
      const prepareRule = isShare
        ? "重要边界（v6.8 做分享链接）：空间本身生成不了公开 https 链接，你这个后台任务也不要尝试生成或声称分享链接已经生成——链接由当前聊天的 Muse 在用户回聊天室粘贴指令后，把备好的音频传到 Muse 文件存储生成并说明谁拿到链接谁能打开、会过期。你只负责把整档备成 .m4a 文件并核实，然后通过 appendChatReply 在小气泡列明：节目名 + 备好文件的完整路径，并写明「文件已备好，分享链接还没有生成。指令文字点按钮时已自动拷贝，退出听油管、回 Muse 聊天室粘贴发送即可；如果当时没拷成，点这条回复下面的『一键拷贝』按钮补救——当前聊天的 Muse 会把备好的音频做成分享链接发回聊天，你再把链接转给亲友」。调用 appendChatReply 时必须带 purpose: \"share\"，并把这次真正备好的节目逐档放进 preparedPrograms（title=节目名、path=备好文件的完整路径，没备成的不要放），界面靠它在这条回复下面生成「一键拷贝」按钮和分享指令文字；漏了 purpose 或 preparedPrograms 用户就拷不到正确的指令。"
        : "重要边界（已实测确认，不要再试）：你没有往聊天室发文件附件的工具，空间也拿不到用户当前聊天 ID，所以不要尝试认当前聊天室、不要找发送工具、不要声称已把节目名或附件发到聊天。你只负责把整档备成 .m4a 文件并核实，然后通过 appendChatReply 在小气泡列明：每档节目名 + 备好文件的完整路径，并写明「文件已备好。指令文字点按钮时已自动拷贝，退出听油管、回 Muse 聊天室粘贴发送即可；如果当时没拷成，点这条回复下面的『一键拷贝』按钮补救——当前聊天的 Muse 会按每档两条（先节目名、紧跟音频附件）发到当前聊天，点附件息屏听」。调用 appendChatReply 时必须把这次真正备好的节目逐档放进 preparedPrograms（title=节目名、path=备好文件的完整路径，没备成的不要放），界面靠它在这条回复下面生成「一键拷贝」按钮和拷贝文字；漏了 preparedPrograms 用户就没有按钮可点。当前聊天的 Muse 转发格式是用户定的：不拼大文件、不打包，每档两条连续记录，第一条只发节目名本身，紧接着第二条发 .m4a 附件且不加文字，一档发完再发下一档，不额外发总结——这条格式已写进拷贝文字里。";
      const actionLabel = isShare ? "做分享链接" : "发到聊天息屏听";
      const neverClaim = isShare
        ? "绝不许写分享链接已经生成。"
        : "绝不许写已发到聊天。";
      const purposeNote = isShare
        ? "调用 appendChatReply 时必须带 purpose: \"share\"。"
        : "";
      const fileRule =
        "每档节目在空间 blobs 里有整档 download/<视频ID>.aac（裸 ADTS AAC），v7.0 起还可能有已封装好的真 .m4a 缓存 download-m4a/<视频ID>.m4a。请用你平时取空间文件的方法取出来（不要改动空间的收藏、分类、设置或缓存数据；备好后也不要删除服务端整档和封装缓存，它们要一直保留在服务端）：有 download-m4a/ 那份就直接用它（已经是标准 M4A 容器）；没有就把 download/ 的裸 ADTS 转成 .m4a（无损封装转换即可，如 ffmpeg -c:a copy）。文件名用节目名、去掉不合法字符，放到 ~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/ 目录下（一档一个 .m4a 文件）。备好的文件必须是名实相符的真 .m4a：确认文件头是 ftyp（M4A）、ffprobe 的 format_name 是 mov/mp4/m4a 一类、文件非空、时长与节目大致相符；绝不能把裸 ADTS 流只改名 .m4a 就交出去（foobar2000 等严格播放器会报不支持格式/文件损坏，2026-12-24 实测）。同名文件已存在且文件头/大小/时长都相符可直接复用，不必重转；同名文件若是裸流改名的假 m4a，要重新封装覆盖。备不出来的档如实记录原因，继续其他档。";
      // v6.4 拆任务（2026-12-24 用户实测：点了几次聊天里都
      // 没内容）：以前一个任务同时管「发已拼好的」和「推进
      // 下载等没拼好的」，已拼好的被下载推进和逐档备文件
      // 拖住，几分钟到十几分钟聊天里什么都没有，用户以为
      // 没发出去又重复点，几个任务互相抢。现在拆开：已拼
      // 好的单独一个任务立即发（不推进下载队列、不等任何
      // 节目）；没拼好的单独一个任务推进云端拼接、拼好一
      // 档补发一档并逐档回报进度。两个任务并行，互不阻塞。
      let readyTaskOk = true;
      let pendingTaskOk = true;
      if (readyItems.length > 0) {
        const task = await ctx.agent.spawnTask(
          [
            `用户在听油管空间（slug: you-guan-yin-pin-ce-shi）里点了「${actionLabel}」${isBatch && !isShare ? "（统一发聊天息屏听）" : ""}，请求已经记进空间的聊天气泡小窗口。下面 ${readyItems.length} 档节目的整档已经拼好，请立即逐档备成 .m4a 文件，不要等其他还没拼好的节目，也不要调用 advanceDownloadQueue 推进下载队列——那是另一个任务的事。`,
            `立即备文件的节目清单（按用户列表顺序，共 ${readyItems.length} 档）：\n${listOf(readyItems)}`,
            prepareRule,
            fileRule,
            pendingItems.length > 0
              ? `另外还有 ${pendingItems.length} 档还没拼好，由另一个任务云端拼接后备文件，你不用管，也不要在回复里替它们声称已备好。`
              : "",
            `全部处理完之后，调用 appendChatReply 把结果写回空间聊天气泡小窗口，并带上 finalPart: \"ready\" 标记这一部分结束；逐档写明哪几档文件已备好（节目名+完整路径）、哪几档没备成及原因，并写明指令文字点按钮时已自动拷贝、回 Muse 聊天室粘贴发送即可（没拷成点这条回复下面的「一键拷贝」按钮补救）；同时把备好的节目逐档放进 preparedPrograms（没备成的不放，一档都没备成就传空数组）。${purposeNote}${neverClaim}回复用中文，简短清楚。`,
          ]
            .filter(Boolean)
            .join("\n"),
          // allowParallel：同一份清单再次点击也要真的再发一轮，
          // 不能被同消息去重悄悄吞掉、界面却显示已发出。
          { expectsAction: "appendChatReply", allowParallel: true },
        );
        readyTaskOk = task.ok;
      }
      if (pendingItems.length > 0) {
        const task = await ctx.agent.spawnTask(
          [
            `用户在听油管空间（slug: you-guan-yin-pin-ce-shi）里点了「${actionLabel}」${isBatch && !isShare ? "（统一发聊天息屏听）" : ""}，请求已经记进空间的聊天气泡小窗口。下面 ${pendingItems.length} 档节目的整档还没拼好，已经加入云端后台下载队列（kind=whole）。请推进云端下载拼接，哪档拼好就按清单顺序把哪档备成 .m4a 文件，不要等全部拼完才一起备。`,
            `待拼接备文件的节目清单（按用户列表顺序，共 ${pendingItems.length} 档）：\n${listOf(pendingItems)}`,
            prepareRule,
            "推进办法：反复调用这个空间的 advanceDownloadQueue 动作推进下载，并用 getAudioFiles 确认每档 hasMerged 变为 true；retryAfterSec 大于 0 时等一等再推进（空间自带定时任务每 2 分钟也会推进），最多推进 300 次。云端队列是逐档串行下载的，几档长节目可能要等几十分钟，这是正常的，不要因为等得久就放弃或假报。某一档的下载任务变成 failed、或推进到上限仍拼不出来，就跳过它、继续其他档，不要备残缺文件，最后如实说明哪档没备成及原因。",
            fileRule,
            readyItems.length > 0
              ? `另外 ${readyItems.length} 档整档已拼好，由另一个任务立即备文件，你不要重复备它们，也不要在回复里替它们声称已备好。`
              : "",
            `进度回报（必须做）：每备好一档，就调用 appendChatReply 在空间小窗口写一条进度（哪档文件已备好+完整路径、还剩几档在云端拼接，进度回复不要带 finalPart，但要把刚备好的那档放进 preparedPrograms，这条进度下面就会有「一键拷贝」按钮，用户可以先拷走发这一档）；全部处理完再写一条总结并带上 finalPart: \"pending\" 标记这一部分结束，逐档写明备好/没备成及原因，把这一部分备好的全部节目放进 preparedPrograms，并写明指令文字点按钮时已自动拷贝、回 Muse 聊天室粘贴发送即可（没拷成点总结回复下面的「一键拷贝」按钮补救）。${purposeNote}${neverClaim}回复用中文，简短清楚。`,
          ]
            .filter(Boolean)
            .join("\n"),
          { expectsAction: "appendChatReply", allowParallel: true },
        );
        pendingTaskOk = task.ok;
      }
      await writeChatAudioTaskState(ctx, {
        atMs: Date.now(),
        parts: [
          ...(readyItems.length > 0 && readyTaskOk
            ? (["ready"] as const)
            : []),
          ...(pendingItems.length > 0 && pendingTaskOk
            ? (["pending"] as const)
            : []),
        ],
        done: [],
      });
      if (!readyTaskOk || !pendingTaskOk) {
        const failedPart =
          !readyTaskOk && !pendingTaskOk
            ? "这次没能送到 Muse"
            : !readyTaskOk
              ? "已拼好的那部分这次没能送到 Muse 备文件（还没拼好的仍在云端拼接，拼好后会备文件）"
              : "还没拼好的那部分这次没能送到 Muse（已拼好的会照常备文件；没拼好的节目云端仍在下载拼接，但拼好后不会自动备文件）";
        await db.insert(schema.chatMessages).values({
          role: "system",
          content: `「${actionLabel}」${failedPart}，过一会儿再点一次试试。节目播放不受影响。`,
        });
        ctx.invalidateQueries();
        if (!readyTaskOk && !pendingTaskOk) {
          return {
            ok: false,
            ready: pendingItems.length === 0,
            percent:
              items.length === 1
                ? (items[0]?.percent ?? 0)
                : Math.round((readyItems.length / items.length) * 100),
            total: items.length,
            readyCount: readyItems.length,
            message: isShare
              ? "这次没能送到 Muse，分享链接还没有生成，过一会儿再点一次「做分享链接」。"
              : isBatch
                ? "这次没能送到 Muse，过一会儿再点一次「统一发聊天息屏听」。"
                : "这次没能送到 Muse，过一会儿再点一次「发到聊天息屏听」。",
          };
        }
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        ready: pendingItems.length === 0,
        percent:
          items.length === 1
            ? (items[0]?.percent ?? 0)
            : Math.round((readyItems.length / items.length) * 100),
        total: items.length,
        readyCount: readyItems.length,
        message: isShare
          ? items[0]?.hasMerged
            ? `正在自动拷贝指令并在后台备文件，分享链接还没有生成：正在把「${items[0]?.title}」备成 .m4a 文件。空间生成不了公开 https 链接，指令文字已自动拷贝（看界面顶部提示），退出听油管、回 Muse 聊天室粘贴发送，它就把备好的音频传到 Muse 文件存储生成分享链接发回聊天，并说明谁拿到链接谁能打开、链接会过期；没拷成的话备好后小气泡回复下面有「一键拷贝」按钮补救。链接生成后你再转给亲友点开听/下载。服务端整档仍保留。`
            : `正在自动拷贝指令并在后台备文件，分享链接还没有生成。整档还没拼好（已下载 ${items[0]?.percent ?? 0}%），云端正在下载拼接，拼好后把「${items[0]?.title}」备成 .m4a 文件。空间生成不了公开 https 链接，指令文字已自动拷贝（看界面顶部提示），退出听油管、回 Muse 聊天室粘贴发送，它就把备好的音频传到 Muse 文件存储生成分享链接发回聊天，并说明谁拿到链接谁能打开、链接会过期；没拷成的话备好后小气泡回复下面有「一键拷贝」按钮补救。拼好后只删片段，服务端整档仍保留。`
          : !isBatch
            ? items[0]?.hasMerged
              ? `正在自动拷贝指令并在后台备文件，还没有发到聊天：正在把「${items[0]?.title}」备成 .m4a 文件。空间后台发不了聊天附件（实测确认），指令文字已自动拷贝（看界面顶部提示），退出听油管、回 Muse 聊天室粘贴发送，它就先发节目名、再发附件到当前聊天，点附件息屏听；没拷成的话备好后小气泡回复下面有「一键拷贝」按钮补救。想立刻听可用「下载到本地」。服务端整档仍保留。`
            : `正在自动拷贝指令并在后台备文件，还没有发到聊天。整档还没拼好（已下载 ${items[0]?.percent ?? 0}%），云端正在下载拼接，拼好后把「${items[0]?.title}」备成 .m4a 文件。空间后台发不了聊天附件（实测确认），指令文字已自动拷贝（看界面顶部提示），退出听油管、回 Muse 聊天室粘贴发送，它就先发节目名、再发附件到当前聊天，点附件息屏听；没拷成的话备好后小气泡回复下面有「一键拷贝」按钮补救。拼好后只删片段，服务端整档仍保留。`
          : pendingItems.length === 0
            ? `正在自动拷贝指令并在后台备文件，还没有发到聊天：正在把选中的 ${items.length} 档节目按顺序备成 .m4a 文件。空间后台发不了聊天附件（实测确认），指令文字已自动拷贝（看界面顶部提示），退出听油管、回 Muse 聊天室粘贴发送，它就逐档先发节目名、再发附件到当前聊天，不拼大文件，点附件息屏听；没拷成的话备好清单下面有「一键拷贝」按钮补救。服务端整档仍保留。`
            : `正在自动拷贝指令并在后台备文件，还没有发到聊天：选中的 ${items.length} 档里 ${readyItems.length} 档整档已拼好，立即按顺序备成 .m4a 文件，不等下载；另外 ${pendingItems.length} 档云端正在下载拼接，拼好一档备一档，进度写在聊天气泡小窗口里。空间后台发不了聊天附件（实测确认），指令文字已自动拷贝（看界面顶部提示），退出听油管、回 Muse 聊天室粘贴发送，它就逐档先发节目名、再发附件到当前聊天，点附件息屏听；没拷成的话备好清单下面有「一键拷贝」按钮补救。服务端整档仍保留。`,
      };
    },
  }),

  clearChatMessages: defineAction({
    description:
      "清空聊天气泡小窗口里的对话记录（用户在小窗口里点「清空」时调用；只清聊天记录，不影响收藏、分类和设置）。",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.chatMessages);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
