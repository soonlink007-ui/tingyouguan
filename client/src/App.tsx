import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
  buildM4aHeader,
  looksLikeMp4,
  parseAdts,
  type AacStreamParams,
} from "../../server/src/m4a";
import { api, type ApiResponse } from "./api";
import { callWithRetry, RetryCancelledError, sleep } from "./retry";

const FIELDS = actionFields<typeof Actions>();

// 版本号：用户定为 2.0 起，以后每一个新版本增加 0.1（2.1、2.2…）。
const APP_VERSION = "7.1";

const DEFAULT_URL = "https://www.youtube.com/watch?v=-FI7tLfbF3s";
// 一小段静音 WAV：点播放时先在手势里播一下，解锁 iOS 音频，
// 之后服务端分段回来再换 src 播放就不会被自动播放策略拦。
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";

type Program = ApiResponse<typeof api, "resolveVideo">;
type Segment = Program["segments"][number];
type Library = ApiResponse<typeof api, "getLibrary">;
type FavProgram = Library["favoritePrograms"][number];
type Category = Library["categories"][number];
type FavChannel = Library["favoriteChannels"][number];
type ChannelPrograms = ApiResponse<typeof api, "getChannelPrograms">;
type ChannelProgram = ChannelPrograms["programs"][number];
type DownloadJob = ApiResponse<typeof api, "getDownloadJobs">["jobs"][number];
type RecentProgram = ApiResponse<typeof api, "getRecentPlayed">["programs"][number];
type AudioFileItem = ApiResponse<typeof api, "getAudioFiles">["items"][number];
type View =
  | "input"
  | "programs"
  | "channels"
  | "channel"
  | "recent"
  | "audioFiles"
  | "player";
type PlayerReturn = "input" | "programs" | "channel" | "recent";

/** 当前打开的频道文件夹（v6.2 频道当分类文件夹）：name 是听油管
 *  里显示的名字（改名只改它），trueName 是油管真名；
 *  parentCategoryId 是频道文件夹所在的节目分类（0 = 频道收藏
 *  顶层）；origin 是从哪里点进来的（频道收藏还是某个分类里），
 *  返回时回到那里。 */
type SelectedChannel = {
  channelId: string;
  name: string;
  trueName?: string;
  parentCategoryId?: number;
  origin?: "channels" | "programs";
};

/** 节目列表一行的数据（节目收藏分类、频道文件夹、最近播放共用
 *  同一套行和批量功能，v6.2）：频道节目还没收藏时 categoryId
 *  为 0，zip 文件夹层级用 folderSegments（频道显示名一层）。 */
type ListProgram = {
  videoId: string;
  title: string;
  author: string;
  authorId: string;
  durationSec: number;
  published: number;
  categoryId: number;
  totalSegments: number;
  cachedSegments: number;
  cachedBytes: number;
  hasMerged: boolean;
  mergedUrl: string;
  aiReason?: string;
  aiAddedAtMs?: number;
  isFavorite?: boolean;
  isLive?: boolean;
  playedAtMs?: number;
  folderSegments?: string[];
};

/** 下载到手机进度（v6.1）：统一/打包下载时两条线同时跑——
 *  已拼好整档的先取到手机，没拼好的同时入队云端预下载拼接，
 *  哪档拼好就接着取哪档，最后仍打成一个 zip 保存。进度面板
 *  明明白白显示：正在取/正在云端下哪一档、该档百分比、已取
 *  到手机多少（档数+字节）、总进度百分比。总进度按每档完成
 *  程度平均算（云端拼接占一档的前 70%，取到手机占后 30%，
 *  取完一档算 100%），不是假装的字节进度；保存面板那一步
 *  系统不给网页进度，如实写状态，面板返回后再提示完成。 */
type PhoneDownloadItemStatus =
  | "waitingCloud"
  | "cloud"
  | "mergedReady"
  | "fetching"
  | "packaging"
  | "fetched"
  | "failed";
type PhoneDownloadItemProgress = {
  videoId: string;
  title: string;
  status: PhoneDownloadItemStatus;
  /** 该档当前阶段的百分比（云端拼接或取到手机）；未知为 null。 */
  percent: number | null;
  /** 已取到手机的字节（fetching/fetched 时有意义）。 */
  bytes: number;
  /** 整档总字节，已知才有（已拼好时服务端报的大小/响应头）。 */
  totalBytes: number | null;
  doneSegments: number;
  totalSegments: number;
};
type PhoneDownloadPhase =
  | "preparing"
  | "zipping"
  | "ready"
  | "saving"
  | "saved"
  | "started"
  | "cancelled"
  | "failed";
type PhoneDownloadProgress = {
  label: string;
  phase: PhoneDownloadPhase;
  percent: number;
  fetchedCount: number;
  totalCount: number;
  fetchedBytes: number;
  knownTotalBytes: number;
  currentFetchTitle: string;
  cloudTitle: string;
  message: string;
  items: PhoneDownloadItemProgress[];
  fileName: string;
  fileSize: number;
};

/** 一档节目在总进度里算完成了几成：云端预下载拼接占前 70%
 *  （按段数百分比），整档拼好等着取算 70%，取到手机的过程
 *  占后 30%（按已取字节/总字节，总字节未知就停在 70% 等取
 *  完），取完算 100%。 */
function phoneItemFraction(item: PhoneDownloadItemProgress): number {
  if (item.status === "fetched") return 1;
  // 整档已取到手机、正在封装成标准 .m4a：就差最后一步。
  if (item.status === "packaging") return 0.98;
  if (item.status === "fetching") {
    const f =
      item.totalBytes && item.totalBytes > 0
        ? Math.min(1, item.bytes / item.totalBytes)
        : 0;
    return 0.7 + 0.3 * f;
  }
  if (item.status === "mergedReady") return 0.7;
  if (item.status === "cloud" || item.status === "waitingCloud") {
    const f =
      item.totalSegments > 0
        ? Math.min(1, item.doneSegments / item.totalSegments)
        : item.percent !== null
          ? item.percent / 100
          : 0;
    return 0.7 * f;
  }
  return 0;
}

/** 取整档文件到手机、边取边报已取字节（v6.1 进度提示用，
 *  v6.9 修 iPhone「下载到本地」Load failed，v7.1 修大文件卡
 *  70% 已取 0 B）：空间的整档地址是 hatch-spaces:// 内部协
 *  议（./blobs/…）。v6.1 的 fetch 流式读（res.body.getReader）
 *  在 iPhone WebView 一读就 Load failed（v6.9 已去掉，绝不
 *  要加回来）；v6.9 改成先 XMLHttpRequest 整份取、再 fetch
 *  整份、最后才分块，12 MB 的节目 iPhone 下载成功，但
 *  2026-12-24 实测 62.7 MB 大文件（OYbDlUlc494，整档已拼
 *  好、云端封装缓存也在）点「下载到本地」又卡住：总进度停
 *  在 70%（云端那 70% 已完成）、已取 0 B 长时间不动。根因
 *  是整份取大文件时 iPhone 不给进度回调、请求又迟迟不成功
 *  也不报错，而旧代码任何一种取法都没有超时，第一种取法
 *  挂住就永远轮不到后面的分块取法，看起来就是卡死。
 *  v7.1 改法（改取文件逻辑不要改回去）：
 *  ① 已知大小且大于 4 MB 的大文件，优先按 2 MB 一块 Range
 *     分块逐块取（每块和一段音频差不多大，播放取段在 iPhone
 *     上是通的），取完一块就报一次已取字节，进度一块一块
 *     往前走，不再长时间 0 B 无反馈；单块失败/超时只重试
 *     这一块（最多 3 次、最后一次换 XHR 取法），已取到的块
 *     不丢、不用从头来，面板写明正在重试第几块。
 *  ② 每种取法都有超时：分块每块 60 秒，XHR 整份取 30 秒
 *     没新进度就判定挂住并中断，fetch 整份取按大小给总时
 *     限；超时如实记下原因并自动换下一种取法，绝不无限卡
 *     住。小文件/大小未知仍先 XHR 报进度、再 fetch 整份。
 *  ③ 服务器不支持 Range（把整份都给了）就直接用那份；
 *     分块全失败再退回 XHR 整份、fetch 整份。全失败才抛中
 *     文错误（带最后一次的原始原因），不把光秃秃的英文
 *     Load failed 扔给用户。取消走 AbortSignal，取消不重试。 */
function abortError(): Error {
  const err = new Error("cancelled");
  err.name = "AbortError";
  return err;
}

function fetchTimeoutError(label: string, timeoutMs: number): Error {
  return new Error(
    `${label}超时（等了 ${Math.round(timeoutMs / 1000)} 秒没取到）`,
  );
}

/** 给一次取文件加总时限：超时就中断这次请求并抛超时错误，
 *  调用方据此换下一种取法；用户点了取消仍是 AbortError，
 *  不会被误报成超时、也不会被重试。 */
async function withFetchTimeout<T>(
  signal: AbortSignal,
  timeoutMs: number,
  label: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw abortError();
  const ctrl = new AbortController();
  let timedOut = false;
  const onParentAbort = () => ctrl.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timer = window.setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    return await run(ctrl.signal);
  } catch (err) {
    if (signal.aborted) throw abortError();
    if (timedOut) throw fetchTimeoutError(label, timeoutMs);
    throw err;
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }
}

function xhrFetchBlobWithProgress(
  url: string,
  signal: AbortSignal,
  onProgress: (bytes: number, totalBytes: number | null) => void,
  expectedBytes: number,
  opts?: { headers?: Record<string, string>; stallMs?: number },
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const xhr = new XMLHttpRequest();
    // v7.1 停滞看门狗：整份取大文件时 iPhone 可能不给进度
    // 回调、请求挂住不报错。30 秒没有任何新字节就判定挂住、
    // 中断这次取法，让上层换分块/整份 fetch，不要无限卡 0 B。
    const stallMs = opts?.stallMs ?? 30_000;
    let lastLoaded = 0;
    let lastProgressAt = Date.now();
    let stalled = false;
    const watchdog = window.setInterval(() => {
      if (Date.now() - lastProgressAt >= stallMs) {
        stalled = true;
        xhr.abort();
      }
    }, 1_000);
    const onAbort = () => xhr.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      window.clearInterval(watchdog);
      signal.removeEventListener("abort", onAbort);
    };
    xhr.open("GET", url, true);
    xhr.responseType = "blob";
    for (const [name, value] of Object.entries(opts?.headers ?? {})) {
      xhr.setRequestHeader(name, value);
    }
    // 总时限兜底：按最慢约 80 KB/s 估，至少 3 分钟、最多
    // 15 分钟；有进度在走时靠停滞看门狗判断，不误杀慢取。
    xhr.timeout = Math.min(
      900_000,
      Math.max(180_000, (expectedBytes / 80_000) * 1_000),
    );
    xhr.onprogress = (event) => {
      if (event.loaded > lastLoaded) {
        lastLoaded = event.loaded;
        lastProgressAt = Date.now();
      }
      const total =
        event.lengthComputable && event.total > 0
          ? event.total
          : expectedBytes > 0
            ? expectedBytes
            : null;
      onProgress(event.loaded, total);
    };
    xhr.onload = () => {
      cleanup();
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const blob = xhr.response as Blob | null;
      if (
        (xhr.status >= 200 && xhr.status < 300) &&
        blob &&
        blob.size > 0
      ) {
        onProgress(blob.size, expectedBytes > 0 ? expectedBytes : blob.size);
        resolve(new Blob([blob], { type: "audio/mp4" }));
        return;
      }
      reject(new Error(`取文件返回 ${xhr.status || "未知状态"}`));
    };
    xhr.onerror = () => {
      cleanup();
      reject(
        signal.aborted
          ? abortError()
          : new Error("取文件网络中断（Load failed）"),
      );
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(
        signal.aborted
          ? abortError()
          : fetchTimeoutError("整份取文件", xhr.timeout),
      );
    };
    xhr.onabort = () => {
      cleanup();
      if (signal.aborted) {
        reject(abortError());
      } else if (stalled) {
        reject(
          new Error(
            `整份取文件 ${Math.round(stallMs / 1000)} 秒没有新进度，判定挂住`,
          ),
        );
      } else {
        reject(abortError());
      }
    };
    xhr.send();
  });
}

async function fetchBlobOnce(
  url: string,
  signal: AbortSignal,
  headers?: Record<string, string>,
  timeoutMs?: number,
): Promise<{
  blob: Blob;
  status: number;
  totalBytes: number | null;
  contentRange: string | null;
}> {
  const run = async (fetchSignal: AbortSignal) => {
    const res = await fetch(url, {
      cache: "no-store",
      signal: fetchSignal,
      headers,
    });
    if (!res.ok) throw new Error(`取文件返回 ${res.status}`);
    const lengthHeader = Number(res.headers.get("content-length") ?? "");
    const totalBytes =
      Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : null;
    const contentRange = res.headers.get("content-range");
    const blob = await res.blob();
    if (blob.size === 0) throw new Error("取到的文件是空的");
    return { blob, status: res.status, totalBytes, contentRange };
  };
  // v7.1：fetch 整份/分块取都带总时限，挂住就超时换取法，
  // 不再无限等（旧代码没有时限，大文件卡 0 B 就是这么来的）。
  return timeoutMs && timeoutMs > 0
    ? withFetchTimeout(signal, timeoutMs, "取文件", run)
    : run(signal);
}

/** 大文件分块取（v7.1 优先路）：按 2 MB 一块 Range 逐块取
 *  再拼，取完一块报一次已取字节；单块失败/超时只重试这一
 *  块（最多 3 次，最后一次换 XHR），已取到的块保留。服务
 *  器不支持 Range、把整份都给了（200）就直接用那份。 */
async function fetchBlobInRangeChunks(
  url: string,
  signal: AbortSignal,
  expectedBytes: number,
  onProgress: (bytes: number, totalBytes: number | null) => void,
  onAttempt?: (note: string) => void,
): Promise<Blob> {
  const chunkBytes = 2 * 1024 * 1024;
  const totalChunks = Math.max(1, Math.ceil(expectedBytes / chunkBytes));
  const parts: Blob[] = [];
  let loaded = 0;
  while (loaded < expectedBytes) {
    if (signal.aborted) throw abortError();
    const end = Math.min(expectedBytes, loaded + chunkBytes) - 1;
    const wantBytes = end - loaded + 1;
    const chunkIndex = Math.min(
      totalChunks,
      Math.floor(loaded / chunkBytes) + 1,
    );
    let lastError: Error | null = null;
    let chunkDone = false;
    for (let attempt = 1; attempt <= 3 && !chunkDone; attempt += 1) {
      if (signal.aborted) throw abortError();
      try {
        if (attempt < 3) {
          const { blob, status, contentRange } = await fetchBlobOnce(
            url,
            signal,
            { Range: `bytes=${loaded}-${end}` },
            60_000,
          );
          if (status !== 206) {
            // 服务器不支持 Range、把整份都给了：直接用整份。
            onProgress(blob.size, blob.size);
            return new Blob([blob], { type: "audio/mp4" });
          }
          const rangeStart = contentRange
            ? Number(/bytes\s+(\d+)-/.exec(contentRange)?.[1] ?? NaN)
            : NaN;
          if (Number.isFinite(rangeStart) && rangeStart !== loaded) {
            throw new Error(
              `分块位置对不上（要第 ${loaded} 字节起，给了第 ${rangeStart} 字节起）`,
            );
          }
          if (blob.size > wantBytes) {
            throw new Error(
              `这一块给多了（${blob.size} / ${wantBytes} 字节）`,
            );
          }
          parts.push(blob);
          loaded += blob.size;
          chunkDone = true;
        } else {
          // 前两次 fetch 没取到这一块：换 XHR 带 Range 取。
          const blob = await xhrFetchBlobWithProgress(
            url,
            signal,
            () => undefined,
            wantBytes,
            {
              headers: { Range: `bytes=${loaded}-${end}` },
              stallMs: 45_000,
            },
          );
          if (blob.size > wantBytes) {
            // XHR 没认 Range、把整份都给了：直接用整份。
            onProgress(blob.size, blob.size);
            return blob;
          }
          parts.push(blob);
          loaded += blob.size;
          chunkDone = true;
        }
        onProgress(Math.min(loaded, expectedBytes), expectedBytes);
      } catch (err) {
        if (
          signal.aborted ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          throw abortError();
        }
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < 3) {
          onAttempt?.(
            `第 ${chunkIndex}/${totalChunks} 块没取到（${lastError.message}），正在重试这一块，已取的 ${fmtBytes(loaded)} 不用从头来…`,
          );
          await sleep(1_000 * attempt);
        }
      }
    }
    if (!chunkDone) {
      throw new Error(
        `分块取到第 ${chunkIndex}/${totalChunks} 块时重试 3 次都没取到（${lastError?.message ?? "未知原因"}），已取 ${fmtBytes(loaded)} / ${fmtBytes(expectedBytes)}`,
      );
    }
  }
  const whole = new Blob(parts, { type: "audio/mp4" });
  if (whole.size !== expectedBytes) {
    throw new Error(
      `分块取到的大小对不上（${whole.size} / ${expectedBytes} 字节）`,
    );
  }
  return whole;
}

async function fetchBlobWithProgress(
  url: string,
  signal: AbortSignal,
  onProgress: (bytes: number, totalBytes: number | null) => void,
  opts?: {
    expectedBytes?: number;
    onAttempt?: (note: string) => void;
  },
): Promise<Blob> {
  const expectedBytes = opts?.expectedBytes ?? 0;
  const wholeFetchTimeoutMs =
    expectedBytes > 0
      ? Math.min(360_000, Math.max(90_000, (expectedBytes / 250_000) * 1_000))
      : 180_000;
  const rangeAttempt = {
    label: "改成分块取再拼起来",
    run: () =>
      fetchBlobInRangeChunks(
        url,
        signal,
        expectedBytes,
        onProgress,
        opts?.onAttempt,
      ),
  };
  const xhrAttempt = {
    label: "换整份取法重试",
    run: () => xhrFetchBlobWithProgress(url, signal, onProgress, expectedBytes),
  };
  const fetchAttempt = {
    label: "再整份取一次",
    run: async () => {
      const { blob, totalBytes } = await fetchBlobOnce(
        url,
        signal,
        undefined,
        wholeFetchTimeoutMs,
      );
      onProgress(blob.size, totalBytes ?? blob.size);
      return new Blob([blob], { type: "audio/mp4" });
    },
  };
  // v7.1 顺序：大文件（>4 MB）先分块逐块取、进度实时走；
  // 小文件/大小未知先 XHR 报进度。哪种挂住都有超时，超时
  // 自动换下一种，不再卡在 0 B 不动。
  const attempts =
    expectedBytes > 4 * 1024 * 1024
      ? [rangeAttempt, xhrAttempt, fetchAttempt]
      : expectedBytes > 2 * 1024 * 1024
        ? [xhrAttempt, fetchAttempt, rangeAttempt]
        : [xhrAttempt, fetchAttempt];
  let lastError: Error | null = null;
  for (let i = 0; i < attempts.length; i += 1) {
    if (signal.aborted) throw abortError();
    const attempt = attempts[i];
    if (!attempt) continue;
    if (i === 0 && attempt === rangeAttempt) {
      opts?.onAttempt?.(
        `这档比较大（${fmtBytes(expectedBytes)}），分块取到手机：每块约 2 MB、共 ${Math.ceil(expectedBytes / (2 * 1024 * 1024))} 块，取完一块进度就往前走一块…`,
      );
    }
    if (i > 0) {
      opts?.onAttempt?.(
        `刚才那种取法没成功（${lastError?.message ?? "未知原因"}），${attempt.label}…`,
      );
      await sleep(800 * i);
      if (signal.aborted) throw abortError();
    }
    onProgress(0, expectedBytes > 0 ? expectedBytes : null);
    try {
      const blob = await attempt.run();
      if (blob.size > 0) return blob;
      throw new Error("取到的文件是空的");
    } catch (err) {
      if (
        signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        throw abortError();
      }
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw new Error(
    `整档文件这次没取到手机${lastError ? `（${lastError.message}）` : ""}。云端整档还在、没有丢，过一会儿再点一次「下载到本地」；也可以先用「发聊天息屏听」。`,
  );
}

/** 播放会话存档（v3.7）：当前节目、播放位置、所在界面都记在手机
 *  本地。iPhone 上页面被系统回收/重新加载时，回来自动恢复到播放
 *  界面和上次位置并尝试续播，不再自己跳回主界面、位置丢失。 */
type PlaybackSession = {
  videoId: string;
  title: string;
  view: View;
  playerReturn: PlayerReturn;
  categoryView: number | null;
  selectedChannel: SelectedChannel | null;
  positionSec: number;
  currentSeg: number;
  wantPlay: boolean;
  queue: {
    ids: string[];
    index: number;
    returnView?: PlayerReturn;
    channelId?: string;
  } | null;
  updatedAt: number;
};

/** 导航位置存档（v6.2，修突然跳回首页）：当前界面、正在看的
 *  分类、打开的频道文件夹、播放页返回去向，独立记在手机本地，
 *  和播放无关——没在播放、只是浏览列表时页面被系统回收重载/
 *  重挂载，回来也恢复到原来的列表位置，不再跳回首页。每次
 *  导航变化都存；显式返回首页就记为首页。挂载时等节目库数据
 *  回来再恢复并校验分类/频道还存在，不存在回顶层。 */
type NavState = {
  view: View;
  categoryView: number | null;
  selectedChannel: SelectedChannel | null;
  playerReturn: PlayerReturn;
  updatedAt: number;
};
const NAV_STATE_KEY = "youguan-nav-state-v1";
const PAGE_LOAD_KEY = "youguan-page-load-v1";
const ABNORMAL_RELOAD_KEY = "youguan-abnormal-reload-v1";

function viewLabel(view: View): string {
  switch (view) {
    case "input":
      return "首页";
    case "programs":
      return "节目收藏";
    case "channels":
      return "频道收藏";
    case "channel":
      return "频道节目列表";
    case "recent":
      return "最近播放";
    case "audioFiles":
      return "音频文件空间管理";
    case "player":
      return "播放界面";
    default:
      return String(view);
  }
}

/** 在频道收藏的频道节目列表里播放一档节目时，自动归类要带的信息：
 *  节目放进节目收藏「临时分类」下面与频道同名的子分类（没有就新建），两边是同一
 *  档节目、共用同一份已下载缓存。 */
type ChannelFiling = {
  videoId: string;
  channelId: string;
  title: string;
  durationSec?: number;
  published?: number;
};

type CapturedFrame = {
  url: string;
  frameTimeSec: number;
  frameWidth: number;
  frameHeight: number;
  intervalSec: number;
};

type DownloadState = {
  videoId: string;
  title: string;
  done: number;
  total: number;
  programIndex: number;
  programTotal: number;
  phase: "resolving" | "downloading";
  /** 当前段取太久/正在自动重试时的说明，显示在进度面板里，
   *  让用户看得出没卡死、正在恢复；正常推进时为空。 */
  note: string;
};

/** 播放诊断事件（v5.0）：停滞/恢复/息屏亮屏等关键一步记在手机
 *  本地，设置里「播放诊断」能直接看，复测时能对上停在哪一步：
 *  息屏时播的是云端流还是手机本地文件、缓冲备到哪一秒、停住
 *  是提前 ended/加载出错/位置停滞/被系统暂停、亮屏后怎么续的。
 *  只记元数据，不记声音。 */
type StallEventView = {
  at?: string;
  version?: string;
  kind?: string;
  detail?: string;
  title?: string;
  positionSec?: number;
  currentTime?: number | null;
  paused?: boolean | null;
  readyState?: number | null;
  networkState?: number | null;
  merged?: boolean;
  mergedLocal?: boolean;
  bufferedEndSec?: number | null;
  errorCode?: number | null;
  visibility?: string;
};

const STALL_KIND_LABELS: Record<string, string> = {
  "playback-hidden": "息屏（开始息屏播放）",
  "playback-visible": "亮屏回来",
  "merged-local-fetch-start": "开始把完整文件备到手机",
  "merged-local-ready": "完整文件已备到手机内存",
  "merged-local-fetch-failed": "完整文件备到手机失败",
  "merged-local-held-hidden": "内存文件已备好，息屏正在播先不换",
  "merged-local-swap": "切到手机内存完整文件",
  "merged-local-visible-swap": "亮屏切到手机内存完整文件",
  "merged-premature-ended": "完整文件被误判播完（提前 ended）",
  "merged-audio-error": "完整文件加载出错",
  "merged-position-stall": "完整文件位置停住（看门狗判定）",
  "merged-stall-persists": "重装后位置还停着",
  "merged-waiting-stall": "完整文件缓冲卡住",
  "merged-retry-play-timeout": "续播 play() 挂住超时",
  "merged-retry-no-advance": "续播了但位置没前进",
  "merged-retry-play-rejected": "续播 play() 被拒",
  "merged-reload-standby-swap": "备用播放器预装好重装续播",
  "merged-reload-standby-fallback": "备用预装备不好，退回当前播放器重装",
  "visible-force-reload": "亮屏强制验证续播",
  "watchdog-muted-output": "输出被静音，已改回",
  "watchdog-segment-paused-play-first": "被系统暂停，先同文件直接续播",
  "start-merged-standby-swap": "备用播放器预装好切完整文件",
  "start-merged-standby-fallback": "备用预装备不好，退回当前播放器切完整文件",
  "pending-merged-swap-armed": "完整文件拼好，等当前段播完再切",
  "pending-merged-swap-executed": "到段界，一次切完整文件",
  "pending-merged-swap-missed-executed": "错过段界，立刻切完整文件",
};

/** 旧版（5.1/5.2）手机本地音频的元数据 key。5.4 退回 5.0 做法：
 *  节目音频不再落盘存手机本地，打开空间时把旧版留在 IndexedDB
 *  files 库里的音频和这份元数据清掉（封面 covers 库保留，见
 *  v5.3 息屏不取封面）；之后播放只用手机内存里的临时副本。 */
const SPACE_LOCAL_META_KEY = "yg-space-local-meta-v1";
function openSpaceLocalDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // covers 库存封面（v5.3）：封面亮屏取一次存本地，息屏/锁屏
    // 只用本地封面。files 库是旧版存音频的地方，5.4 只用来清理
    // 旧文件，不再往里写音频。
    const req = indexedDB.open("yg-space-local-v1", 2);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (event.oldVersion < 1) db.createObjectStore("files");
      if (event.oldVersion < 2) db.createObjectStore("covers");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("idb open failed"));
  });
}
async function spaceLocalDelete(videoId: string): Promise<void> {
  const db = await openSpaceLocalDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").delete(videoId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("idb delete failed"));
    });
  } finally {
    db.close();
  }
}

/** 封面本地副本（v5.3 保留）：封面只在亮屏时取一次存进手机
 *  本地（covers 库）；播放界面和锁屏 artwork 都用本地 blob
 *  地址，息屏后不发取封面的网络请求。音频本身不落盘（5.4
 *  退回 5.0 内存副本），封面小图单独留着。 */
async function coverLocalGet(videoId: string): Promise<Blob | null> {
  const db = await openSpaceLocalDb();
  try {
    return await new Promise<Blob | null>((resolve, reject) => {
      const req = db.transaction("covers").objectStore("covers").get(videoId);
      req.onsuccess = () =>
        resolve(req.result instanceof Blob ? req.result : null);
      req.onerror = () => reject(req.error ?? new Error("idb get failed"));
    });
  } finally {
    db.close();
  }
}
async function coverLocalPut(videoId: string, blob: Blob): Promise<void> {
  const db = await openSpaceLocalDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("covers", "readwrite");
      tx.objectStore("covers").put(blob, videoId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("idb put failed"));
    });
  } finally {
    db.close();
  }
}
/** 旧版留在 IndexedDB files 库里的音频节目 id 清单（5.4 打开
 *  空间时清理旧版音频用，封面 covers 库不动）。 */
async function spaceLocalKeys(): Promise<string[]> {
  const db = await openSpaceLocalDb();
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const req = db.transaction("files").objectStore("files").getAllKeys();
      req.onsuccess = () =>
        resolve(
          (req.result as IDBValidKey[]).filter(
            (k): k is string => typeof k === "string",
          ),
        );
      req.onerror = () => reject(req.error ?? new Error("idb keys failed"));
    });
  } finally {
    db.close();
  }
}

function parseVideoId(input: string): string | null {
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

function fmt(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(r).padStart(2, "0")}`;
}

/** 毫秒时间戳显示为「今天 / 昨天 / 12月20日」，信息行用。 */
function fmtDayLabel(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const startOfDay = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round(
    (startOfDay(new Date()) - startOfDay(d)) / 86400000,
  );
  if (diffDays <= 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (diffDays === 2) return "前天";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 最近播放时间显示为「今天 14:30 / 昨天 09:05 / 12月20日 21:40」。 */
function fmtPlayedAt(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
  return `${fmtDayLabel(ms)} ${time}`;
}

/** 发布时间（unix 秒）显示为日期；0 表示不知道，不显示。 */
function fmtDate(published: number): string {
  if (!published) return "";
  const d = new Date(published * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 链接看起来像频道链接（/channel/UC…、/@handle、/c/名称、裸 @handle、裸频道 ID）。 */
function isChannelLike(input: string): boolean {
  const text = input.trim();
  if (/^UC[\w-]{22}$/.test(text)) return true;
  if (/^@[\w.-]{3,30}$/.test(text)) return true;
  return /youtube\.com\/(channel\/UC[\w-]{22}|@[\w.-]{3,30}|c\/[^/?&#\s]+|user\/[^/?&#\s]+)/.test(
    text,
  );
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2).replace(/\.?0+$/, "")} GB`;
}

function fmtSubCount(n: number): string {
  if (!n) return "";
  if (n >= 10000) return `订阅 ${(n / 10000).toFixed(1).replace(/\.0$/, "")} 万`;
  return `订阅 ${n}`;
}

/** 下载到手机（v5.8）：文件名/文件夹名清洗。节目名里常有 / : * ?
 *  等文件系统不许的字符，换成全角或空格；太长截断，免得保存面板
 *  或解压时出问题。空了就用兜底名。 */
function sanitizeFileName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 120)
    .trim();
  return cleaned || fallback;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (CRC32_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 打包下载到手机（v5.8）：在手机本地把多档整档音频打成一个
 *  zip，zip 里按听油管分类层级建文件夹（听油管/<分类>/<子分类>/
 *  <节目>.m4a），存到「文件」解压就得到一整套目录。音频本身
 *  已压缩，zip 用 store（不压缩）方式，只写目录结构；文件字节
 *  以 Blob 部件拼进 zip，不整份复制进内存数组（算 CRC 时逐档
 *  读一遍）。entries 的 path 用 / 分隔，文件夹条目以 / 结尾、
 *  blob 为空。 */
async function buildZipBlob(
  entries: { path: string; blob: Blob | null }[],
  onProgress?: (doneEntries: number, totalEntries: number, path: string) => void,
): Promise<Blob> {
  const encoder = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((Math.floor(now.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);
  const parts: BlobPart[] = [];
  const central: BlobPart[] = [];
  let offset = 0;
  let entryIndex = 0;
  for (const entry of entries) {
    entryIndex += 1;
    onProgress?.(entryIndex, entries.length, entry.path);
    const nameBytes = encoder.encode(entry.path);
    const isDir = entry.path.endsWith("/");
    const size = entry.blob?.size ?? 0;
    const crc = entry.blob
      ? crc32(new Uint8Array(await entry.blob.arrayBuffer()))
      : 0;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    // 标志位 bit 11：文件名是 UTF-8，中文分类/节目名解压不乱码。
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true); // store，不压缩
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    parts.push(local.buffer, nameBytes as BlobPart);
    if (entry.blob) parts.push(entry.blob);
    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, 0x02014b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(6, 20, true);
    header.setUint16(8, 0x0800, true);
    header.setUint16(10, 0, true);
    header.setUint16(12, dosTime, true);
    header.setUint16(14, dosDate, true);
    header.setUint32(16, crc, true);
    header.setUint32(20, size, true);
    header.setUint32(24, size, true);
    header.setUint16(28, nameBytes.length, true);
    // 外部属性：文件夹带目录位，解压工具照此建目录。
    header.setUint32(38, isDir ? 0x10 : 0, true);
    header.setUint32(42, offset, true);
    central.push(header.buffer, nameBytes as BlobPart);
    offset += 30 + nameBytes.length + size;
  }
  const centralSize = central.reduce(
    (sum, part) =>
      sum +
      (part instanceof ArrayBuffer
        ? part.byteLength
        : ArrayBuffer.isView(part)
          ? part.byteLength
          : 0),
    0,
  );
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], {
    type: "application/zip",
  });
}

/** 从 storyboard 帧拼图里裁出当前帧，得到一张独立图片。 */
function cropSheetFrame(
  sheetUrl: string,
  cropX: number,
  cropY: number,
  frameWidth: number,
  frameHeight: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = frameWidth;
        canvas.height = frameHeight;
        const ctx2d = canvas.getContext("2d");
        if (!ctx2d) {
          reject(new Error("no 2d context"));
          return;
        }
        ctx2d.drawImage(
          img,
          cropX,
          cropY,
          frameWidth,
          frameHeight,
          0,
          0,
          frameWidth,
          frameHeight,
        );
        resolve(canvas.toDataURL("image/jpeg", 0.92));
      } catch (err) {
        reject(err instanceof Error ? err : new Error("crop failed"));
      }
    };
    img.onerror = () => reject(new Error("sheet load failed"));
    img.src = sheetUrl;
  });
}

function PlayIcon({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M7 4.5v15c0 .8.9 1.3 1.6.9l12-7.5c.6-.4.6-1.4 0-1.8l-12-7.5C7.9 3.2 7 3.7 7 4.5z" />
    </svg>
  );
}
function PauseIcon({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5.5" y="4" width="4.5" height="16" rx="1.2" />
      <rect x="14" y="4" width="4.5" height="16" rx="1.2" />
    </svg>
  );
}
function DownloadIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3v11" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 20h16" />
    </svg>
  );
}
/** 完整音频下载图标：一个文件 + 向下箭头，和预下载的裸下载箭头区分。 */
function FileDownIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 2.5h8L19 7.5v14H6z" />
      <path d="M14 2.5v5h5" />
      <path d="M12.5 10v6" />
      <path d="M9.5 13.5l3 3 3-3" />
    </svg>
  );
}
function TrashIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 7h16" />
      <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      <path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}
function FolderIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M3 5.5A1.5 1.5 0 0 1 4.5 4h5l2 2.5h8A1.5 1.5 0 0 1 21 8v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-12z" />
    </svg>
  );
}
function CameraIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 8h3l2-2.5h6L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
      <circle cx="12" cy="13.5" r="3.5" />
    </svg>
  );
}
function GearIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87C2.63 9.08 2.68 9.34 2.86 9.48l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z" />
    </svg>
  );
}
function SparklesIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M11 3l1.7 4.8L17.5 9.5l-4.8 1.7L11 16l-1.7-4.8L4.5 9.5l4.8-1.7L11 3zM18.5 13.5l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9.9-2.4zM6 15.5l.7 1.9 1.9.7-1.9.7L6 20.7l-.7-1.9-1.9-.7 1.9-.7L6 15.5z" />
    </svg>
  );
}
function StarIcon({ filled }: { filled: boolean }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9L12 3.5z" />
    </svg>
  );
}

function ClockIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </svg>
  );
}
function ChatIcon({ size = 26 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M12 3C6.5 3 2 6.9 2 11.7c0 2.7 1.4 5.1 3.7 6.6-.2 1.2-.8 2.6-1.7 3.7 2-.2 3.9-1 5.3-2 .9.2 1.8.3 2.7.3 5.5 0 10-3.9 10-8.6S17.5 3 12 3z" />
    </svg>
  );
}
function SendIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M3.4 20.4 21.8 12 3.4 3.6l-.01 6.53L14 12 3.39 13.87z" />
    </svg>
  );
}
function CopyIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}
function ChevronDownIcon({ size = 22 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m5 9 7 7 7-7" />
    </svg>
  );
}

/** v6.6 一键拷贝：把文字拷到剪贴板。必须在用户点按钮的手势
 * 里调用（iOS 只认手势内的拷贝）。先用 navigator.clipboard，
 * 不可用/被拒时退回隐藏文本框 + execCommand；两种都失败返回
 * false，界面如实提示并留手动拷贝路径，绝不假报拷贝成功。 */
function copyTextToClipboard(text: string): Promise<boolean> {
  const fallback = (): boolean => {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.readOnly = true;
      ta.style.position = "fixed";
      ta.style.top = "0";
      ta.style.left = "0";
      ta.style.opacity = "0";
      ta.style.fontSize = "16px";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  };
  try {
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).then(
        () => true,
        () => fallback(),
      );
    }
  } catch {
    return Promise.resolve(fallback());
  }
  return Promise.resolve(fallback());
}

/** v6.7 点「发聊天息屏听/统一发聊天息屏听」那一下自动拷贝的
 * 指令文字（用户定，剪短精简）：只保留最必要的四样——把备好
 * 的节目发到这个聊天、文件位置、节目清单（节目名+视频 ID）、
 * 逐档先发节目名再发附件。详细流程、平台限制、备文件办法
 * （核对非空、没备好等/自己备、不删服务端整档、不拼大文件
 * 不打包不总结、备不出来如实报）全部放在「?」帮助里，不要
 * 再把说明加回拷贝文字。 */
function buildAutoCopyInstruction(
  programs: { videoId: string; title: string }[],
): string {
  const lines = programs.map(
    (p, idx) => `${idx + 1}. 「${p.title}」（视频 ID：${p.videoId}）`,
  );
  return [
    "把听油管备好的节目发到这个聊天。",
    "文件位置：~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/",
    "逐档先发节目名，再发附件。",
    ...lines,
  ].join("\n");
}

/** v6.8 点「做分享链接」那一下自动拷贝的指令文字（用户定，
 * 和发聊天同一套办法）：空间本身生成不了公开 https 链接
 * （v5.7 实测：blobs 地址是 hatch-spaces:// 内部协议，空间
 * 外打不开），所以点按钮只是自动拷贝这段精简指令、后台备
 * 好 .m4a 文件，用户回 Muse 聊天室粘贴发送，当前聊天的
 * Muse 把备好的音频传到 Muse 文件存储生成分享链接发回
 * 聊天，并说明链接谁拿到谁能打开、会过期。拷贝文字同样只
 * 保留最必要的几样，详细流程放「?」帮助，不要把说明加回
 * 拷贝文字。 */
function buildShareLinkCopyInstruction(target: {
  videoId: string;
  title: string;
}): string {
  return [
    "把听油管备好的节目做成分享链接发给我。",
    "文件位置：~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/",
    "上传到 Muse 文件存储生成分享链接，链接和节目名一起发，说明谁拿到链接谁能打开、链接会过期。",
    `1. 「${target.title}」（视频 ID：${target.videoId}）`,
  ].join("\n");
}

export function App() {
  const queryClient = useQueryClient();
  const recentsQuery = useQuery({
    queryKey: ["recents"],
    queryFn: () => api.getRecents({}),
  });
  const recents = recentsQuery.data?.recents ?? [];
  const libraryQuery = useQuery({
    queryKey: ["library"],
    queryFn: () => api.getLibrary({}),
  });
  // 云端后台下载队列：关掉空间也继续下，重开靠它看百分比进度。
  // 有正在下载的任务时每 5 秒刷新一次，没有时不轮询。
  const downloadJobsQuery = useQuery({
    queryKey: ["downloadJobs"],
    queryFn: () => api.getDownloadJobs({}),
    refetchInterval: (query) =>
      (query.state.data?.activeCount ?? 0) > 0 ? 5000 : false,
  });
  const downloadJobs: DownloadJob[] = downloadJobsQuery.data?.jobs ?? [];
  const activeDownloadJobs = downloadJobs.filter(
    (j) => j.status === "queued" || j.status === "running",
  );
  const favPrograms: FavProgram[] = libraryQuery.data?.favoritePrograms ?? [];
  const categories: Category[] = libraryQuery.data?.categories ?? [];
  const favChannels: FavChannel[] = libraryQuery.data?.favoriteChannels ?? [];
  const recentPlayedCount = libraryQuery.data?.recentPlayedCount ?? 0;
  const aiRecommend = libraryQuery.data?.aiRecommend ?? null;

  const [view, setView] = useState<View>("input");
  const [categoryView, setCategoryView] = useState<number | null>(null);
  // 最近播放：真实播放过的节目，按最近一次播放时间从新到旧。
  const recentPlayedQuery = useQuery({
    queryKey: ["recentPlayed"],
    queryFn: () => api.getRecentPlayed({}),
    enabled: view === "recent",
  });
  const recentPrograms: RecentProgram[] =
    recentPlayedQuery.data?.programs ?? [];
  // 音频文件空间管理：已有音频文件的节目，按音频总大小从大到小。
  // 有后台下载任务时每 5 秒刷新，大小/百分比跟着涨。
  const audioFilesQuery = useQuery({
    queryKey: ["audioFiles"],
    queryFn: () => api.getAudioFiles({}),
    enabled: view === "audioFiles",
    refetchInterval: () => (activeDownloadJobs.length > 0 ? 5000 : false),
  });
  const audioFileItems: AudioFileItem[] = audioFilesQuery.data?.items ?? [];
  const [showSettings, setShowSettings] = useState(false);
  const [cacheLimitText, setCacheLimitText] = useState("");
  const [programLimitText, setProgramLimitText] = useState("");
  // 允许 AI 推荐：默认勾选（开启），打开设置时以服务端存的值为准。
  const [aiRecommendChecked, setAiRecommendChecked] = useState(true);
  // 推荐条件：用户描述想让 AI 推荐什么样的节目/频道，空着则按收藏与习惯推。
  const [aiCriteriaText, setAiCriteriaText] = useState("");
  const aiCriteriaDirtyRef = useRef(false);
  const [settingsNote, setSettingsNote] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const [linkFavNote, setLinkFavNote] = useState("");
  const [playerReturn, setPlayerReturn] = useState<PlayerReturn>("input");
  const [selectedChannel, setSelectedChannel] =
    useState<SelectedChannel | null>(null);
  // 导航恢复完成标记（v6.2）：恢复前不把初始首页状态写进导航
  // 存档盖掉上次位置；恢复完（或确定不用恢复）才开始每次变化都存。
  const [navRestored, setNavRestored] = useState(false);
  const navRestoredRef = useRef(false);
  const navRestoreAttemptedRef = useRef(false);
  const [channelSort, setChannelSort] = useState<"newest" | "oldest">("newest");
  const [favNote, setFavNote] = useState("");
  const [listNote, setListNote] = useState("");
  // 发到聊天息屏听（v5.7，取代 v5.5/v5.6 外部播放器路线：
  // 平台拿不到 https 直链、跳转也被 WebView 拦，实测走不通）：
  // 点按钮经聊天气泡机制给 Muse 发请求，Muse 把整档音频作
  // 为聊天附件发回，用户点附件用 Muse 原生播放器息屏听。
  // chatAudioBusyId 是正在发送请求的节目。
  const [chatAudioBusyId, setChatAudioBusyId] = useState<string | null>(null);
  // 做分享链接（v6.8）：空间生成不了公开 https 链接，点按钮
  // 自动拷贝指令+后台备文件，回聊天室粘贴让 Muse 生成链接。
  // shareBusyId 是正在发送请求的节目。
  const [shareBusyId, setShareBusyId] = useState<string | null>(null);
  // 下载到手机（v5.8，用户定一键下载到手机本地存储）：iPhone
  // 网页视图不能直接写手机文件夹、不能自动建目录、没有安卓式
  // 默认下载目录，存到「文件」只能走系统保存/分享面板由用户选
  // 位置。所以点「下载到手机」先准备整档文件，再弹系统面板，
  // 界面同时写明建议路径（文件 > 下载 > 听油管 > 分类层级）。
  // phoneDownloadBusy 是正在准备的说明（空 = 没在准备）；
  // phoneSaveReady 是已备好、等用户点「选保存位置」的文件
  // （准备花的时间长、手势过期时系统面板弹不出来，就原地留
  // 按钮再点一次，不重新准备）。
  const [phoneDownloadBusy, setPhoneDownloadBusy] = useState<string | null>(
    null,
  );
  const [phoneSaveReady, setPhoneSaveReady] = useState<{
    file: File;
    suggestedPath: string;
    isZip: boolean;
  } | null>(null);
  // 下载进度面板（v6.1）：统一/打包/单档下载都往这里写当前
  // 在下哪一档、该档百分比、已取到手机多少、总进度百分比；
  // 保存面板点完保存后也在这里提示完成（系统不给网页写入
  // 进度，如实写状态），点「知道了」关掉。
  const [phoneDownloadProgress, setPhoneDownloadProgress] =
    useState<PhoneDownloadProgress | null>(null);
  const phoneDownloadCancelRef = useRef(false);
  const phoneDownloadAbortRef = useRef<AbortController | null>(null);
  // 打包整个分类/全部收藏时先确认一次（档数多、要云端逐档拼
  // 整档），记下确认的是哪一包，换了选择就重新确认。
  const [confirmPackKey, setConfirmPackKey] = useState("");
  const [channelSearchText, setChannelSearchText] = useState("");
  const [channelCandidates, setChannelCandidates] = useState<
    ApiResponse<typeof api, "searchChannels">["channels"]
  >([]);
  const [url, setUrl] = useState(DEFAULT_URL);
  const [focused, setFocused] = useState(false);
  const [program, setProgram] = useState<Program | null>(null);
  const [status, setStatusState] = useState("");
  const statusRef = useRef("");
  const setStatus = useCallback((next: string) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [currentSeg, setCurrentSeg] = useState(0);
  const [position, setPosition] = useState(0);
  // 正在取的段 / 取不到正在后台持续重试的段（可同时多段：下一段和
  // 下下段并行预取，缺一段不挡后面一段备好、播到段口能先跳过去）。
  const [preparingSet, setPreparingSet] = useState<Set<number>>(new Set());
  const [retryingSet, setRetryingSet] = useState<Set<number>>(new Set());
  // 当前段还没取到、正在等它（播放键显示暂停图形，点它可暂停等待）。
  const [waitingSeg, setWaitingSeg] = useState<number | null>(null);
  const waitingSegRef = useRef<number | null>(null);
  // 上次段间切换停顿（毫秒，段尾 ended 到下一段 playing），显示在
  // 分段标题旁，让无缝衔接的效果看得见、量得到。
  const [lastSwitchGapMs, setLastSwitchGapMs] = useState<number | null>(null);
  // 整档无缝播放（v3.8，v3.9 拼好删片段）：全部分段下齐后拼成一个连续文件单文件
  // 播放，段间没有切换、没有每段解码开头的 priming 静默。
  const [mergedMode, setMergedMode] = useState(false);
  // 手机本地增量拼接进度（v4.7）：已下载到手机并拼到连续数据
  // 尾部的段数/拼到哪一秒，界面显示「本地拼接连续播放」用；
  // mergedPartialThroughSec 是当前播放器里那份连续文件拼到的
  // 位置（还没拼满整档时非空，拼满/云端整档时为空）。
  const [assembledInfo, setAssembledInfo] = useState<{
    videoId: string;
    throughIndex: number;
    total: number;
    throughSec: number;
  } | null>(null);
  const [mergedPartialThroughSec, setMergedPartialThroughSec] =
    useState<number | null>(null);
  // 完整文件备到手机内存（v5.0，5.4 退回此做法）：已拼整档点
  // 播放先播云端整档出声，同时后台把完整文件整份取到手机内存，
  // 备好后亮屏时一次切到内存文件（息屏正在播不打断，停住/亮
  // 屏时切），之后息屏播放不靠网络；不落盘存手机本地存储，
  // 换节目/听完/退出空间释放。mergedLocalState 是备文件进度
  // （界面显示用），mergedPlayingLocal 是当前播的是不是内存文件。
  const [mergedLocalState, setMergedLocalState] = useState<{
    videoId: string;
    phase: "fetching" | "ready" | "failed";
    percent: number | null;
    loadedBytes: number;
  } | null>(null);
  const [mergedPlayingLocal, setMergedPlayingLocal] = useState(false);
  void preparingSet; void retryingSet; void lastSwitchGapMs; void mergedPartialThroughSec;
  // 设置里「播放诊断」列表（打开设置时从手机本地读）。
  const [stallEventsView, setStallEventsView] = useState<StallEventView[]>(
    [],
  );
  // 播放诊断里的最近页面错误与异常重载标记（v6.2，打开设置时读）。
  const [lastErrorView, setLastErrorView] = useState<{
    message: string;
    at: number;
    view: string;
    positionSec: number;
  } | null>(null);
  const [abnormalReloadView, setAbnormalReloadView] = useState<{
    at: number;
    fromView: string;
    detail: string;
  } | null>(null);
  // 上次点播到出声的耗时（毫秒），缓存命中应接近即时。
  const [lastStartMs, setLastStartMs] = useState<number | null>(null);
  const playStartedAtRef = useRef<number | null>(null);
  const [readySet, setReadySetState] = useState<Set<number>>(new Set());
  const readySetRef = useRef<Set<number>>(new Set());
  const setReadySet = useCallback(
    (next: Set<number> | ((prev: Set<number>) => Set<number>)) => {
      const value =
        typeof next === "function" ? next(readySetRef.current) : next;
      readySetRef.current = value;
      setReadySetState(value);
    },
    [],
  );
  const [dragValue, setDragValue] = useState<number | null>(null);
  const [captured, setCaptured] = useState<CapturedFrame | null>(null);
  // 当前节目的本地封面 blob 地址（v5.3）：有它播放界面/锁屏都
  // 用本地图，息屏不取云端封面。
  const [localCover, setLocalCover] = useState<{
    videoId: string;
    url: string;
  } | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [captureNote, setCaptureNote] = useState("");
  const [showHelp, setShowHelp] = useState(false);
  // 节目清单多选（节目收藏当前显示的列表）与频道节目多选
  const [selectedPrograms, setSelectedPrograms] = useState<Set<string>>(new Set());
  const [selectedChannelPrograms, setSelectedChannelPrograms] = useState<Set<string>>(
    new Set(),
  );
  // 音频文件空间管理多选与清除确认。
  const [selectedAudioFiles, setSelectedAudioFiles] = useState<Set<string>>(
    new Set(),
  );
  const [confirmClearAudio, setConfirmClearAudio] = useState(false);
  const [audioNote, setAudioNote] = useState("");
  const [showAddChooser, setShowAddChooser] = useState(false);
  const [showMovePanel, setShowMovePanel] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showNewCategory, setShowNewCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [showRenameCategory, setShowRenameCategory] = useState(false);
  const [renameCategoryName, setRenameCategoryName] = useState("");
  const [confirmDeleteCategory, setConfirmDeleteCategory] = useState(false);
  // 「删除节目」两步确认（v6.3）：记下第一次点时勾选的节目
  // 集合，勾选变了确认作废、要重新点一次看提示，不会误删新
  // 勾选的节目。空字符串 = 还没点第一下。
  const [confirmDeleteProgramsKey, setConfirmDeleteProgramsKey] =
    useState("");
  const [showMoveCategory, setShowMoveCategory] = useState(false);
  // 频道文件夹上方四个按钮的面板（v6.2）：频道改名/移动分类/
  // 删除分类；移动节目复用 showAddChooser（选放进哪个分类）。
  const [showRenameChannel, setShowRenameChannel] = useState(false);
  const [renameChannelName, setRenameChannelName] = useState("");
  const [showMoveChannel, setShowMoveChannel] = useState(false);
  const [confirmDeleteChannel, setConfirmDeleteChannel] = useState(false);
  const [downloading, setDownloading] = useState<DownloadState | null>(null);
  const playProgramRef = useRef<
    | ((
        videoId: string,
        opts: {
          goPlayer: boolean;
          returnView: PlayerReturn;
          queueIds?: string[];
          queueIndex?: number;
          channelFiling?: ChannelFiling;
          startAtSec?: number;
          autoplay?: boolean;
          restored?: boolean;
        },
      ) => Promise<void>)
    | null
  >(null);
  const [queueInfo, setQueueInfo] = useState<{ index: number; total: number } | null>(
    null,
  );

  // 双播放器交替（v3.6 无缝段间衔接）：一个正在播，另一个提前装好
  // 下一段并 preload=auto 预加载到可立即播放；段尾直接对备用播放器
  // play() 切换，不在切换时换 src 重新取流/解码。两个都是普通
  // <audio> 元素，息屏/锁屏播放与单播放器时一致（WebAudio 息屏会被
  // iOS 挂起，不用）。
  const audioRefs = useRef<(HTMLAudioElement | null)[]>([null, null]);
  const activeAudioRef = useRef(0);
  const activeAudio = useCallback(
    () => audioRefs.current[activeAudioRef.current] ?? null,
    [],
  );
  const standbyAudio = useCallback(
    () => audioRefs.current[1 - activeAudioRef.current] ?? null,
    [],
  );
  // 备用播放器里装的是第几段（-1 = 没装），和它的地址。
  const standbySegRef = useRef(-1);
  const standbyUrlRef = useRef("");
  // 段间切换计时：段尾时刻与目标段，下一段 playing 时算停顿。
  const switchStartedRef = useRef<{ to: number; at: number } | null>(null);
  // 每段第一次取失败的时刻，播到段口判断要不要立刻跳到已备好的下一段。
  const segmentRetrySinceRef = useRef(new Map<number, number>());
  // 确定性失败（没有这一段等）的段，不再持续重试。
  const segmentPermanentRef = useRef(new Set<number>());
  // 等当前段等到放弃/暂停等待时记下位置，后台重试取到后自动续播。
  const stalledRef = useRef<{
    videoId: string;
    index: number;
    offsetSec: number;
  } | null>(null);
  const loadSegmentRef = useRef<
    | ((
        index: number,
        offsetSec: number,
        autoplay: boolean,
        opts?: {
          allowSkip?: boolean;
          statusMessage?: string;
          bypassMerged?: boolean;
        },
      ) => Promise<void>)
    | null
  >(null);
  // 界面顺手推进云端下载队列的循环只跑一条。
  const queueAdvanceLoopRef = useRef(false);
  const programRef = useRef<Program | null>(null);
  const currentSegRef = useRef(0);
  const segUrlsRef = useRef(new Map<number, string>());
  const inflightRef = useRef(new Map<number, Promise<string | null>>());
  const wantPlayRef = useRef(false);
  const loadTokenRef = useRef(0);
  // 本地封面 object URL 缓存与正在取的封面（v5.3），一档一份。
  const coverObjectUrlsRef = useRef(new Map<string, string>());
  const coverFetchRef = useRef(new Set<string>());
  /** 封面随音频存本地（v5.3，用户定息屏不要封面）：先查手机
   *  本地 covers 库，有就直接用；没有且页面亮屏时才取云端封面
   *  一次存进本地。息屏（hidden）绝不发取封面请求——连播换档、
   *  后台解析回来都走这里，息屏就跳过，亮屏/下次点播再补。
   *  全程不 await 挡播放，取不到不影响出声。返回本地 blob 地址。 */
  const ensureLocalCover = useCallback(
    async (videoId: string, coverUrl: string): Promise<string> => {
      const cached = coverObjectUrlsRef.current.get(videoId);
      if (cached) {
        setLocalCover((prev) =>
          prev?.videoId === videoId && prev.url === cached
            ? prev
            : { videoId, url: cached },
        );
        return cached;
      }
      if (coverFetchRef.current.has(videoId)) return "";
      coverFetchRef.current.add(videoId);
      try {
        let blob = await coverLocalGet(videoId).catch(() => null);
        if (!blob || blob.size === 0) {
          if (!coverUrl || document.visibilityState !== "visible") {
            return "";
          }
          const res = await fetch(coverUrl, { cache: "no-store" }).catch(
            () => null,
          );
          if (!res || !res.ok) return "";
          const type = res.headers.get("content-type") ?? "";
          if (!type.startsWith("image/")) return "";
          blob = await res.blob().catch(() => null);
          if (!blob || blob.size === 0 || blob.size > 5_000_000) return "";
          await coverLocalPut(videoId, blob).catch(() => undefined);
        }
        const url = URL.createObjectURL(blob);
        coverObjectUrlsRef.current.set(videoId, url);
        if (programRef.current?.videoId === videoId) {
          setLocalCover({ videoId, url });
          // 锁屏封面只设本地地址：播放前/亮屏备好，息屏后系统
          // 显示锁屏也不用向云端取图。
          if ("mediaSession" in navigator) {
            const prog = programRef.current;
            navigator.mediaSession.metadata = new MediaMetadata({
              title: prog.title,
              artist: prog.author || "听油管",
              artwork: [{ src: url, sizes: "1280x720", type: blob.type || "image/jpeg" }],
            });
          }
        }
        return url;
      } finally {
        coverFetchRef.current.delete(videoId);
      }
    },
    [],
  );
  const ensureLocalCoverRef = useRef(ensureLocalCover);
  ensureLocalCoverRef.current = ensureLocalCover;
  // 每次点播一档节目递增：解析请求挂住被看门狗放弃、或用户已改点
  // 别的节目时，旧解析回来不能覆盖新节目。
  const playTokenRef = useRef(0);
  // audio 元素里实际装的是第几段（取段最终失败时当前段号已切过去、
  // 但声音还停在上一段，点播放要靠这个判断重新取当前段）。
  const loadedSegRef = useRef(-1);
  // 正在预取的链（节目+起始段），避免 timeupdate 反复排队同一条链。
  const prefetchChainRef = useRef(new Set<string>());
  // 当前段声音文件加载出错的自动重取次数（段号+次数）。
  const audioErrorRetryRef = useRef<{ seg: number; count: number }>({
    seg: -1,
    count: 0,
  });
  const viewRef = useRef<View>("input");
  viewRef.current = view;
  // 连续播放队列：选中的节目按清单顺序一档接一档播。returnView/
  // channelId 记队列是从哪个列表开始的（频道文件夹里连续播放，
  // 下一档也自动归类、播放页返回频道列表）。
  const queueRef = useRef<{
    ids: string[];
    index: number;
    returnView?: PlayerReturn;
    channelId?: string;
  } | null>(null);
  const downloadCancelRef = useRef(false);
  // 本次点预下载的节目（批量时停止按钮要把这几档的后台任务都停掉）。
  const downloadTargetsRef = useRef<string[]>([]);
  const positionRef = useRef(0);
  const playerReturnRef = useRef<PlayerReturn>("input");
  playerReturnRef.current = playerReturn;
  const categoryViewRef = useRef<number | null>(null);
  categoryViewRef.current = categoryView;
  const selectedChannelRef = useRef<SelectedChannel | null>(null);
  selectedChannelRef.current = selectedChannel;
  const lastSessionSaveRef = useRef(0);
  const restoreAttemptedRef = useRef(false);
  // 备用播放器里下一段的准备状态（v3.7）：iOS 对 preload 基本不
  // 真正下载，段尾 play() 才开始取流，所以把下一段音频文件提前
  // 真正下载到手机内存（blob），段尾直接播本地文件才不断。
  const standbyPrepRef = useRef<{
    videoId: string;
    index: number;
    sourceUrl: string;
    objectUrl: string;
    blobReady: boolean;
  } | null>(null);
  const standbyFetchSeqRef = useRef(0);
  // 每个播放器槽里装的本地 blob 地址，用完及时释放，免得大段音频
  // 常驻内存把页面顶到被 iOS 回收。
  const blobUrlBySlotRef = useRef<(string | null)[]>([null, null]);
  // 每个槽里的本地片段副本是哪档节目的（v4.6）：播放结束/切换/
  // 退出时按节目清理本地副本，不误伤正在播的另一档。
  const blobVideoIdBySlotRef = useRef<(string | null)[]>([null, null]);
  const revokeSlotBlob = useCallback((slot: number) => {
    const url = blobUrlBySlotRef.current[slot];
    if (url) {
      URL.revokeObjectURL(url);
      blobUrlBySlotRef.current[slot] = null;
    }
    blobVideoIdBySlotRef.current[slot] = null;
  }, []);
  // 段尾提前切换定时器（段尾前几十毫秒切到已备好的下一段，
  // 不等 ended 事件再 play 的那点延迟）。
  const switchTimerRef = useRef<{
    fromSeg: number;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const clearSwitchTimer = useCallback(() => {
    if (switchTimerRef.current) {
      clearTimeout(switchTimerRef.current.timer);
      switchTimerRef.current = null;
    }
  }, []);
  const onEndedRef = useRef<((slot: number) => void) | null>(null);
  // 整档无缝播放状态（v3.8）：mergedRef 非空表示当前节目正以单
  // 文件连续播放（url 是服务端整档地址或手机本地拼的 blob 地址，
  // local 区分）。实测段间卡顿的编码原因是每段单独解码时段首
  // 约 22 毫秒 priming 静默（HE-AAC 解码器延迟），再叠加 iOS
  // 切换播放器的启动延迟；双播放器提前切换只能补后者。单文件
  // 连续解码段口最大静默 6 个采样，且仍是普通 <audio> 元素，
  // 息屏/锁屏播放不受影响（WebAudio 息屏会被 iOS 挂起，不用）。
  const mergedRef = useRef<{
    videoId: string;
    url: string;
    local: boolean;
    // v4.7 手机本地增量拼接：当前播的是本地已拼好的连续数据
    // （还没拼满整档）时，记这份连续文件拼到的秒数；拼满整档
    // 或云端完整文件时不设。播到这个位置附近要换更长的连续
    // 文件或退回等下一段，不能当整档提前 ended 续播同一份。
    partialThroughSec?: number;
  } | null>(null);
  // 待切换到完整文件（v4.8，用户定，修息屏静音前进）：声音
  // 片段全部下载好并拼接成完整文件后，不马上在当前段中间换
  // 文件——Koji 年终复盘⑤息屏播时完整文件拼好后立刻切过去，
  // iPhone 播放器时钟照走却没声音，看门狗只看时间前进以为正
  // 常。现在等当前声音片段自然播完（到段界），再一次切换到
  // 云端大文件、从当前播放时间点继续，后面不再换文件。等待
  // 期间后台把云端完整文件整份取到手机备好（localUrl），段
  // 界切换不用等网络取流/定位，马上接着播；取不到就段界直
  // 接切云端地址。localOwned 表示 localUrl 是这条待切换取回
  // 的 blob、取消等待时要释放；本地拼好的完整文件地址归拼
  // 接/本地整份管理，不在这里释放。暂停/等段时没有正在播的
  // 当前段，不走等待、立刻切（暂停状态切过去也不出声）。
  const pendingMergedSwapRef = useRef<{
    videoId: string;
    cloudUrl: string;
    localUrl: string | null;
    localOwned: boolean;
    boundarySec: number;
    fromSegIndex: number;
  } | null>(null);
  const clearPendingMergedSwap = useCallback((videoId?: string) => {
    const pending = pendingMergedSwapRef.current;
    if (!pending) return;
    if (videoId && pending.videoId !== videoId) return;
    if (pending.localOwned && pending.localUrl) {
      URL.revokeObjectURL(pending.localUrl);
    }
    pendingMergedSwapRef.current = null;
  }, []);
  /** 位置所在段的段界（当前段播完的时刻，v4.8 待切换用）。 */
  const segmentBoundaryAfter = useCallback(
    (prog: Program, pos: number) => {
      const index = prog.segments.findIndex(
        (s) => pos < s.startSec + s.durationSec - 0.05,
      );
      const segIndex = index === -1 ? prog.segments.length - 1 : index;
      const seg = prog.segments[segIndex];
      if (!seg) return null;
      return {
        index: segIndex,
        boundarySec: Math.min(
          seg.startSec + seg.durationSec,
          prog.durationSec,
        ),
      };
    },
    [],
  );
  /** 拖动定位/错过段界后，把待切换的段界重排到新位置所在段
   *  的段尾（v4.8）：息屏时定时器被系统推迟、错过原段界也
   *  不在段中间硬切，等下一段播完再切。 */
  const rearmPendingBoundary = useCallback(
    (pos: number) => {
      const pending = pendingMergedSwapRef.current;
      const prog = programRef.current;
      if (!pending || !prog || pending.videoId !== prog.videoId) {
        return false;
      }
      const next = segmentBoundaryAfter(prog, pos);
      if (!next || next.boundarySec <= pos + 0.05) return false;
      if (Math.abs(next.boundarySec - pending.boundarySec) < 0.05) {
        return false;
      }
      pending.boundarySec = next.boundarySec;
      pending.fromSegIndex = next.index;
      return true;
    },
    [segmentBoundaryAfter],
  );
  // 息屏期间做过换文件/重装类动作的标记（v4.8）：这类动作
  // 正是息屏静音前进的嫌疑（时钟走、没声音，JS 测不到真声
  // 音输出）。记下来，亮屏回来时强制重装当前文件、从当前位
  // 置续播并验证一次；用户已暂停就不自动出声、标记作废。
  const hiddenSwitchRiskRef = useRef<{
    videoId: string;
    kind: string;
    at: number;
  } | null>(null);
  const markHiddenSwitchRisk = useCallback((kind: string) => {
    if (document.visibilityState !== "hidden") return;
    const videoId = programRef.current?.videoId;
    if (!videoId || !wantPlayRef.current) return;
    hiddenSwitchRiskRef.current = { videoId, kind, at: Date.now() };
  }, []);
  /** 输出静音检查（v4.8）：播放器被 muted 或 volume 被压到
   *  0 时时钟照走却没声音，看门狗以前只看时间前进测不出来。
   *  发现异常立刻改回不静音/音量 1（这不是重装，息屏也能
   *  做），返回是否发现过异常。 */
  const ensureAudibleOutput = useCallback(
    (audio: HTMLAudioElement | null): boolean => {
      if (!audio) return false;
      const abnormal = audio.muted || audio.volume <= 0.01;
      if (audio.muted) audio.muted = false;
      if (audio.volume <= 0.01) {
        try {
          audio.volume = 1;
        } catch {
          // iOS 上 volume 可能改不动，muted 已改回就不挡播放
        }
      }
      return abnormal;
    },
    [],
  );
  /** 备用播放器预装切换（v4.9，修息屏停播+亮屏位置变 0%）：
   *  以前切完整文件/整档重装/亮屏验证都是在正在出声的当前
   *  播放器上换 src 或 load() 再定位 play()。息屏时这一下
   *  play() 可能挂住/被拒、重试定时器又被系统推迟，声音就
   *  停到亮屏才恢复；重装期间文件位置回到 0，界面位置也
   *  被写成 0（见 onTimeUpdate 的位置保持）。现在新文件先
   *  装进备用播放器、定位到目标位置备好，当前播放器照常出
   *  声，备好后一次切换过去 play()（和段尾切备用段同一条
   *  已验证的路），之后不再换文件。备不好（超时/出错/期间
   *  已换节目或用户暂停）返回 null，调用方退回原来的当前
   *  播放器换源路，不假死。getPosSec 在切换前再取一次，
   *  准备期间当前声音继续播、位置前进，切换位置跟着走。 */
  const prepareStandbySwap = useCallback(
    async (
      url: string,
      getPosSec: () => number,
      opts?: {
        expectedDurationSec?: number;
        timeoutMs?: number;
        isStillValid?: () => boolean;
      },
    ): Promise<HTMLAudioElement | null> => {
      const slot = 1 - activeAudioRef.current;
      const standby = audioRefs.current[slot];
      if (!standby || !url) return null;
      const stillValid = () =>
        activeAudioRef.current !== slot &&
        (opts?.isStillValid ? opts.isStillValid() : true);
      // 备用播放器改装新文件：原来备的下一段作废，正在取的
      // 备用段下载回来也不能再盖掉它。
      standbyFetchSeqRef.current += 1;
      standbyPrepRef.current = null;
      standbySegRef.current = -1;
      standbyUrlRef.current = "";
      ensureAudibleOutput(standby);
      standby.playbackRate = 1;
      standby.preload = "auto";
      if (!standby.paused) standby.pause();
      revokeSlotBlob(slot);
      if (standby.src !== url) {
        standby.src = url;
      } else if (standby.readyState === 0 && !standby.error) {
        try {
          standby.load();
        } catch {
          // 装载失败下面按 readyState 判定退回旧路
        }
      }
      const waitFor = (events: string[], ms: number) =>
        new Promise<void>((resolve) => {
          let done = false;
          const once = () => {
            if (done) return;
            done = true;
            for (const name of events) {
              standby.removeEventListener(name, once);
            }
            resolve();
          };
          for (const name of events) {
            standby.addEventListener(name, once);
          }
          setTimeout(once, ms);
        });
      if (standby.readyState < 1 && !standby.error) {
        await waitFor(
          ["loadedmetadata", "canplay", "error"],
          opts?.timeoutMs ?? 3_500,
        );
      }
      if (!stillValid() || standby.error || standby.readyState < 1) {
        return null;
      }
      const seekStandby = async (pos: number) => {
        const expected = opts?.expectedDurationSec ?? 0;
        const durationOk =
          Number.isFinite(standby.duration) &&
          standby.duration > expected * 0.8;
        const target = Math.max(
          0,
          durationOk
            ? Math.min(pos, Math.max(0, standby.duration - 0.3))
            : pos,
        );
        if (Math.abs(standby.currentTime - target) <= 0.3) return;
        try {
          standby.currentTime = target;
        } catch {
          return;
        }
        await waitFor(["seeked", "canplay", "error"], 1_200);
      };
      await seekStandby(getPosSec());
      if (!stillValid() || standby.error) return null;
      // 准备期间当前声音还在播、位置已前进：切换前把备用播
      // 放器再对齐到最新位置，不重复播刚听过的一截。
      const latest = getPosSec();
      if (Math.abs(standby.currentTime - latest) > 0.6) {
        await seekStandby(latest);
      }
      if (!stillValid() || standby.error || standby.readyState < 1) {
        return null;
      }
      return standby;
    },
    [ensureAudibleOutput, revokeSlotBlob],
  );
  /** 把已预装好的备用播放器换成当前播放器（v4.9）：旧播放
   *  器暂停，它装的本地片段副本释放（新文件已是来源）；旧
   *  副本正是新文件本身（分段亮屏重装同一文件）时登记转
   *  到新槽，不撤销正在播的地址。调用方随后对新播放器
   *  play() 并带超时验证。 */
  const swapToPreparedStandby = useCallback(
    (standby: HTMLAudioElement): boolean => {
      const oldSlot = activeAudioRef.current;
      const newSlot = 1 - oldSlot;
      if (audioRefs.current[newSlot] !== standby) return false;
      const old = audioRefs.current[oldSlot];
      activeAudioRef.current = newSlot;
      ensureAudibleOutput(standby);
      standby.playbackRate = 1;
      if (old && old !== standby && !old.paused) old.pause();
      const oldBlob = blobUrlBySlotRef.current[oldSlot];
      if (oldBlob && oldBlob === standby.src) {
        blobUrlBySlotRef.current[newSlot] = oldBlob;
        blobVideoIdBySlotRef.current[newSlot] =
          blobVideoIdBySlotRef.current[oldSlot] ?? null;
        blobUrlBySlotRef.current[oldSlot] = null;
        blobVideoIdBySlotRef.current[oldSlot] = null;
      } else {
        revokeSlotBlob(oldSlot);
      }
      return true;
    },
    [ensureAudibleOutput, revokeSlotBlob],
  );
  // 手机本地增量拼接状态（v4.7，用户定）：从云端下载一段就
  // 拼到前面数据结尾，手机内存里存放连续连贯的声音数据，不
  // 再一段一段处理；正在播放的是前面时间点，拼接的是后面时
  // 间点。parts 是已下载片段的 Blob（按段序连续从第 0 段拼
  // 起），每拼一段就用全部 parts 重组一份连续 Blob 并生成新
  // 地址——iOS 播放器不能对正在播放的 blob 无缝追加数据
  // （HTMLAudioElement 没有追加接口，MSE 在 iPhone 上不可靠
  // 靠），所以用最接近的办法：拼好的连续段在当前位置切入播
  // 放，赶在拼接到头之前换上更长的连续文件，段与段的交界在
  // 连续文件内部、播放不因分段交界停。只保留当前一档的拼
  // 接数据，换节目/清除/源变化时释放，不累积占内存。
  const assemblyRef = useRef<{
    videoId: string;
    generation: number;
    parts: Blob[];
    throughIndex: number;
    throughSec: number;
    url: string;
    urls: Set<string>;
    running: boolean;
  } | null>(null);
  const startAssemblyRef = useRef<((videoId: string) => void) | null>(
    null,
  );
  const maybeSwitchAssembledRef = useRef<
    ((targetPos?: number, autoplayOverride?: boolean) => boolean) | null
  >(null);
  /** 释放本地增量拼接数据（换节目/清除音频/源节目变化/云端
   *  已拼整档清理时）：撤销全部拼接地址、丢掉片段 Blob。正在
   *  播这份拼接文件时调用方须先停播/换源。 */
  const clearAssembly = useCallback((videoId?: string) => {
    const assembly = assemblyRef.current;
    if (!assembly) return;
    if (videoId && assembly.videoId !== videoId) return;
    assembly.generation += 1;
    for (const url of assembly.urls) URL.revokeObjectURL(url);
    assembly.urls.clear();
    assembly.parts = [];
    assemblyRef.current = null;
    setAssembledInfo((prev) =>
      prev && prev.videoId === assembly.videoId ? null : prev,
    );
  }, []);
  // 手机本地拼的整档 blob 地址（换节目/切到服务端整档时释放）。
  // v5.0 起也存后台整份取回的云端完整文件（备到手机本地播，
  // 息屏不靠网络拉流）；只留当前一档，换节目/清理时释放。
  const mergedLocalUrlRef = useRef<string | null>(null);
  const mergedLocalVideoIdRef = useRef<string | null>(null);
  // 正在后台备到手机的完整文件（防重复取）与代次（换节目/
  // 清理后取回的旧文件作废释放，不盖掉新节目的状态）。
  const mergedLocalFetchRef = useRef<{
    videoId: string;
    cloudUrl: string;
    generation: number;
  } | null>(null);
  const mergedLocalGenRef = useRef(0);
  const mergedLocalFailedAtRef = useRef(new Map<string, number>());
  // startMerged 在下面定义，备文件完成后的切换经 ref 调用。
  const startMergedRef = useRef<
    | ((
        url: string,
        positionSec: number,
        autoplay: boolean,
        opts?: {
          local?: boolean;
          statusMessage?: string;
          partialThroughSec?: number;
        },
      ) => Promise<void>)
    | null
  >(null);
  const revokeMergedLocal = useCallback(() => {
    if (mergedLocalUrlRef.current) {
      URL.revokeObjectURL(mergedLocalUrlRef.current);
      mergedLocalUrlRef.current = null;
    }
    mergedLocalVideoIdRef.current = null;
    // 正在备的旧文件一并作废：取回来也不再装上。
    mergedLocalGenRef.current += 1;
    mergedLocalFetchRef.current = null;
    setMergedLocalState((prev) =>
      prev && prev.phase === "ready" ? null : prev,
    );
  }, []);
  // 内存声音副本清理（v4.6，5.4 退回 5.0 后仍是这条）：播放用
  // 的副本只是手机内存里的 Blob（当前段一份、备用下一段一份、
  // 本地拼/整份取回的完整文件一份），不写「文件」App、不存
  // IndexedDB，localStorage 里只有分段表和播放位置等小元数据。
  // 节目已在云端拼成完整文件后，播放结束、切换节目或退出空间
  // 时删掉这档的内存副本，下次再播直接播云端完整文件、后台再
  // 备一份到内存。正在播放时不删；云端还没拼好不删。取声音
  // 一律 cache:"no-store"，不让浏览器 HTTP 缓存把副本落盘。
  const localCopiesReleasedAtRef = useRef(new Map<string, number>());
  const releaseLocalAudioCopies = useCallback(
    (videoId: string, _mergedUrl: string) => {
      localCopiesReleasedAtRef.current.set(videoId, Date.now());
      const isCurrent = programRef.current?.videoId === videoId;
      for (let slot = 0; slot < 2; slot += 1) {
        if (blobVideoIdBySlotRef.current[slot] !== videoId && !isCurrent) {
          continue;
        }
        revokeSlotBlob(slot);
        const el = audioRefs.current[slot];
        if (el) {
          if (!el.paused) el.pause();
          // 换成静音小文件，释放播放器里缓冲的本地/云端声音数据；
          // 下次点播放走云端完整文件重新装载。
          if (el.src && !el.src.startsWith("data:")) el.src = SILENT_WAV;
        }
      }
      if (standbyPrepRef.current?.videoId === videoId || isCurrent) {
        standbyFetchSeqRef.current += 1;
        standbyPrepRef.current = null;
        standbySegRef.current = -1;
        standbyUrlRef.current = "";
      }
      if (
        mergedLocalVideoIdRef.current === videoId ||
        (isCurrent && mergedLocalUrlRef.current)
      ) {
        revokeMergedLocal();
      }
      if (mergedRef.current?.videoId === videoId) mergedRef.current = null;
      // 云端已拼整档：本地增量拼接的连续数据也一并删（v4.7），
      // 下次直接播云端完整文件，不留拼接副本占内存。
      clearAssembly(videoId);
      if (isCurrent) setMergedPartialThroughSec(null);
      if (isCurrent) {
        // 云端拼好后片段地址已失效，一并清掉手机上记的片段地址表
        // （只是地址字符串）；分段表元数据保留，下次起播还靠它。
        segUrlsRef.current = new Map();
        loadedSegRef.current = -1;
      }
    },
    [clearAssembly, revokeMergedLocal, revokeSlotBlob],
  );
  /** 云端已拼成完整文件才删本地副本（v4.6）：本地已知整档地址就
   *  立刻删；还不知道就向服务端确认一次（拼整档可能刚在后台完
   *  成）。syncOnly 用于退出（pagehide/卸载）时只做同步清理，不
   *  等网络——真退出时内存本来就释放，这里是防页面被系统留着
   *  （bfcache）时副本还占着。用户已重新播放同一档、或听完后又
   *  拖回前面（onlyIfStillFinished）时不删正在用的副本，等下次
   *  结束/切换/退出再清。返回是否已清理。 */
  const releaseLocalCopiesIfCloudMerged = useCallback(
    async (
      videoId: string,
      opts?: {
        knownMergedUrl?: string;
        syncOnly?: boolean;
        onlyIfStillFinished?: boolean;
      },
    ): Promise<boolean> => {
      let mergedUrl = opts?.knownMergedUrl ?? "";
      if (!mergedUrl && programRef.current?.videoId === videoId) {
        mergedUrl = programRef.current.mergedUrl;
      }
      if (
        !mergedUrl &&
        mergedRef.current?.videoId === videoId &&
        !mergedRef.current.local
      ) {
        mergedUrl = mergedRef.current.url;
      }
      if (!mergedUrl) {
        if (opts?.syncOnly) return false;
        const fresh = await api
          .getCachedProgram({ videoId })
          .catch(() => null);
        if (!fresh?.ok || !fresh.mergedUrl) return false;
        mergedUrl = fresh.mergedUrl;
        if (
          programRef.current?.videoId === videoId &&
          !programRef.current.mergedUrl
        ) {
          programRef.current = { ...programRef.current, mergedUrl };
          setProgram(programRef.current);
        }
      }
      if (
        !opts?.syncOnly &&
        programRef.current?.videoId === videoId &&
        wantPlayRef.current
      ) {
        return false;
      }
      if (
        opts?.onlyIfStillFinished &&
        programRef.current?.videoId === videoId &&
        positionRef.current < programRef.current.durationSec - 2.5
      ) {
        return false;
      }
      releaseLocalAudioCopies(videoId, mergedUrl);
      return true;
    },
    [releaseLocalAudioCopies],
  );
  // 正在拼整档（本地拼装/服务端拼接）的节目，避免重复拼。
  const mergedPrepRef = useRef<string>("");
  // 整档播放失败过的节目（v4.5 改冷却制，不再永久封印）：以前
  // 整档出错就把节目记进一个永不清的集合，之后恢复逻辑连查都
  // 不查整档、退回去重取已删片段，停在 0:00 显示「完整文件还
  // 没确认到」——其实完整文件就在云端，是被自己的失败标记挡
  // 住了，连手动点播放也不清。现在只记冷却到期时刻（90 秒）：
  // 冷却内先按段接着播避免来回切，冷却一过同步/恢复就自动再
  // 确认整档；用户手动点播放立刻清除并重新确认。
  const mergedFailedRef = useRef(new Map<string, number>());
  const isMergedCoolingDown = useCallback((videoId: string) => {
    const until = mergedFailedRef.current.get(videoId) ?? 0;
    return until > Date.now();
  }, []);
  const markMergedFailed = useCallback((videoId: string) => {
    mergedFailedRef.current.set(videoId, Date.now() + 90_000);
  }, []);
  const clearMergedFailed = useCallback((videoId: string) => {
    mergedFailedRef.current.delete(videoId);
  }, []);
  // 实际出声时钟（v4.5，冷启动卡死根因之一）：iPhone 冷启动播
  // 未预下载节目时，声音出了约 9 秒，播放器的 currentTime 却
  // 一直停在 0、位置显示 0:00 不前进；程序按位置判断「没播
  // 动」，失败计数几次就耗尽放弃，片段在后台下齐合并后又按
  // 位置 0 从头播。现在另记一本出声账：playing 事件开始计
  // 时，pause/waiting/ended/error 停表。失败计数按两次失败之
  // 间实际出声了多久判断（出声满 4 秒就算恢复过、计数清零，
  // 不按卡住的位置算）；位置显示与合并切换位置用出声时长估
  // 算兜底（currentTime 正常时两者一致，取较大者），合并切换
  // 接着估算位置播、不从头。
  const audibleRef = useRef<{
    videoId: string;
    totalSec: number;
    sinceMs: number | null;
  }>({ videoId: "", totalSec: 0, sinceMs: null });
  const clockRef = useRef<{
    videoId: string;
    basePos: number;
    sinceMs: number | null;
  }>({ videoId: "", basePos: 0, sinceMs: null });
  const audibleTotalSec = useCallback((videoId: string) => {
    const a = audibleRef.current;
    if (a.videoId !== videoId) return 0;
    return a.totalSec + (a.sinceMs ? (Date.now() - a.sinceMs) / 1000 : 0);
  }, []);
  const estimatedPosition = useCallback(() => {
    const prog = programRef.current;
    const clock = clockRef.current;
    if (!prog || clock.videoId !== prog.videoId) {
      return positionRef.current;
    }
    const est =
      clock.basePos + (clock.sinceMs ? (Date.now() - clock.sinceMs) / 1000 : 0);
    return Math.min(Math.max(0, est), Math.max(0, prog.durationSec));
  }, []);
  /** 定位/换段/换节目时把估算时钟对齐到目标位置，停表等出声。 */
  const resetClock = useCallback((videoId: string, pos: number) => {
    clockRef.current = { videoId, basePos: Math.max(0, pos), sinceMs: null };
  }, []);
  /** 真正出声（playing 事件）：出声账与估算时钟开始走。 */
  const beginAudible = useCallback(
    (videoId: string) => {
      const now = Date.now();
      const a = audibleRef.current;
      if (a.videoId !== videoId) {
        audibleRef.current = { videoId, totalSec: 0, sinceMs: now };
      } else if (a.sinceMs === null) {
        a.sinceMs = now;
      }
      const clock = clockRef.current;
      if (clock.videoId !== videoId) {
        clockRef.current = {
          videoId,
          basePos: positionRef.current,
          sinceMs: now,
        };
      } else if (clock.sinceMs === null) {
        // 续播时估算位置不倒退：以已记位置和冻结估算的较大者起步。
        clock.basePos = Math.max(positionRef.current, clock.basePos);
        clock.sinceMs = now;
      }
    },
    [],
  );
  /** 出声停了（暂停/缓冲/播完/出错）：两本账都冻结在当前值。 */
  const freezeAudible = useCallback(() => {
    const now = Date.now();
    const a = audibleRef.current;
    if (a.sinceMs !== null) {
      a.totalSec += (now - a.sinceMs) / 1000;
      a.sinceMs = null;
    }
    const clock = clockRef.current;
    if (clock.sinceMs !== null) {
      clock.basePos = estimatedPosition();
      clock.sinceMs = null;
    }
  }, [estimatedPosition]);
  /** 连续失败计数（v4.5 按实际出声时长）：距上次失败实际出声
   *  满 4 秒，说明中间恢复播过，这次算第一次；没出声就又失败
   *  才累加。位置卡在 0:00 时旧算法每次都累加、几次耗尽放弃，
   *  明明每轮都出声约 9 秒。 */
  const nextFailureCount = useCallback(
    (
      prev: { videoId: string; count: number; lastAudibleTotal: number } | null,
      videoId: string,
    ) => {
      const audible = audibleTotalSec(videoId);
      const count =
        prev && prev.videoId === videoId && audible - prev.lastAudibleTotal < 4
          ? prev.count + 1
          : 1;
      return { count, lastAudibleTotal: audible };
    },
    [audibleTotalSec],
  );
  // 看门狗状态（v4.5，v4.7 整档停滞自愈）：播放意图为真却暂
  // 停/缓冲太久、估算位置已走完这一段而 currentTime 还卡着、
  // 或整档位置约 6 秒不前进时，自动恢复/重装续播，不停在原
  // 地等用户点。waitingSince/pausedSince 记开始时刻，
  // lastCurrentTime/lastAdvanceMs 记 currentTime 上次前进的值
  // 与时刻，lastAudibleTotal/lastAudibleAdvanceMs 记出声账上
  // 次前进的值与时刻（冷启动 currentTime 卡在 0 但真出声时不
  // 误判停滞），lastStallActionMs 给停滞重装限流/计数。
  const watchdogRef = useRef<{
    waitingSinceMs: number | null;
    pausedSinceMs: number | null;
    lastCurrentTime: number;
    lastAdvanceMs: number;
    lastAudibleTotal: number;
    lastAudibleAdvanceMs: number;
    lastStallActionMs: number;
    lastPausedPlayTryMs: number;
  }>({
    waitingSinceMs: null,
    pausedSinceMs: null,
    lastCurrentTime: -1,
    lastAdvanceMs: 0,
    lastAudibleTotal: 0,
    lastAudibleAdvanceMs: 0,
    lastStallActionMs: 0,
    lastPausedPlayTryMs: 0,
  });
  /** 停滞事件记到手机本地（v4.7）：整档提前 ended/出错/位置
   *  不前进/续播 play() 超时或假成功时，把时刻、节目、位置和
   *  播放器状态存进 localStorage（只留最近 50 条），下次再停
   *  住能对着记录看是哪一种停法，不靠猜。只记元数据、不记声
   *  音；存不下不挡恢复。 */
  const recordStallEvent = useCallback(
    (kind: string, detail?: string) => {
      try {
        const prog = programRef.current;
        const audio = activeAudio();
        const entry = {
          at: new Date().toISOString(),
          version: APP_VERSION,
          kind,
          detail: detail ?? "",
          videoId: prog?.videoId ?? "",
          title: prog?.title ?? "",
          positionSec: Math.round(positionRef.current * 10) / 10,
          estimatedSec: Math.round(estimatedPosition() * 10) / 10,
          currentTime: audio
            ? Math.round(audio.currentTime * 10) / 10
            : null,
          paused: audio?.paused ?? null,
          ended: audio?.ended ?? null,
          readyState: audio?.readyState ?? null,
          networkState: audio?.networkState ?? null,
          waitingSeg: waitingSegRef.current,
          merged: prog
            ? mergedRef.current?.videoId === prog.videoId
            : false,
          // v5.0 区分播的是手机本地文件还是云端拉流、缓冲备
          // 到了哪一秒：息屏停住时能分清是云端流缓冲耗尽，
          // 还是本地文件也被系统停了。
          mergedLocal: prog
            ? mergedRef.current?.videoId === prog.videoId &&
              mergedRef.current.local
            : false,
          bufferedEndSec: (() => {
            try {
              if (!audio || audio.buffered.length === 0) return null;
              return (
                Math.round(
                  audio.buffered.end(audio.buffered.length - 1) * 10,
                ) / 10
              );
            } catch {
              return null;
            }
          })(),
          errorCode: audio?.error?.code ?? null,
          wantPlay: wantPlayRef.current,
          // v4.8 息屏静音诊断：记下静音/音量/息屏状态，下次
          // 再没声音能分清是输出被静音还是换文件后假播放。
          muted: audio?.muted ?? null,
          volume: audio ? Math.round(audio.volume * 100) / 100 : null,
          visibility: document.visibilityState,
          pendingBoundarySec:
            pendingMergedSwapRef.current?.boundarySec ?? null,
        };
        const raw = localStorage.getItem("yg-stall-events-v1");
        const list = raw ? (JSON.parse(raw) as unknown[]) : [];
        const next = Array.isArray(list) ? list : [];
        next.push(entry);
        localStorage.setItem(
          "yg-stall-events-v1",
          JSON.stringify(next.slice(-80)),
        );
      } catch {
        // 本地存不下不挡自动恢复
      }
    },
    [activeAudio, estimatedPosition],
  );
  /** 续播 play() 带超时验证（v4.7，修 E262 整档停在 8:59 不
   *  自愈）：iPhone 上续播的 play() 可能一直挂着不 resolve 也
   *  不 reject，旧逻辑就永远等下去、waitingSeg 不清、看门狗又
   *  被 waitingSeg 挡住；也可能 resolve 了却没真出声、位置不
   *  前进，旧逻辑却当成功清掉等待。现在 play() 最多等 5 秒，
   *  resolve 后再验证约 4 秒内 currentTime 或出声账真前进，
   *  没前进算停滞（stalled），调用方走重装完整文件续播。验
   *  证期间用户暂停/换节目算 aborted，绝不擅自再出声。 */
  const attemptPlayVerified = useCallback(
    async (
      audio: HTMLAudioElement,
      videoId: string,
    ): Promise<"playing" | "stalled" | "rejected" | "timeout" | "aborted"> => {
      // v4.8：出声前先查输出静音——muted/volume=0 时时钟照
      // 走却没声音，验证不能把这种假播放算成功。
      ensureAudibleOutput(audio);
      const startCurrentTime = audio.currentTime;
      const startAudible = audibleTotalSec(videoId);
      const advanced = () =>
        !audio.muted &&
        audio.volume > 0.01 &&
        (audio.currentTime > startCurrentTime + 0.2 ||
          audibleTotalSec(videoId) > startAudible + 0.2);
      const aborted = () =>
        !wantPlayRef.current || programRef.current?.videoId !== videoId;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const result = await Promise.race([
        audio.play().then(
          () => "ok" as const,
          () => "rejected" as const,
        ),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 5_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (aborted()) {
        // 用户已暂停：play() 迟到 resolve 也不能自己出声。
        if (!wantPlayRef.current && !audio.paused) audio.pause();
        return "aborted";
      }
      if (result !== "ok") return result;
      if (audio.paused) return "stalled";
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        if (advanced()) return "playing";
        if (aborted()) {
          if (!wantPlayRef.current && !audio.paused) audio.pause();
          return "aborted";
        }
        if (audio.paused) return "stalled";
        await sleep(250);
      }
      return advanced() ? "playing" : "stalled";
    },
    [audibleTotalSec, ensureAudibleOutput],
  );
  // 合并切换前后台取完整文件到手机的进行中标记，避免同步反复触发。
  const mergedSwapFetchRef = useRef("");
  /** 把音频文件整份取到手机内存变本地 blob 地址（v4.5）：云端
   *  blob 地址的 Range/Content-Length 由平台服务决定、客户端
   *  改不了，iPhone 流式播 ADTS 时可能位置不前进/中途卡住；
   *  本地 blob 长度确定，播放器能正确算时长与位置。备用段本
   *  来就这么备（v3.7），现在冷启动当前段与合并切换也走这条
   *  路；取不到/超时返回 null，调用方退回云端地址流式播。 */
  const fetchLocalBlobUrl = useCallback(
    async (
      url: string,
      timeoutMs: number,
      onProgress?: (loadedBytes: number, totalBytes: number) => void,
    ): Promise<string | null> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        if (onProgress) {
          // v6.9：整档备到手机内存也走 fetchBlobWithProgress 的
          // 多层取法（XHR 报进度 / 整份 blob / 分块），不再用
          // res.body.getReader() 流式读——iPhone 对空间内部地址
          // 流式读会 Load failed（见 fetchBlobWithProgress 注释），
          // 以前这里失败被静默吞掉、退回云端拉流。
          const blob = await fetchBlobWithProgress(
            url,
            ctrl.signal,
            (loaded, total) => onProgress(loaded, total ?? 0),
          );
          if (blob.size === 0) return null;
          return URL.createObjectURL(
            new Blob([blob], { type: "audio/aac" }),
          );
        }
        const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
        if (!res.ok) return null;
        const blob = await res.blob();
        if (blob.size === 0) return null;
        return URL.createObjectURL(blob);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
    [],
  );
  /** 完整文件备到手机本地（v5.0，修已拼整档息屏反复停）：
   *  用户纠正 4.9 的解释对不上——他播的节目早就拼成大文件、
   *  界面已是大文件状态，息屏还是停了三四次。核实：已拼整档
   *  点播放播的是云端大文件地址边播边拉流（mergedRef.local
   *  为假），并没有先把整份文件取到手机；只有边播边下刚拼
   *  好走待段界切换时才备本地文件。整档稳态播放没有周期性
   *  换文件（15 秒同步只在亮屏跑且已整档就跳过，拼接/预取
   *  也跳过），会动播放器的只有停滞/出错/提前 ended 的恢复
   *  重装和亮屏验证——也就是先是云端拉流在息屏时断流/缓冲
   *  耗尽（或被系统暂停/误判 ended），JS 被冻结恢复跑不了，
   *  亮屏才重装同一条云端流续播，之后还会再断，所以停三四
   *  次、亮屏先显示零秒（4.9 已修位置保持）、等一会儿从停
   *  点继续。现在整档起播不增加等待（先出声），同时后台把
   *  完整文件整份取到手机：备好后亮屏时一次切到本地文件，
   *  息屏正在播不打断（停住/亮屏时切，见亮屏处理），暂停状
   *  态直接切过去停在原位置；之后息屏播放不靠网络。恢复重
   *  装也优先用这份本地文件，不再反复重装云端流。只留当前
   *  一档，换节目/清理释放（v4.6 规则不变）。 */
  const ensureMergedLocalWhole = useCallback(
    (videoId: string, cloudUrl: string) => {
      if (!cloudUrl || cloudUrl.startsWith("blob:")) return;
      if (
        mergedLocalVideoIdRef.current === videoId &&
        mergedLocalUrlRef.current
      ) {
        return;
      }
      if (mergedLocalFetchRef.current?.videoId === videoId) return;
      const failedAt = mergedLocalFailedAtRef.current.get(videoId) ?? 0;
      if (Date.now() - failedAt < 30_000) return;
      const generation = ++mergedLocalGenRef.current;
      mergedLocalFetchRef.current = { videoId, cloudUrl, generation };
      setMergedLocalState({
        videoId,
        phase: "fetching",
        percent: null,
        loadedBytes: 0,
      });
      recordStallEvent("merged-local-fetch-start");
      let lastPercent = -1;
      void (async () => {
        const blobUrl = await fetchLocalBlobUrl(
          cloudUrl,
          600_000,
          (loaded, total) => {
            const percent =
              total > 0 ? Math.min(100, Math.floor((loaded / total) * 100)) : null;
            if (percent !== null && percent === lastPercent) return;
            lastPercent = percent ?? -1;
            if (mergedLocalGenRef.current !== generation) return;
            setMergedLocalState({
              videoId,
              phase: "fetching",
              percent,
              loadedBytes: loaded,
            });
          },
        );
        if (mergedLocalFetchRef.current?.generation === generation) {
          mergedLocalFetchRef.current = null;
        }
        if (!blobUrl) {
          mergedLocalFailedAtRef.current.set(videoId, Date.now());
          if (
            mergedLocalGenRef.current === generation &&
            programRef.current?.videoId === videoId
          ) {
            setMergedLocalState({
              videoId,
              phase: "failed",
              percent: null,
              loadedBytes: 0,
            });
            recordStallEvent("merged-local-fetch-failed");
          }
          return;
        }
        if (
          mergedLocalGenRef.current !== generation ||
          programRef.current?.videoId !== videoId
        ) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        if (
          mergedLocalUrlRef.current &&
          mergedLocalUrlRef.current !== blobUrl
        ) {
          URL.revokeObjectURL(mergedLocalUrlRef.current);
        }
        mergedLocalUrlRef.current = blobUrl;
        mergedLocalVideoIdRef.current = videoId;
        setMergedLocalState({
          videoId,
          phase: "ready",
          percent: 100,
          loadedBytes: 0,
        });
        recordStallEvent("merged-local-ready");
        const prog = programRef.current;
        const merged = mergedRef.current;
        if (!prog || merged?.videoId !== videoId || merged.local) return;
        if (merged.partialThroughSec) return;
        const audio = activeAudio();
        const pos = Math.min(
          Math.max(positionRef.current, estimatedPosition()),
          Math.max(0, prog.durationSec - 0.5),
        );
        if (pos >= prog.durationSec - 2.5) return;
        if (!wantPlayRef.current) {
          // 暂停状态切到本地文件停在原位置，点播放直接播本地。
          recordStallEvent("merged-local-swap", "paused");
          void startMergedRef.current?.(blobUrl, pos, false, {
            local: true,
            statusMessage:
              "完整文件已备到手机内存，点播放从当前位置接着听，息屏不靠网络。",
          });
          return;
        }
        const stalledNow =
          !audio || audio.paused || audio.ended || Boolean(audio.error);
        if (document.visibilityState === "visible" || stalledNow) {
          recordStallEvent(
            "merged-local-swap",
            stalledNow ? "stalled" : "visible",
          );
          setStatus(
            "完整文件已备到手机内存，正在切到内存文件接着播，息屏不靠网络…",
          );
          void startMergedRef.current?.(blobUrl, pos, true, {
            local: true,
            statusMessage:
              "已下载完成，正在播放手机内存里的完整文件，息屏不靠网络。",
          });
        } else {
          // 息屏正在出声：不打断、不在息屏换文件。本地文件已
          // 备好，云端流若停住恢复时直接用本地，亮屏回来也
          // 立刻切本地（见亮屏处理）。
          recordStallEvent("merged-local-held-hidden", `pos=${pos}`);
        }
      })();
    },
    [
      activeAudio,
      estimatedPosition,
      fetchLocalBlobUrl,
      recordStallEvent,
      setStatus,
    ],
  );
  // 段尾切换失败自动恢复（v4.2）：云端拼好整档删片段后，手机可能
  // 还握着已删的下一段地址，段尾 play() 失败。以前 catch 把播放
  // 意图清掉、兜底也被关掉，就停在 29 秒段口。现在失败保留意图，
  // 自动同步查整档并从当前位置切整档续播；没整档就清失效地址重
  // 取段。attempts 退避重试（v4.5 起不放弃：间隔拉长到 30 秒
  // 一轮持续恢复，用户暂停才停；实际出声满 4 秒计数清零），
  // inFlight/pending 防 play() 失败与 error 事件两条路重复恢复。
  const switchRecoveryRef = useRef<{
    key: string;
    videoId: string;
    segment: number;
    attempts: number;
    lastAudibleTotal: number;
    inFlight: boolean;
    pending: boolean;
  } | null>(null);
  const recoverPlaybackRef = useRef<
    | ((args: {
        videoId: string;
        segment: number;
        positionSec: number;
      }) => void)
    | null
  >(null);
  // 整档已装进播放器但 play() 这次没出声（切换瞬间被系统打断、
  // 还没 canplay 等）时的退避重试：canplay 后立刻再试，之后
  // 0.6/1.5/3/6/10/15/30 秒退避（v4.5 起不放弃，30 秒一轮
  // 持续试到出声或用户暂停；实际出声满 4 秒计数清零）。
  const mergedRetryRef = useRef<{
    videoId: string;
    url: string;
    attempts: number;
    lastAudibleTotal: number;
    inFlight: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    statusMessage?: string;
    // v4.9：重装期间的状态行文案（亮屏验证时声音可能还在
    // 播，不写「停住了」吓人；不给就用停滞重装的默认文案）。
    reloadStatusMessage?: string;
    // v4.7：上一轮 play() 超时/假成功（resolve 了位置却不前
    // 进）或看门狗判定整档停滞时，下一轮先重装完整文件
    // （v4.9 先在备用播放器预装好再切换）、定位到停下处再
    // 播，不在假死状态上反复空 play()。
    needsReload: boolean;
  } | null>(null);
  // 整档提前 ended 自动续播（v4.3）：iPhone 播整档 ADTS 文件流时，
  // 会在原来的段界附近（29 秒、3:29…）提前触发 ended，好像文件
  // 到这里就结束了；手动点播放又能从停下处继续。以前 onEnded 在
  // 整档模式下无条件判定「这档节目听完了」、把位置写成总时长、
  // 清掉播放意图，所以每到一个原段界就停住等手动点。现在 ended
  // 先看真实位置：离结尾还远就保留意图、立刻从停下处续播同一
  // 个完整文件，绝不判听完、不把位置写成总时长。count 只数
  // 「续播后没怎么出声又 ended」的连续次数（v4.5 按实际出声
  // 时长算，不按位置——冷启动位置卡在 0:00 时旧算法每次都
  // 累加、几次耗尽放弃，明明每轮出声约 9 秒）。退避拉长但不
  // 放弃；连续多次没出声就退回按段重取（整档进 90 秒冷却，
  // 不是永久封印），手动点播放立刻重新确认整档。
  const prematureEndedRef = useRef<{
    videoId: string;
    lastPos: number;
    count: number;
    lastAudibleTotal: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  // 分段模式提前 ended 的连续失败计数（同样按实际出声时长）。
  const segPrematureRef = useRef<{
    videoId: string;
    segment: number;
    count: number;
    lastAudibleTotal: number;
  } | null>(null);
  // 备用段提前下载失败过的地址（多半是拼整档后片段已删）：同一
  // 地址只触发一次强制同步查整档，避免同步又把同一失效地址装回
  // 备用播放器来回循环。
  const standbyFetchFailedRef = useRef(new Set<string>());
  // 分段模式段尾提前切换的提前量（毫秒，v3.8 自适应）：按上次
  // 实测的切换启动延迟调整并记在手机上。iOS 备用播放器 play()
  // 到出声明显慢于桌面浏览器，默认提前量按平台给。
  const switchLeadRef = useRef<number>(
    (() => {
      try {
        const saved = Number(localStorage.getItem("yg-switch-lead-ms"));
        if (saved >= 70 && saved <= 650) return saved;
      } catch {
        // 读不到就用默认值
      }
      return /iPhone|iPad|iPod/.test(navigator.userAgent) ? 260 : 70;
    })(),
  );
  // 云端已下载段同步到播放页打勾（函数在下面定义，这里先留 ref）。
  // 返回服务端确认的整档地址（没有为空字符串）；force=true 时等
  // 正在跑的那次同步结束后再查一次最新状态，切换失败恢复靠它
  // 拿到刚拼好的整档，不被旧快照挡住。
  const syncReadyRef = useRef<
    | ((videoId: string, opts?: { force?: boolean }) => Promise<string>)
    | null
  >(null);
  const syncReadyInFlightRef = useRef<{
    videoId: string;
    promise: Promise<string>;
  } | null>(null);
  // 同步进行中又来了一次进度变化：记下来，这次同步完立刻再查一
  // 次。以前直接丢弃，整档刚拼好那次同步被丢掉就没人切整档了。
  const syncReadyPendingRef = useRef(false);

  /** 把当前播放会话存到手机本地（节流 2 秒，force 时立即存）。 */
  const savePlaybackSession = useCallback((force = false) => {
    const prog = programRef.current;
    if (!prog) return;
    const now = Date.now();
    if (!force && now - lastSessionSaveRef.current < 2_000) return;
    lastSessionSaveRef.current = now;
    const session: PlaybackSession = {
      videoId: prog.videoId,
      title: prog.title,
      view: viewRef.current,
      playerReturn: playerReturnRef.current,
      categoryView: categoryViewRef.current,
      selectedChannel: selectedChannelRef.current,
      positionSec: positionRef.current,
      currentSeg: currentSegRef.current,
      wantPlay: wantPlayRef.current,
      queue: queueRef.current,
      updatedAt: now,
    };
    try {
      localStorage.setItem(
        "youguan-playback-session",
        JSON.stringify(session),
      );
    } catch {
      // 存不了就不存，播放不受影响
    }
  }, []);

  const clearPlaybackSession = useCallback(() => {
    try {
      localStorage.removeItem("youguan-playback-session");
    } catch {
      // 忽略
    }
  }, []);

  // 界面/节目/播放状态变化就存会话；页面被回收前（pagehide、切到
  // 后台）再强制存一次最新位置。播放中每 4 秒存一次位置。
  // v6.2：依赖补上 categoryView/selectedChannel，在分类/频道列表
  // 里切换位置时播放会话也跟着更新，恢复时回到对的列表。
  useEffect(() => {
    savePlaybackSession(true);
  }, [
    view,
    program,
    playing,
    currentSeg,
    playerReturn,
    categoryView,
    selectedChannel,
    savePlaybackSession,
  ]);

  /** 把当前导航位置存到手机本地（v6.2，独立于播放会话）：每次
   *  导航变化都存，页面被重载/重挂载后恢复到原来的列表/分类/
   *  频道，不再突然跳回首页。显式返回首页就记为首页（分类/频道
   *  一并清掉），下次打开正常停在首页。恢复完成前不存，免得
   *  初始首页状态盖掉上次位置。 */
  const saveNavState = useCallback(() => {
    if (!navRestoredRef.current) return;
    const currentView = viewRef.current;
    const nav: NavState =
      currentView === "input"
        ? {
            view: "input",
            categoryView: null,
            selectedChannel: null,
            playerReturn: "input",
            updatedAt: Date.now(),
          }
        : currentView === "channels"
          ? {
              view: "channels",
              categoryView: null,
              selectedChannel: null,
              playerReturn: playerReturnRef.current,
              updatedAt: Date.now(),
            }
          : {
              view: currentView,
              categoryView: categoryViewRef.current,
              selectedChannel: selectedChannelRef.current,
              playerReturn: playerReturnRef.current,
              updatedAt: Date.now(),
            };
    try {
      localStorage.setItem(NAV_STATE_KEY, JSON.stringify(nav));
    } catch {
      // 存不了就不存，浏览不受影响
    }
  }, []);

  useEffect(() => {
    if (!navRestored) return;
    saveNavState();
  }, [navRestored, view, categoryView, selectedChannel, playerReturn, saveNavState]);

  // 异常重载标记（v6.2 诊断）：正常离开页面会触发 pagehide，
  // 把这次加载记为正常结束；页面被系统回收/崩掉重载时没有
  // pagehide，下次挂载发现上次加载没正常结束、且上次不在首页
  // （或正在播放），就记一条异常重载标记，设置「播放诊断」里
  // 能看到上次是异常重载、当时在哪个界面。只记元数据。
  useEffect(() => {
    try {
      const prevRaw = localStorage.getItem(PAGE_LOAD_KEY);
      const prev = prevRaw
        ? (JSON.parse(prevRaw) as { loadedAt?: number; cleanExitAt?: number })
        : null;
      if (prev?.loadedAt && !prev.cleanExitAt) {
        let fromView = "";
        let detail = "";
        try {
          const navRaw = localStorage.getItem(NAV_STATE_KEY);
          const nav = navRaw ? (JSON.parse(navRaw) as NavState) : null;
          if (nav && nav.view && nav.view !== "input") {
            fromView = nav.view;
            detail =
              nav.view === "channel" && nav.selectedChannel
                ? `频道「${nav.selectedChannel.name}」的节目列表`
                : nav.view === "programs" && nav.categoryView !== null
                  ? "节目收藏的某个分类里"
                  : viewLabel(nav.view);
          }
        } catch {
          // 读不到导航存档就不记细节
        }
        if (!fromView) {
          try {
            const sessionRaw = localStorage.getItem(
              "youguan-playback-session",
            );
            const session = sessionRaw
              ? (JSON.parse(sessionRaw) as PlaybackSession)
              : null;
            if (session && (session.view === "player" || session.wantPlay)) {
              fromView = session.view;
              detail = session.title
                ? `正在听「${session.title}」`
                : viewLabel(session.view);
            }
          } catch {
            // 忽略
          }
        }
        if (fromView) {
          localStorage.setItem(
            ABNORMAL_RELOAD_KEY,
            JSON.stringify({ at: Date.now(), fromView, detail }),
          );
        }
      }
      localStorage.setItem(
        PAGE_LOAD_KEY,
        JSON.stringify({ loadedAt: Date.now() }),
      );
    } catch {
      // 忽略
    }
    const onPageHide = () => {
      saveNavState();
      try {
        const raw = localStorage.getItem(PAGE_LOAD_KEY);
        const parsed = raw
          ? (JSON.parse(raw) as { loadedAt?: number })
          : null;
        localStorage.setItem(
          PAGE_LOAD_KEY,
          JSON.stringify({
            loadedAt: parsed?.loadedAt ?? Date.now(),
            cleanExitAt: Date.now(),
          }),
        );
      } catch {
        // 忽略
      }
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [saveNavState]);

  // 挂载时恢复导航位置（v6.2）：等节目库数据回来再恢复，校验
  // 分类/频道还存在（被删了就回顶层：分类回节目收藏顶层、频道
  // 回频道收藏），显示名/父分类以服务端最新为准。播放会话恢复
  // 优先（正在播放/播放页回来先恢复节目和位置，导航位置与它
  // 一致，不再覆盖）；用户已经自己点了别的界面也不覆盖。
  useEffect(() => {
    if (navRestoreAttemptedRef.current) return;
    if (!libraryQuery.data && !libraryQuery.isError) return;
    navRestoreAttemptedRef.current = true;
    const finish = () => {
      navRestoredRef.current = true;
      setNavRestored(true);
    };
    if (!libraryQuery.data) {
      // 节目库这次没取到，没法校验分类/频道：不恢复旧位置，
      // 从首页开始，之后的导航照常存。
      finish();
      return;
    }
    // 播放会话会恢复（24 小时内、在播放页或正在播放）时让它
    // 先恢复节目/位置/界面，导航存档不覆盖。
    try {
      const sessionRaw = localStorage.getItem("youguan-playback-session");
      const session = sessionRaw
        ? (JSON.parse(sessionRaw) as PlaybackSession)
        : null;
      if (
        session &&
        /^[\w-]{11}$/.test(session.videoId) &&
        Date.now() - session.updatedAt <= 24 * 60 * 60 * 1000 &&
        (session.view === "player" || session.wantPlay)
      ) {
        // 导航位置跟播放会话对齐（分类/频道/返回去向/界面），
        // 恢复完成后的第一次存档写的就是这个位置，不会先写成
        // 首页；节目和播放位置由播放会话恢复那条路接着恢复。
        if (typeof session.categoryView === "number") {
          setCategoryView(
            categories.some((c) => c.id === session.categoryView)
              ? session.categoryView
              : null,
          );
        }
        if (session.selectedChannel) {
          const fav = favChannels.find(
            (c) => c.channelId === session.selectedChannel?.channelId,
          );
          setSelectedChannel(
            fav
              ? {
                  channelId: fav.channelId,
                  name: fav.name,
                  trueName: fav.trueName,
                  parentCategoryId: fav.parentCategoryId,
                  origin: session.selectedChannel.origin ?? "channels",
                }
              : session.selectedChannel,
          );
        }
        if (session.playerReturn) setPlayerReturn(session.playerReturn);
        if (session.view !== "input") setView(session.view);
        finish();
        return;
      }
    } catch {
      // 读不到播放会话就按导航存档恢复
    }
    // 用户已经自己导航到别的界面了（节目库回来前就点了），
    // 以用户刚点的为准，不覆盖。
    if (viewRef.current !== "input" || programRef.current) {
      finish();
      return;
    }
    let nav: NavState | null = null;
    try {
      const raw = localStorage.getItem(NAV_STATE_KEY);
      if (raw) nav = JSON.parse(raw) as NavState;
    } catch {
      nav = null;
    }
    if (!nav || !nav.view || nav.view === "input") {
      finish();
      return;
    }
    const validViews: View[] = [
      "programs",
      "channels",
      "channel",
      "recent",
      "audioFiles",
      "player",
    ];
    if (!validViews.includes(nav.view)) {
      finish();
      return;
    }
    // 校验分类还存在，不存在回节目收藏顶层。
    const categoryOk =
      nav.categoryView === null ||
      categories.some((c) => c.id === nav.categoryView);
    const restoredCategory = categoryOk ? nav.categoryView : null;
    // 校验频道还存在，显示名/真名/父分类以服务端最新为准。
    const favChannel = nav.selectedChannel
      ? favChannels.find(
          (c) => c.channelId === nav.selectedChannel?.channelId,
        )
      : undefined;
    const restoredChannel: SelectedChannel | null = favChannel
      ? {
          channelId: favChannel.channelId,
          name: favChannel.name,
          trueName: favChannel.trueName,
          parentCategoryId: favChannel.parentCategoryId,
          origin: nav.selectedChannel?.origin ?? "channels",
        }
      : null;
    let restoredView: View = nav.view;
    let restoredReturn: PlayerReturn = nav.playerReturn ?? "input";
    if (restoredView === "channel" && !restoredChannel) {
      // 频道已经不在了，回频道收藏顶层。
      restoredView = "channels";
    }
    if (restoredView === "player") {
      // 没有可恢复的播放会话（已听完/隔太久）：回播放页本来要
      // 返回的那个列表，不停在没有节目的播放页、也不跳首页。
      restoredView =
        restoredReturn === "channel"
          ? restoredChannel
            ? "channel"
            : "channels"
          : restoredReturn === "programs"
            ? "programs"
            : restoredReturn === "recent"
              ? "recent"
              : "input";
    }
    if (restoredReturn === "channel" && !restoredChannel) {
      restoredReturn = "input";
    }
    setCategoryView(restoredCategory);
    setSelectedChannel(restoredChannel);
    setPlayerReturn(restoredReturn);
    setView(restoredView);
    finish();
  }, [libraryQuery.data, libraryQuery.isError, categories, favChannels]);

  useEffect(() => {
    const onHide = () => {
      savePlaybackSession(true);
      // 退出空间（v4.6）：云端已拼成完整文件就同步删掉本地声音
      // 片段副本。切后台/息屏只走 visibilitychange，不删、不打断
      // 息屏播放；pagehide 是页面真要走（或进 bfcache）才触发。
      const videoId = programRef.current?.videoId;
      if (videoId) {
        void releaseLocalCopiesIfCloudMerged(videoId, { syncOnly: true });
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") savePlaybackSession(true);
      // v5.0 诊断：息屏/亮屏时刻记下来（播的是本地还是云
      // 端、缓冲到哪一秒都在事件里），复测停住时能对上是息
      // 屏后多久停的、停在哪一步。
      if (programRef.current && wantPlayRef.current) {
        recordStallEvent(
          document.visibilityState === "hidden"
            ? "playback-hidden"
            : "playback-visible",
        );
      }
    };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    // 播放位置在 onTimeUpdate 里节流保存，不再另设定时器唤醒页面。
    return () => {
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
      const videoId = programRef.current?.videoId;
      if (videoId) {
        void releaseLocalCopiesIfCloudMerged(videoId, { syncOnly: true });
      }
    };
  }, [recordStallEvent, releaseLocalCopiesIfCloudMerged, savePlaybackSession]);

  // 页面出错时把错误记在手机本地（v3.7 诊断）：播放中万一页面
  // 崩了/重载，恢复时能看出是不是代码出错，而不是无声无息跳回
  // 主界面。只记最近一次，不影响播放。
  useEffect(() => {
    const record = (message: string) => {
      try {
        localStorage.setItem(
          "youguan-last-error",
          JSON.stringify({
            message: message.slice(0, 300),
            at: Date.now(),
            view: viewRef.current,
            videoId: programRef.current?.videoId ?? "",
            positionSec: positionRef.current,
          }),
        );
      } catch {
        // 忽略
      }
    };
    const onError = (event: ErrorEvent) =>
      record(event.message || "页面出错");
    const onRejection = (event: PromiseRejectionEvent) =>
      record(
        event.reason instanceof Error
          ? event.reason.message
          : String(event.reason ?? "未处理的异步错误"),
      );
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  // ---- 聊天气泡：所有界面都在，可拖动；点开从底部刷出约五分之二屏高
  // 的聊天小窗口，跟 Muse 说话（打字或键盘麦克风语音输入），Muse 在
  // 后台处理并把回复写回同一条时间线（语音识别文字、键盘打字、Muse
  // 回复按先后混排显示，不分两个区）。打字聊天不影响节目播放。
  // 小窗口开着的状态和没发出去的草稿都记下来：手机上页面被系统回收/
  // 重新加载时，回来还是聊天界面，不会聊一两句就自己变回小气泡。
  // 开着的状态只在两小时内恢复，隔太久打开空间还是先显示小气泡。
  const [chatOpen, setChatOpen] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem("youguan-chat-open");
      if (raw) {
        const parsed = JSON.parse(raw) as { open?: boolean; at?: number };
        if (
          parsed.open &&
          typeof parsed.at === "number" &&
          Date.now() - parsed.at < 2 * 60 * 60 * 1000
        ) {
          return true;
        }
      }
    } catch {
      // 存不了就默认小气泡
    }
    return false;
  });
  const [chatClosing, setChatClosing] = useState(false);
  const [chatDraft, setChatDraft] = useState<string>(() => {
    try {
      return localStorage.getItem("youguan-chat-draft") ?? "";
    } catch {
      return "";
    }
  });
  const [chatError, setChatError] = useState("");
  const [confirmClearChat, setConfirmClearChat] = useState(false);
  // v6.6 一键拷贝结果提示：点「发聊天息屏听」自动拷贝、或点
  // 小气泡清单下面的「一键拷贝」后，顶部横幅明明白白写成功/
  // 失败和下一步怎么做，用户点「知道了」关掉。copiedMessageId
  // 是小气泡里刚拷贝成功的那条回复（按钮原地变已拷贝）；
  // copyFallbackId 是自动拷贝失败、需要长按手动拷贝的那条
  // （在按钮下面展开可全选的指令文字）。
  const [copyNotice, setCopyNotice] = useState<{
    kind: "ok" | "bad";
    text: string;
  } | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<number | null>(null);
  const [copyFallbackId, setCopyFallbackId] = useState<number | null>(null);
  // 虚拟键盘弹起时把小窗口整体顶到键盘上方（visualViewport 量出的高度）。
  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const [bubblePos, setBubblePos] = useState<{ x: number; y: number } | null>(
    () => {
      try {
        const raw = localStorage.getItem("youguan-chat-bubble-pos");
        if (raw) {
          const parsed = JSON.parse(raw) as { x?: number; y?: number };
          if (typeof parsed.x === "number" && typeof parsed.y === "number") {
            return { x: parsed.x, y: parsed.y };
          }
        }
      } catch {
        // 存不了位置就用默认位置
      }
      return null;
    },
  );
  const [chatSeenId, setChatSeenId] = useState<number>(() => {
    try {
      return Number(localStorage.getItem("youguan-chat-seen-id") ?? 0) || 0;
    } catch {
      return 0;
    }
  });
  const bubbleDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const chatListRef = useRef<HTMLDivElement | null>(null);
  // 开/关小窗口的序号：收起动画没播完就重新打开时，旧的收起定时器
  // 不能再把窗口关掉。打开时刻用来挡住点气泡那一下的余波点击
  // （气泡消失后同一次点击可能落到小窗口的按钮上）。
  const chatToggleTokenRef = useRef(0);
  const chatOpenedAtRef = useRef(0);

  useEffect(() => {
    try {
      localStorage.setItem(
        "youguan-chat-open",
        JSON.stringify({ open: chatOpen, at: Date.now() }),
      );
    } catch {
      // 忽略
    }
  }, [chatOpen]);

  useEffect(() => {
    try {
      localStorage.setItem("youguan-chat-draft", chatDraft);
    } catch {
      // 忽略
    }
  }, [chatDraft]);

  const chatQuery = useQuery({
    queryKey: ["chat"],
    queryFn: () => api.getChatMessages({}),
    refetchInterval: (query) =>
      chatOpen || query.state.data?.pending ? 3000 : 20000,
  });
  const chatMessages = chatQuery.data?.messages ?? [];
  const chatPending = Boolean(chatQuery.data?.pending);
  const chatUnread = chatOpen
    ? 0
    : chatMessages.filter((m) => m.role === "muse" && m.id > chatSeenId).length;

  // 打开小窗口即视为看过回复，清掉气泡上的未读数。
  useEffect(() => {
    if (!chatOpen) return;
    const last = chatMessages[chatMessages.length - 1];
    if (last && last.id > chatSeenId) {
      setChatSeenId(last.id);
      try {
        localStorage.setItem("youguan-chat-seen-id", String(last.id));
      } catch {
        // 忽略
      }
    }
  }, [chatOpen, chatMessages, chatSeenId]);

  // 新消息 / 打开窗口时滚到时间线最下面。
  useEffect(() => {
    if (!chatOpen) return;
    const el = chatListRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatOpen, chatMessages.length, chatPending]);

  // 虚拟键盘弹起/收起时量出键盘占的高度，小窗口整体往上顶。
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      // 钳住偏移量：量出的键盘高度再离谱，也不能把小窗口顶出屏幕外。
      const raw = window.innerHeight - vv.height - vv.offsetTop;
      setKeyboardOffset(
        Math.min(Math.max(0, raw), Math.max(0, window.innerHeight - 320)),
      );
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);

  const openChat = useCallback(() => {
    chatToggleTokenRef.current += 1;
    chatOpenedAtRef.current = Date.now();
    setChatClosing(false);
    setConfirmClearChat(false);
    setChatOpen(true);
  }, []);
  const closeChat = useCallback(() => {
    // 刚打开的瞬间不接受收起：点气泡那一下的余波点击不算用户想收起。
    if (Date.now() - chatOpenedAtRef.current < 400) return;
    const token = (chatToggleTokenRef.current += 1);
    setChatClosing(true);
    window.setTimeout(() => {
      if (token !== chatToggleTokenRef.current) return;
      setChatOpen(false);
      setChatClosing(false);
    }, 220);
  }, []);

  const sendChat = useMutation({
    mutationFn: (text: string) => {
      const viewLabel =
        view === "input"
          ? "首页"
          : view === "programs"
            ? "节目收藏界面"
            : view === "channels"
              ? "频道收藏界面"
              : view === "channel"
                ? `频道节目界面（${selectedChannel?.name ?? ""}）`
                : view === "recent"
                  ? "最近播放界面"
                  : view === "audioFiles"
                    ? "音频文件空间管理界面"
                    : "播放界面";
      const programNote = program
        ? `；当前节目「${program.title}」（${program.author}），${playing ? "正在播放" : "已暂停"}，进度 ${fmt(position)} / ${fmt(program.durationSec)}`
        : "；当前没有打开节目";
      return api.sendChatMessage({
        text,
        context: `用户在${viewLabel}${programNote}。`,
      });
    },
    onSuccess: () => {
      setChatDraft("");
      setChatError("");
      void queryClient.invalidateQueries({ queryKey: ["chat"] });
      // Muse 可能顺手改了收藏/设置，稍后刷新一遍界面数据。
      window.setTimeout(() => refreshLibrary(), 8000);
    },
    onError: () => {
      setChatError("这句话这次没发出去，检查一下网络再发一次。");
    },
  });
  const submitChat = useCallback(() => {
    // 同 closeChat：刚打开瞬间的余波点击不能把草稿误发出去。
    if (Date.now() - chatOpenedAtRef.current < 400) return;
    const text = chatDraft.trim();
    if (!text) {
      setChatError("先写一句话，或者用键盘上的麦克风说一句，再点发送。");
      return;
    }
    if (sendChat.isPending) return;
    sendChat.mutate(text);
  }, [chatDraft, sendChat]);

  // v6.6 小气泡一键拷贝（补救路径）：备好清单那条回复下面的
  // 按钮，点一下把指令文字拷到剪贴板。成功按钮原地变「已
  // 拷贝」+ 顶部横幅明明白白提示下一步；失败如实提示，并
  // 在按钮下面展开指令文字供长按全选手动拷贝。
  const copyChatInstruction = useCallback(
    async (messageId: number, copyText: string) => {
      const copied = await copyTextToClipboard(copyText);
      // v6.8：做分享链接的备好清单下面也是这个按钮，提示
      // 文字按指令类型分开写，别把分享说成发附件。
      const isShare = copyText.startsWith("把听油管备好的节目做成分享链接");
      if (copied) {
        setCopiedMessageId(messageId);
        setCopyFallbackId(null);
        try {
          navigator.vibrate?.(40);
        } catch {
          // 震不了就算了
        }
        setCopyNotice({
          kind: "ok",
          text: isShare
            ? "✓ 拷贝成功！指令文字已复制到剪贴板，分享链接还没有生成。现在退出听油管，回到 Muse 聊天室，长按输入框粘贴并发送，Muse 就会把备好的音频做成分享链接发回聊天，你再把链接转给亲友。"
            : "✓ 拷贝成功！指令文字已复制到剪贴板，还没有发到聊天。现在退出听油管，回到 Muse 聊天室，长按输入框粘贴并发送，Muse 就会逐档发节目名和音频附件，点附件息屏听。",
        });
      } else {
        setCopiedMessageId(null);
        setCopyFallbackId(messageId);
        setCopyNotice({
          kind: "bad",
          text: isShare
            ? "✕ 自动拷贝没成功（iPhone 可能限制网页写剪贴板），分享链接还没有生成。指令文字已展开在按钮下面：长按文字、全选、拷贝，再回 Muse 聊天室粘贴发送，Muse 就会把分享链接发回聊天。"
            : "✕ 自动拷贝没成功（iPhone 可能限制网页写剪贴板）。指令文字已展开在按钮下面：长按文字、全选、拷贝，再回 Muse 聊天室粘贴发送。想立刻息屏听，也可以用「下载到本地」存到手机「文件」点开听。",
        });
      }
    },
    [],
  );

  const clearChat = useMutation({
    mutationFn: () => api.clearChatMessages({}),
    onSuccess: () => {
      setConfirmClearChat(false);
      void queryClient.invalidateQueries({ queryKey: ["chat"] });
    },
    onError: () => setChatError("聊天记录这次没清掉，再点一次试试。"),
  });

  // 气泡拖动：按住拖到任意位置松手停住（位置记住），轻点打开小窗口。
  const onBubblePointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    bubbleDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onBubblePointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = bubbleDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 8) drag.moved = true;
    if (!drag.moved) return;
    const size = 56;
    setBubblePos({
      x: Math.min(Math.max(8, drag.originX + dx), window.innerWidth - size - 8),
      y: Math.min(
        Math.max(8, drag.originY + dy),
        window.innerHeight - size - 8,
      ),
    });
  };
  const onBubblePointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = bubbleDragRef.current;
    bubbleDragRef.current = null;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.moved) {
      setBubblePos((pos) => {
        if (pos) {
          try {
            localStorage.setItem("youguan-chat-bubble-pos", JSON.stringify(pos));
          } catch {
            // 忽略
          }
        }
        return pos;
      });
    } else {
      openChat();
    }
  };

  const segments: Segment[] = program?.segments ?? [];
  const duration = program?.durationSec ?? 0;
  const currentCategory =
    categoryView === null
      ? null
      : (categories.find((c) => c.id === categoryView) ?? null);
  // 当前这一层：子分类 + 直接放在这一层的节目（顶层 categoryId 为 0）。
  // 最外层「AI推荐」文件夹排在最前面。
  const subCategories = categories
    .filter((c) => c.parentId === (categoryView ?? 0))
    .sort((a, b) => Number(b.isAi) - Number(a.isAi));
  // 放在当前分类下面的频道文件夹（v6.2）：频道当文件夹处理，
  // 移到某分类下面后在这里显示，点进去是同一套节目列表。
  // 最外层不重复显示（parentCategoryId 0 的在频道收藏里）。
  const channelFoldersHere =
    categoryView === null
      ? []
      : favChannels.filter((ch) => ch.parentCategoryId === categoryView);
  const isAiView = Boolean(currentCategory?.isAi);
  const displayedPrograms = favPrograms.filter(
    (p) => p.categoryId === (categoryView ?? 0),
  );
  /** 分类完整路径，如「学英语 / 听力」，移到分类/选文件夹时区分同名分类。 */
  const categoryPath = useCallback(
    (id: number): string => {
      const names: string[] = [];
      let cursor: number | undefined = id;
      const seen = new Set<number>();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const found: Category | undefined = categories.find(
          (c) => c.id === cursor,
        );
        if (!found) break;
        names.unshift(found.name);
        cursor = found.parentId;
      }
      return names.join(" / ");
    },
    [categories],
  );
  const favProgramsRef = useRef<FavProgram[]>([]);
  favProgramsRef.current = favPrograms;
  const categoryPathRef = useRef(categoryPath);
  categoryPathRef.current = categoryPath;

  const channelProgramsQuery = useQuery({
    queryKey: ["channelPrograms", selectedChannel?.channelId, channelSort],
    queryFn: () =>
      api.getChannelPrograms({
        channelId: selectedChannel?.channelId ?? "",
        sort: channelSort,
      }),
    enabled: view === "channel" && Boolean(selectedChannel),
  });

  // 设置（云端缓存上限 + AI推荐）：打开空间就取，设置面板显示用。
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
  });

  // 打开设置面板时把当前数值填进输入框。
  useEffect(() => {
    if (showSettings && settingsQuery.data) {
      setCacheLimitText(String(settingsQuery.data.cacheLimitMb));
      setProgramLimitText(String(settingsQuery.data.programLimit));
      setAiRecommendChecked(settingsQuery.data.aiRecommendEnabled);
      // 用户已经在框里打字了就别用服务端旧值盖掉。
      if (!aiCriteriaDirtyRef.current) {
        setAiCriteriaText(settingsQuery.data.aiRecommendCriteria);
      }
    }
  }, [showSettings, settingsQuery.data]);

  // 打开设置时读播放诊断记录（v5.0）：息屏停住/恢复的每一步
  // 都记在手机本地，设置里直接能看，不用猜停在哪一步。v6.2
  // 再读最近页面错误（youguan-last-error）和异常重载标记，
  // 突然跳回首页/重载时能对上是不是页面出错或被系统回收。
  useEffect(() => {
    if (!showSettings) return;
    try {
      const raw = localStorage.getItem("yg-stall-events-v1");
      const list = raw ? (JSON.parse(raw) as StallEventView[]) : [];
      setStallEventsView(Array.isArray(list) ? list.slice(-15).reverse() : []);
    } catch {
      setStallEventsView([]);
    }
    try {
      const raw = localStorage.getItem("youguan-last-error");
      const parsed = raw
        ? (JSON.parse(raw) as {
            message?: string;
            at?: number;
            view?: string;
            positionSec?: number;
          })
        : null;
      setLastErrorView(
        parsed?.message
          ? {
              message: parsed.message,
              at: parsed.at ?? 0,
              view: parsed.view ?? "",
              positionSec: parsed.positionSec ?? 0,
            }
          : null,
      );
    } catch {
      setLastErrorView(null);
    }
    try {
      const raw = localStorage.getItem(ABNORMAL_RELOAD_KEY);
      const parsed = raw
        ? (JSON.parse(raw) as {
            at?: number;
            fromView?: string;
            detail?: string;
          })
        : null;
      setAbnormalReloadView(
        parsed?.at
          ? {
              at: parsed.at,
              fromView: parsed.fromView ?? "",
              detail: parsed.detail ?? "",
            }
          : null,
      );
    } catch {
      setAbnormalReloadView(null);
    }
  }, [showSettings]);

  // 旧版本地音频一次性清理（v5.4 退回 5.0）：5.1/5.2 把完整音频
  // 落盘存进 IndexedDB files 库，5.4 不再这样存。打开空间时把旧
  // 文件和元数据清掉、清服务端旧标记（收藏/频道/分类/最近播放
  // 不动，封面 covers 库保留）；清了几档如实提示。之后播放只用
  // 手机内存临时副本，退出空间释放。
  const legacyLocalCleanedRef = useRef(false);
  useEffect(() => {
    if (legacyLocalCleanedRef.current) return;
    legacyLocalCleanedRef.current = true;
    void (async () => {
      try {
        const keys = await spaceLocalKeys().catch(() => [] as string[]);
        let metaIds: string[] = [];
        try {
          const raw = localStorage.getItem(SPACE_LOCAL_META_KEY);
          const parsed = raw ? (JSON.parse(raw) as unknown) : null;
          if (parsed && typeof parsed === "object") {
            metaIds = Object.keys(parsed as Record<string, unknown>);
          }
        } catch {
          metaIds = [];
        }
        const ids = [...new Set([...keys, ...metaIds])].filter((id) =>
          /^[\w-]{11}$/.test(id),
        );
        if (ids.length === 0) return;
        for (const id of keys) {
          await spaceLocalDelete(id).catch(() => undefined);
        }
        try {
          localStorage.removeItem(SPACE_LOCAL_META_KEY);
        } catch {
          // 忽略
        }
        for (let i = 0; i < ids.length; i += 500) {
          await api
            .clearStoredLocallyMark({ videoIds: ids.slice(i, i + 500) })
            .catch(() => undefined);
        }
        setListNote(
          `已清除旧版存在手机本地的节目音频 ${ids.length} 档（5.4 起不再把音频存进手机本地存储，播放用内存临时副本）；节目收藏、频道收藏和最近播放都保留，再听时重新从云端取。`,
        );
        void queryClient.invalidateQueries({ queryKey: ["library"] });
        void queryClient.invalidateQueries({ queryKey: ["audioFiles"] });
        void queryClient.invalidateQueries({ queryKey: ["recentPlayed"] });
        void queryClient.invalidateQueries({ queryKey: ["channelPrograms"] });
      } catch {
        // 清理不了不挡使用，下次打开再清。
      }
    })();
  }, [queryClient]);

  // 分类被删/改名后，正在看的分类不存在了就回到节目收藏顶层。
  useEffect(() => {
    if (
      view === "programs" &&
      categoryView !== null &&
      libraryQuery.data &&
      !categories.some((c) => c.id === categoryView)
    ) {
      setCategoryView(null);
      setSelectedPrograms(new Set());
    }
  }, [view, categoryView, categories, libraryQuery.data]);

  const refreshLibrary = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["library"] });
    void queryClient.invalidateQueries({ queryKey: ["channelPrograms"] });
    void queryClient.invalidateQueries({ queryKey: ["downloadJobs"] });
    void queryClient.invalidateQueries({ queryKey: ["recentPlayed"] });
    void queryClient.invalidateQueries({ queryKey: ["audioFiles"] });
  }, [queryClient]);

  // 云端队列进度变化（边播边下/预下载）时刷新清单，让每行预下载
  // 百分比随之涨到 100%，不用重开空间。正在播的这档进度变化时，
  // 还把云端已下载的段同步回播放页打勾（v3.7：以前播放页只显示
  // 客户端预取的后两三段打勾，云端下完全部段也不更新，看起来像
  // 只下载了两三段）。
  const jobProgressRef = useRef("");
  const jobStatusRef = useRef("");
  useEffect(() => {
    const signature = downloadJobs
      .map((j) => `${j.id}:${j.status}:${j.doneSegments}/${j.totalSegments}`)
      .join("|");
    const statusSignature = downloadJobs
      .map((j) => `${j.id}:${j.status}`)
      .join("|");
    if (jobProgressRef.current && jobProgressRef.current !== signature) {
      // 清单整表只在任务状态变化（完成/停止等）时刷新；单纯段数
      // 进展时清单行百分比直接用队列进度显示，不整表重取重渲染，
      // 减少播放中的网络和渲染负担。
      if (jobStatusRef.current !== statusSignature) {
        void queryClient.invalidateQueries({ queryKey: ["library"] });
        void queryClient.invalidateQueries({ queryKey: ["channelPrograms"] });
        void queryClient.invalidateQueries({ queryKey: ["recentPlayed"] });
        void queryClient.invalidateQueries({ queryKey: ["audioFiles"] });
      }
      const currentId = programRef.current?.videoId;
      if (currentId && downloadJobs.some((j) => j.videoId === currentId)) {
        void syncReadyRef.current?.(currentId);
      }
    }
    jobProgressRef.current = signature;
    jobStatusRef.current = statusSignature;
  }, [downloadJobs, queryClient]);

  const toggleFavProgram = useMutation({
    mutationFn: (args: {
      videoId: string;
      title?: string;
      author?: string;
      authorId?: string;
      durationSec?: number;
      published?: number;
    }) => api.toggleFavoriteProgram(args),
    onSuccess: (res, args) => {
      setFavNote(res.message);
      setListNote(res.message);
      if (programRef.current?.videoId === args.videoId) {
        programRef.current = {
          ...programRef.current,
          isFavoriteProgram: res.favorited,
        };
        setProgram(programRef.current);
      }
      refreshLibrary();
    },
    onError: () => {
      setFavNote("收藏没保存上，检查网络后再试。");
      setListNote("收藏没保存上，检查网络后再试。");
    },
  });

  const toggleFavChannel = useMutation({
    mutationFn: (args: { channelId: string; name?: string }) =>
      api.toggleFavoriteChannel(args),
    onSuccess: (res, args) => {
      setFavNote(res.message);
      if (programRef.current?.authorId === args.channelId) {
        programRef.current = {
          ...programRef.current,
          isFavoriteChannel: res.favorited,
        };
        setProgram(programRef.current);
      }
      setChannelCandidates((prev) =>
        prev.map((c) =>
          c.channelId === args.channelId
            ? { ...c, alreadyFavorite: res.favorited }
            : c,
        ),
      );
      refreshLibrary();
    },
    onError: () => setFavNote("收藏没保存上，检查网络后再试。"),
  });

  const favoriteLink = useMutation({
    mutationFn: (value: string) => api.favoriteLink({ url: value }),
    onSuccess: (res) => {
      setLinkFavNote(res.message);
      refreshLibrary();
    },
    onError: () => setLinkFavNote("加入收藏时网络出错，稍后再点一次。"),
  });

  const createCategory = useMutation({
    mutationFn: (args: { name: string; parentId: number }) =>
      api.createCategory(args),
    onSuccess: (res) => {
      setListNote(res.message);
      setShowNewCategory(false);
      setNewCategoryName("");
      refreshLibrary();
    },
    onError: () => setListNote("分类没建上，检查网络后再试。"),
  });

  const renameCategory = useMutation({
    mutationFn: (args: { id: number; name: string }) => api.renameCategory(args),
    onSuccess: (res) => {
      setListNote(res.message);
      if (res.ok) setShowRenameCategory(false);
      refreshLibrary();
    },
    onError: () => setListNote("改名没保存上，检查网络后再试。"),
  });

  const deleteCategory = useMutation({
    mutationFn: (id: number) => api.deleteCategory({ id }),
    onSuccess: (res, id) => {
      setListNote(res.message);
      setConfirmDeleteCategory(false);
      // 回到上一层（里面的节目和子分类也回到了上一层）。
      const parentId = categories.find((c) => c.id === id)?.parentId ?? 0;
      setCategoryView(parentId === 0 ? null : parentId);
      setSelectedPrograms(new Set());
      refreshLibrary();
    },
    onError: () => setListNote("分类没删掉，检查网络后再试。"),
  });

  const moveCategory = useMutation({
    mutationFn: (args: { id: number; parentId: number }) =>
      api.moveCategory(args),
    onSuccess: (res) => {
      setListNote(res.message);
      if (res.ok) setShowMoveCategory(false);
      refreshLibrary();
    },
    onError: () => setListNote("分类没移成，检查网络后再试。"),
  });

  const movePrograms = useMutation({
    mutationFn: (args: { videoIds: string[]; categoryId: number }) =>
      api.moveProgramsToCategory(args),
    onSuccess: (res) => {
      setListNote(res.message);
      setShowMovePanel(false);
      setSelectedPrograms(new Set());
      refreshLibrary();
    },
    onError: () => setListNote("移动没保存上，检查网络后再试。"),
  });

  const addProgramsToFavorites = useMutation({
    mutationFn: (args: {
      programs: {
        videoId: string;
        title: string;
        author: string;
        authorId: string;
        durationSec: number;
        published: number;
      }[];
      categoryId: number;
      createCategoryName?: string;
    }) => api.addProgramsToFavorites(args),
    onSuccess: (res) => {
      setFavNote(res.message);
      setListNote(res.message);
      setShowAddChooser(false);
      if (res.ok) setSelectedChannelPrograms(new Set());
      refreshLibrary();
    },
    onError: () => setFavNote("移动节目时网络出错，稍后再点一次。"),
  });

  // 频道文件夹上方四个按钮（v6.2）：频道改名只改显示名、移动
  // 分类把频道文件夹移到别的分类下面、删除分类取消收藏频道。
  const renameChannel = useMutation({
    mutationFn: (args: { channelId: string; name: string }) =>
      api.renameFavoriteChannel(args),
    onSuccess: (res) => {
      setListNote(res.message);
      setFavNote(res.message);
      if (res.ok) {
        setShowRenameChannel(false);
        setSelectedChannel((prev) =>
          prev ? { ...prev, name: res.name, trueName: res.trueName } : prev,
        );
      }
      refreshLibrary();
    },
    onError: () => setListNote("频道改名没保存上，检查网络后再试。"),
  });

  const moveChannel = useMutation({
    mutationFn: (args: { channelId: string; parentCategoryId: number }) =>
      api.moveFavoriteChannel(args),
    onSuccess: (res, args) => {
      setListNote(res.message);
      setFavNote(res.message);
      if (res.ok) {
        setShowMoveChannel(false);
        setSelectedChannel((prev) =>
          prev
            ? {
                ...prev,
                parentCategoryId: res.parentCategoryId,
                origin: res.parentCategoryId > 0 ? "programs" : "channels",
              }
            : prev,
        );
        // 返回去向跟着新位置走：移到分类下面，返回就回那个分类；
        // 移回顶层，返回频道收藏。
        setCategoryView(
          args.parentCategoryId > 0 ? args.parentCategoryId : null,
        );
      }
      refreshLibrary();
    },
    onError: () => setListNote("频道文件夹没移成，检查网络后再试。"),
  });

  const deleteChannel = useMutation({
    mutationFn: (channelId: string) =>
      api.deleteFavoriteChannel({ channelId }),
    onSuccess: (res) => {
      setConfirmDeleteChannel(false);
      if (res.ok) {
        const origin = selectedChannelRef.current?.origin ?? "channels";
        setSelectedChannel(null);
        setSelectedChannelPrograms(new Set());
        setShowRenameChannel(false);
        setShowMoveChannel(false);
        setShowAddChooser(false);
        if (playerReturnRef.current === "channel") {
          setPlayerReturn(origin === "programs" ? "programs" : "input");
        }
        setView(origin === "programs" ? "programs" : "channels");
      }
      setListNote(res.message);
      setFavNote(res.message);
      refreshLibrary();
    },
    onError: () => setListNote("频道文件夹没删掉，检查网络后再试。"),
  });

  /** 正在听的节目音频被清掉时停下来，并清掉手机上记的这档分段表
   *  （里面有已删片段/整档的旧地址），免得播到没下载的段时对不上；
   *  下次点播放重新取。清已下载和清除音频文件共用。 */
  const stopClearedProgram = useCallback(
    (videoIds: string[]) => {
      for (const videoId of videoIds) {
        // 本地增量拼接数据一并删（v4.7），不留已清节目的声音。
        clearAssembly(videoId);
        // 待切换到完整文件的等待一并取消（v4.8），文件已清。
        clearPendingMergedSwap(videoId);
        try {
          localStorage.removeItem(`yg-program-${videoId}`);
        } catch {
          // 忽略
        }
      }
      if (
        !programRef.current ||
        !videoIds.includes(programRef.current.videoId)
      ) {
        return;
      }
      wantPlayRef.current = false;
      if (mergedRetryRef.current?.timer) {
        clearTimeout(mergedRetryRef.current.timer);
      }
      mergedRetryRef.current = null;
      switchRecoveryRef.current = null;
      clearPlaybackSession();
      clearSwitchTimer();
      standbyFetchSeqRef.current += 1;
      standbyPrepRef.current = null;
      mergedRef.current = null;
      setMergedMode(false);
      setMergedPartialThroughSec(null);
      mergedPrepRef.current = "";
      revokeMergedLocal();
      revokeSlotBlob(0);
      revokeSlotBlob(1);
      for (const el of audioRefs.current) el?.pause();
      standbySegRef.current = -1;
      standbyUrlRef.current = "";
      setWaitingSeg(null);
      waitingSegRef.current = null;
      stalledRef.current = null;
      setPlaying(false);
      queueRef.current = null;
      setQueueInfo(null);
      programRef.current = null;
      setProgram(null);
      loadedSegRef.current = -1;
      segUrlsRef.current = new Map();
      inflightRef.current = new Map();
      setReadySet(new Set());
      setPosition(0);
      setCurrentSeg(0);
      currentSegRef.current = 0;
    },
    [
      clearAssembly,
      clearPendingMergedSwap,
      clearPlaybackSession,
      clearSwitchTimer,
      revokeMergedLocal,
      revokeSlotBlob,
      setReadySet,
    ],
  );

  const clearCache = useMutation({
    mutationFn: (videoIds: string[]) => api.clearProgramCache({ videoIds }),
    onSuccess: (res, videoIds) => {
      setListNote(res.message);
      setConfirmClear(false);
      setSelectedPrograms(new Set());
      setSelectedChannelPrograms(new Set());
      stopClearedProgram(videoIds);
      refreshLibrary();
    },
    onError: () => setListNote("清缓存时网络出错，稍后再点一次。"),
  });

  /** 音频文件空间管理「删除服务端整档/片段」：用户主动管理服务
   *  端整档，只删选中节目的服务端音频（片段和整档），收藏/分类/
   *  最近播放保留；还在后台下载的服务端会先停掉任务。删完列表
   *  刷新、百分比归零。下载到手机/发到聊天不会调用这里。 */
  const clearAudioFiles = useMutation({
    mutationFn: (videoIds: string[]) => api.clearAudioFiles({ videoIds }),
    onSuccess: (res, videoIds) => {
      setAudioNote(res.message);
      setConfirmClearAudio(false);
      setSelectedAudioFiles(new Set());
      stopClearedProgram(videoIds);
      refreshLibrary();
    },
    onError: () =>
      setAudioNote("删除服务端整档/片段时网络出错，稍后再点一次。"),
  });

  /** 节目收藏分类上方「删除节目」（v6.3，用户定）：删除当前勾
   *  选的节目，连服务端那边的内容（节目收藏、最近播放、整档/
   *  片段、封面）一起删。频道下面没有这个功能——频道节目是
   *  刷出来的、不是记录在服务器上的内容。正在听的被删就停下
   *  来（stopClearedProgram），已下载到手机的那份不受影响。 */
  const deletePrograms = useMutation({
    mutationFn: (videoIds: string[]) =>
      api.deleteFavoritePrograms({ videoIds }),
    onSuccess: (res, videoIds) => {
      setListNote(res.message);
      setConfirmDeleteProgramsKey("");
      setSelectedPrograms(new Set());
      stopClearedProgram(videoIds);
      refreshLibrary();
    },
    onError: () => setListNote("删除节目时网络出错，稍后再点一次。"),
  });

  const updateSettings = useMutation({
    mutationFn: (args: {
      cacheLimitMb: number;
      programLimit: number;
      aiRecommendEnabled: boolean;
      aiRecommendCriteria: string;
    }) => api.updateSettings(args),
    onSuccess: (res) => {
      aiCriteriaDirtyRef.current = false;
      setAiCriteriaText(res.aiRecommendCriteria);
      setSettingsError("");
      setSettingsNote(res.message);
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      refreshLibrary();
    },
    onError: () => setSettingsError("设置没保存上，检查网络后再试。"),
  });

  const saveSettings = useCallback(() => {
    const cacheLimitMb = Number(cacheLimitText);
    const programLimit = Number(programLimitText);
    if (
      cacheLimitText.trim() === "" ||
      !Number.isInteger(cacheLimitMb) ||
      cacheLimitMb < 0
    ) {
      setSettingsError("服务端音频总存储上限要填 0 或正整数（单位 MB，0 表示不限制；默认 3072 MB，即 3GB）。");
      return;
    }
    if (
      programLimitText.trim() === "" ||
      !Number.isInteger(programLimit) ||
      programLimit < 0
    ) {
      setSettingsError("服务端保存节目上限要填 0 或正整数（单位档，0 表示不限制；默认 300 档）。");
      return;
    }
    setSettingsError("");
    setSettingsNote("");
    updateSettings.mutate({
      cacheLimitMb,
      programLimit,
      aiRecommendEnabled: aiRecommendChecked,
      aiRecommendCriteria: aiCriteriaText.trim(),
    });
  }, [
    cacheLimitText,
    programLimitText,
    aiRecommendChecked,
    aiCriteriaText,
    updateSettings,
  ]);

  const markAiSeen = useMutation({
    mutationFn: () => api.markAiRecommendationsSeen({}),
    onSuccess: () => refreshLibrary(),
    onError: () => undefined,
  });

  const requestAi = useMutation({
    mutationFn: () => api.requestAiRecommendations({}),
    onSuccess: (res) => {
      setListNote(res.message);
      refreshLibrary();
    },
    onError: () =>
      setListNote("这次没能启动后台查找，检查网络后再点「现在找一找」。"),
  });

  /** 打开一个分类文件夹；打开「AI推荐」时把推荐标为已看。 */
  const openCategory = useCallback(
    (category: Category) => {
      setListNote("");
      setCategoryView(category.id);
      setSelectedPrograms(new Set());
      setShowMovePanel(false);
      setConfirmClear(false);
      setShowNewCategory(false);
      setShowRenameCategory(false);
      setConfirmDeleteCategory(false);
      setConfirmDeleteProgramsKey("");
      setShowMoveCategory(false);
      setView("programs");
      if (category.isAi) markAiSeen.mutate();
    },
    [markAiSeen],
  );

  const searchChannels = useMutation({
    mutationFn: (query: string) => api.searchChannels({ query }),
    onSuccess: (res) => {
      setChannelCandidates(res.channels);
      setFavNote(res.message);
    },
    onError: () => setFavNote("查找频道时网络出错，稍后再试。"),
  });

  /** 清掉整档续播重试（用户暂停、换节目、已经出声时）。 */
  const clearMergedRetry = useCallback(() => {
    const state = mergedRetryRef.current;
    if (state?.timer) clearTimeout(state.timer);
    mergedRetryRef.current = null;
  }, []);

  /** 整档已装进播放器、意图为真但没真出声时自动重试续播
   *  （v4.2，v4.5 不放弃，v4.7 超时验证+停滞重装）：立刻试一
   *  次，没出声等 canplay 立刻再试，之后 0.6/1.5/3/6/10/15/
   *  30 秒退避、30 秒一轮持续试到出声或用户暂停。以前退避用
   *  完就停下等手动点，冷启动卡死正是这么停住的。失败计数按
   *  实际出声时长：中间出声满 4 秒就清零。重试期间播放键显示
   *  暂停图形（waitingSeg），点它取消等待，用户暂停后绝不自
   *  动出声。v4.7：每轮 play() 带超时验证（挂住不返回、或
   *  resolve 了位置却不前进都算停滞并记到本地），停滞后下一
   *  轮先 load() 重装完整文件、定位到停下处再播——E262 在原
   *  段界 8:29 提前 ended、自动续播推进约 30 秒停在 8:59 不
   *  自愈，拖动/切走切回（都是重装）才恢复，自动路也要会重
   *  装。opts.reload=true（看门狗判定位置停滞、续播验证失败
   *  时）不等退避、立刻重装续播。 */
  const scheduleMergedPlayRetry = useCallback(
    (
      videoId: string,
      url: string,
      opts?: {
        reset?: boolean;
        statusMessage?: string;
        reload?: boolean;
        reloadStatusMessage?: string;
      },
    ) => {
      // v5.0 恢复优先本地文件：完整文件已备到手机时，重装/
      // 续播用本地文件，不再反复重装同一条息屏会断的云端流；
      // 还没备好就顺手启动后台备文件，下一次恢复就能用上。
      if (
        mergedRef.current?.videoId === videoId &&
        !mergedRef.current.partialThroughSec &&
        !isMergedCoolingDown(videoId)
      ) {
        if (
          mergedLocalVideoIdRef.current === videoId &&
          mergedLocalUrlRef.current &&
          url !== mergedLocalUrlRef.current
        ) {
          url = mergedLocalUrlRef.current;
          mergedRef.current = {
            ...mergedRef.current,
            url,
            local: true,
          };
          setMergedPlayingLocal(true);
        } else if (!mergedRef.current.local) {
          ensureMergedLocalWhole(videoId, url);
        }
      }
      const existing = mergedRetryRef.current;
      if (
        existing &&
        existing.videoId === videoId &&
        existing.url === url &&
        !opts?.reset
      ) {
        if (opts?.statusMessage) existing.statusMessage = opts.statusMessage;
        if (opts?.reloadStatusMessage) {
          existing.reloadStatusMessage = opts.reloadStatusMessage;
        }
        if (opts?.reload) existing.needsReload = true;
        // 中间实际出声满 4 秒：连续失败计数清零，重新快退避。
        if (audibleTotalSec(videoId) - existing.lastAudibleTotal >= 4) {
          existing.attempts = 0;
          existing.lastAudibleTotal = audibleTotalSec(videoId);
        }
        if (existing.inFlight) {
          // 这一轮正在试：needsReload 已记下，这轮若停滞，下一
          // 轮退避重试会先重装；这轮真出声了就不用重装。
          return;
        }
        if (existing.timer) {
          if (!opts?.reload) return;
          // 判定停滞要重装：不等退避计时，立刻试。
          clearTimeout(existing.timer);
          existing.timer = null;
        }
      } else {
        if (existing?.timer) clearTimeout(existing.timer);
        mergedRetryRef.current = {
          videoId,
          url,
          attempts: 0,
          lastAudibleTotal: audibleTotalSec(videoId),
          inFlight: false,
          timer: null,
          statusMessage: opts?.statusMessage,
          reloadStatusMessage: opts?.reloadStatusMessage,
          needsReload: opts?.reload ?? false,
        };
      }
      const state = mergedRetryRef.current;
      if (!state) return;
      const attempt = async (): Promise<void> => {
        if (mergedRetryRef.current !== state) return;
        if (
          programRef.current?.videoId !== videoId ||
          mergedRef.current?.videoId !== videoId ||
          mergedRef.current.url !== url ||
          !wantPlayRef.current
        ) {
          return;
        }
        let audio = activeAudio();
        if (!audio) return;
        if (!audio.paused && !state.needsReload) {
          clearMergedRetry();
          setPlaying(true);
          setWaitingSeg(null);
          waitingSegRef.current = null;
          return;
        }
        if (state.inFlight) return;
        state.inFlight = true;
        state.attempts += 1;
        const reloading = state.needsReload;
        state.needsReload = false;
        ensureAudibleOutput(audio);
        if (reloading) {
          // 息屏重装是静音前进嫌疑动作（v4.8）：记下，亮屏
          // 回来强制重装续播验证一次。声音已停住才走到重装，
          // 息屏不重装会一直没声，所以恢复照常、亮屏再验。
          markHiddenSwitchRisk("merged-reload");
          // 重装完整文件清掉假死/出错状态（v4.7，v4.9 改备用
          // 播放器预装切换）：完整文件先装进备用播放器定位到
          // 停下处，备好一次切换过去续播，不在当前播放器上
          // load() 把位置清成 0、息屏 play() 挂住停到亮屏。
          // 备用备不好才退回当前播放器 load() 重装（等元数
          // 据/canplay 到、或最多 1.5 秒，再定位续播）。
          // 声音还在播时（亮屏验证）不把界面打成暂停/等待：
          // 备用播放器预装期间当前声音照常出，切换瞬间才换。
          if (audio.paused) {
            setPlaying(false);
            setWaitingSeg(currentSegRef.current);
            waitingSegRef.current = currentSegRef.current;
          }
          setStatus(
            state.reloadStatusMessage ??
              (mergedRef.current?.partialThroughSec
                ? "本地拼接的连续声音停住了，正在自动重装、从停下处续播（停滞已记录在本地）…"
                : "完整文件停住了，正在自动重装、从停下处续播（停滞已记录在本地）…"),
          );
          const prepared = await prepareStandbySwap(
            url,
            () =>
              Math.max(positionRef.current, estimatedPosition()),
            {
              expectedDurationSec: programRef.current?.durationSec,
              isStillValid: () =>
                mergedRetryRef.current === state &&
                programRef.current?.videoId === videoId &&
                mergedRef.current?.url === url &&
                wantPlayRef.current,
            },
          );
          if (prepared && swapToPreparedStandby(prepared)) {
            audio = prepared;
            recordStallEvent(
              "merged-reload-standby-swap",
              `attempt=${state.attempts}`,
            );
          } else {
            recordStallEvent(
              "merged-reload-standby-fallback",
              `attempt=${state.attempts}`,
            );
            const fallbackAudio = audio;
            await new Promise<void>((resolve) => {
              let done = false;
              const once = () => {
                if (done) return;
                done = true;
                resolve();
              };
              fallbackAudio.addEventListener("loadedmetadata", once, {
                once: true,
              });
              fallbackAudio.addEventListener("canplay", once, {
                once: true,
              });
              try {
                fallbackAudio.load();
              } catch {
                once();
              }
              setTimeout(once, 1_500);
            });
          }
          if (
            mergedRetryRef.current !== state ||
            programRef.current?.videoId !== videoId ||
            mergedRef.current?.url !== url ||
            !wantPlayRef.current
          ) {
            state.inFlight = false;
            return;
          }
        }
        // 切换/重装时定位可能没设上（元数据还没到）：出声前把
        // 位置对齐到停下的地方（v4.5 用出声估算位置，
        // currentTime 卡在 0 时也不从头播；重装后 currentTime
        // 回到 0、与目标差得远时也要定位回去），不跳过段口后
        // 面的内容。文件时长被误报得比节目短很多时不拿它钳位
        // 置，免得定位到假结尾。元数据还没到就挂 loadedmetadata
        // 再定位一次。
        const alignPosition = () => {
          try {
            const target = Math.max(
              positionRef.current,
              estimatedPosition(),
            );
            const durationOk =
              Number.isFinite(audio.duration) &&
              audio.duration >
                (programRef.current?.durationSec ?? 0) * 0.8;
            if (
              target < (programRef.current?.durationSec ?? Infinity) - 2 &&
              audio.currentTime + 2 < target
            ) {
              audio.currentTime = durationOk
                ? Math.min(target, Math.max(0, audio.duration - 0.3))
                : target;
            }
          } catch {
            // 定位设不上先出声，timeupdate/估算时钟会把显示对齐
          }
        };
        if (audio.readyState >= 1) {
          alignPosition();
        } else {
          audio.addEventListener("loadedmetadata", alignPosition, {
            once: true,
          });
        }
        const result = await attemptPlayVerified(audio, videoId);
        state.inFlight = false;
        if (
          mergedRetryRef.current !== state ||
          programRef.current?.videoId !== videoId ||
          mergedRef.current?.url !== url ||
          !wantPlayRef.current
        ) {
          return;
        }
        if (result === "playing") {
          clearMergedRetry();
          setPlaying(true);
          setWaitingSeg(null);
          waitingSegRef.current = null;
          setStatus(
            state.statusMessage ??
              (mergedRef.current?.partialThroughSec
                ? "正在播放手机内存拼接的连续声音，后面继续下载拼接…"
                : "已下载完成，正在播放完整文件。"),
          );
          savePlaybackSession(true);
          return;
        }
        if (result === "aborted") return;
        // play() 挂住超时、被拒、或 resolve 了位置却不前进：
        // 记停滞事件到本地，下一轮先重装完整文件再播（被拒多
        // 半是语音聊天占用/自动播放限制，重装无害、退避照常）。
        recordStallEvent(
          result === "timeout"
            ? "merged-retry-play-timeout"
            : result === "stalled"
              ? "merged-retry-no-advance"
              : "merged-retry-play-rejected",
          `attempt=${state.attempts} reloading=${reloading}`,
        );
        state.needsReload = true;
        setPlaying(false);
        state.lastAudibleTotal = audibleTotalSec(videoId);
        // v4.5 不放弃：退避拉长到 30 秒一轮持续重试，直到出声
        // 或用户暂停（点播放键取消等待）。
        const delays = [600, 1_500, 3_000, 6_000, 10_000, 15_000, 30_000];
        const delay =
          delays[Math.min(state.attempts - 1, delays.length - 1)] ?? 30_000;
        setWaitingSeg(currentSegRef.current);
        waitingSegRef.current = currentSegRef.current;
        setStatus(
          state.attempts >= 4
            ? `${mergedRef.current?.partialThroughSec ? "本地拼接的连续声音" : "完整文件"}自动续播中（第 ${state.attempts} 次），不会放弃：确认已结束语音聊天，或点播放键暂停。`
            : `${mergedRef.current?.partialThroughSec ? "本地拼接的连续声音" : "完整文件"}这次没出声，正在自动重装重试续播…`,
        );
        savePlaybackSession(true);
        const retrySoon = () => {
          if (mergedRetryRef.current !== state) return;
          if (state.timer) {
            clearTimeout(state.timer);
            state.timer = null;
          }
          void attempt();
        };
        state.timer = setTimeout(retrySoon, delay);
        // 文件能播了就不等退避时间，立刻再试一次。
        audio.addEventListener("canplay", retrySoon, { once: true });
      };
      void attempt();
    },
    [
      activeAudio,
      attemptPlayVerified,
      audibleTotalSec,
      clearMergedRetry,
      ensureAudibleOutput,
      ensureMergedLocalWhole,
      estimatedPosition,
      isMergedCoolingDown,
      markHiddenSwitchRisk,
      prepareStandbySwap,
      recordStallEvent,
      savePlaybackSession,
      setStatus,
      swapToPreparedStandby,
    ],
  );

  /** 把下一段提前备好（v3.7 针对 iOS）：只靠 preload=auto + load()
   *  在 iPhone 上基本不真正下载（iOS 省流量、备用播放器没播过），
   *  段尾 play() 才开始取流解码，已打勾的段切换时还是断一下。
   *  现在把下一段的音频文件提前真正下载到手机内存（blob），下好
   *  后装进备用播放器，段尾直接播本地文件，不等网络。只备紧接
   *  着的下一段、只存一份（不和云端预加载双份缓冲占内存），
   *  blob 用完及时释放。下载到手机失败多半是云端拼好整档后片段
   *  已删（v4.2）：不再把失效地址装进备用播放器等段尾失败，立刻
   *  清掉它并强制同步查整档，整档拼好了就切过去；没整档则清掉
   *  地址，预取会经 getSegment 重新取这一段。 */
  const prepareStandby = useCallback(
    (videoId: string, index: number, url: string) => {
      if (programRef.current?.videoId !== videoId) return;
      // 待段界切完整文件（v4.8）：下一段不会再播，不备了，
      // 带宽留给后台取完整文件；已备好的备用段只作段尾定时
      // 触发，loadSegment 会先切完整文件、不播它。
      if (pendingMergedSwapRef.current?.videoId === videoId) return;
      if (index !== currentSegRef.current + 1) return;
      const standby = standbyAudio();
      if (!standby) return;
      const existing = standbyPrepRef.current;
      if (
        existing &&
        existing.videoId === videoId &&
        existing.index === index &&
        existing.sourceUrl === url
      ) {
        return;
      }
      const slot = 1 - activeAudioRef.current;
      const seq = (standbyFetchSeqRef.current += 1);
      standbyPrepRef.current = {
        videoId,
        index,
        sourceUrl: url,
        objectUrl: "",
        blobReady: false,
      };
      standbySegRef.current = index;
      standbyUrlRef.current = url;
      standby.muted = false;
      standby.volume = 1;
      standby.playbackRate = 1;
      standby.preload = "auto";
      revokeSlotBlob(slot);
      void (async () => {
        const stillRelevant = () =>
          seq === standbyFetchSeqRef.current &&
          programRef.current?.videoId === videoId &&
          currentSegRef.current + 1 === index &&
          slot !== activeAudioRef.current;
        try {
          const res = await fetch(url, { cache: "no-store" });
          if (!res.ok) throw new Error("segment fetch failed");
          const blob = await res.blob();
          standbyFetchFailedRef.current.delete(`${videoId}:${index}:${url}`);
          if (!stillRelevant()) return;
          const el = audioRefs.current[slot];
          if (!el) return;
          const objectUrl = URL.createObjectURL(blob);
          revokeSlotBlob(slot);
          blobUrlBySlotRef.current[slot] = objectUrl;
          blobVideoIdBySlotRef.current[slot] = videoId;
          standbyPrepRef.current = {
            videoId,
            index,
            sourceUrl: url,
            objectUrl,
            blobReady: false,
          };
          const markReady = () => {
            const prep = standbyPrepRef.current;
            if (prep && prep.objectUrl === objectUrl) prep.blobReady = true;
          };
          el.src = objectUrl;
          el.load();
          el.addEventListener("canplay", markReady, { once: true });
          el.addEventListener("loadeddata", markReady, { once: true });
          if (el.readyState >= 3) markReady();
        } catch {
          // 下载到手机失败（v4.2）：这个地址可能已被云端拼整档后
          // 删除。清掉手机上记的失效地址和备用播放器状态，立刻强
          // 制同步查整档——拼好了同步会切整档续播；没拼好预取会
          // 重新取这一段。同一失效地址只触发一次同步，免得同步
          // 又把同一地址装回来循环。
          if (!stillRelevant()) return;
          if (segUrlsRef.current.get(index) === url) {
            segUrlsRef.current.delete(index);
          }
          standbySegRef.current = -1;
          standbyUrlRef.current = "";
          standbyPrepRef.current = null;
          const failedKey = `${videoId}:${index}:${url}`;
          if (!standbyFetchFailedRef.current.has(failedKey)) {
            standbyFetchFailedRef.current.add(failedKey);
            void syncReadyRef.current?.(videoId, { force: true });
          }
        }
      })();
    },
    [revokeSlotBlob, standbyAudio],
  );

  /** 整档单文件起播/切换（v3.8，v4.7 本地增量拼接）：连续文件
   *  装进当前播放器，从 positionSec 处播。之后没有段间切换，进度
   *  就是文件位置，段号按位置推算只作显示。partialThroughSec 给
   *  了表示播的是手机本地已拼好的连续数据（还没拼满整档，拼到
   *  这一秒），播到附近换更长的连续文件；不给表示完整文件。切
   *  换失败（地址失效等）由 onAudioError 退回分段播放。 */
  const startMerged = useCallback(
    async (
      url: string,
      positionSec: number,
      autoplay: boolean,
      opts?: {
        local?: boolean;
        statusMessage?: string;
        partialThroughSec?: number;
      },
    ) => {
      const prog = programRef.current;
      let audio = activeAudio();
      if (!prog || !audio) return;
      // v5.0 已拼整档优先播手机内存文件：完整文件已备到内存
      // 就直接播内存文件（息屏不靠网络拉流）；还没备好先照常
      // 播云端整档出声、同时后台整份备到内存，备好再一次切
      // 过去（见 ensureMergedLocalWhole）。本地拼接还没拼满
      // （partialThroughSec）不走这条。
      if (
        !opts?.partialThroughSec &&
        !opts?.local &&
        !url.startsWith("blob:") &&
        !isMergedCoolingDown(prog.videoId)
      ) {
        if (
          mergedLocalVideoIdRef.current === prog.videoId &&
          mergedLocalUrlRef.current
        ) {
          url = mergedLocalUrlRef.current;
          opts = { ...opts, local: true };
        } else {
          ensureMergedLocalWhole(prog.videoId, url);
        }
      }
      clearSwitchTimer();
      // 已切入连续文件，待段界切换的等待作废（v4.8；段界切
      // 换执行时已先清掉并转交备好的完整文件，不会误释放）。
      clearPendingMergedSwap(prog.videoId);
      // v4.8：换文件前先查输出静音，muted/volume 异常改回，
      // 不让新文件一装上就时钟走、没声音。
      ensureAudibleOutput(audio);
      audio.playbackRate = 1;
      if (autoplay) {
        // 息屏换文件记风险标记（v4.8），亮屏回来强制重装
        // 续播验证；亮屏正常切换不记、不打扰。
        wantPlayRef.current = true;
        markHiddenSwitchRisk("start-merged");
      }
      // 切入连续文件后取消还在等段/取段的分段装载（v4.7），免
      // 得它取到段后又切回一段一段播，盖掉连续播放。
      const token = ++loadTokenRef.current;
      // v4.9 备用播放器预装切换：正在出声时切完整文件/本地
      // 拼接连续文件，不再在当前播放器上换 src（息屏换源后
      // play() 挂住、停到亮屏才恢复，位置还被清成 0）。新文
      // 件先装进备用播放器定位备好——待段界切换时等待期间
      // 已预装到段界，这里马上就绪——当前声音照常播，备好
      // 一次切换过去。备不好退回当前播放器换源的旧路。拖动
      // 到前面位置的目标不跟着估算位置往前跑。
      let effectivePos = positionSec;
      let standbyPrepared = false;
      if (autoplay && audio.src !== url) {
        const continuation =
          positionSec >=
          Math.max(positionRef.current, estimatedPosition()) - 1.5;
        const getPos = () =>
          continuation
            ? Math.max(
                positionSec,
                Math.min(
                  Math.max(positionRef.current, estimatedPosition()),
                  Math.max(0, prog.durationSec - 0.5),
                ),
              )
            : positionSec;
        const prepared = await prepareStandbySwap(url, getPos, {
          expectedDurationSec: prog.durationSec,
          timeoutMs: audio.paused ? 3_500 : 6_000,
          isStillValid: () =>
            token === loadTokenRef.current &&
            programRef.current?.videoId === prog.videoId &&
            wantPlayRef.current,
        });
        if (
          token !== loadTokenRef.current ||
          programRef.current?.videoId !== prog.videoId ||
          !wantPlayRef.current
        ) {
          return;
        }
        if (prepared && swapToPreparedStandby(prepared)) {
          audio = prepared;
          standbyPrepared = true;
          effectivePos = getPos();
          recordStallEvent(
            "start-merged-standby-swap",
            `pos=${effectivePos} partial=${opts?.partialThroughSec ?? ""}`,
          );
        } else {
          recordStallEvent(
            "start-merged-standby-fallback",
            `pos=${positionSec}`,
          );
        }
      }
      if (!standbyPrepared) {
        standbyFetchSeqRef.current += 1;
        standbyPrepRef.current = null;
        standbySegRef.current = -1;
        standbyUrlRef.current = "";
        const standby = standbyAudio();
        if (standby && !standby.paused) standby.pause();
      }
      mergedRef.current = {
        videoId: prog.videoId,
        url,
        local: opts?.local ?? false,
        partialThroughSec: opts?.partialThroughSec,
      };
      setMergedMode(true);
      setMergedPlayingLocal(opts?.local ?? false);
      setMergedPartialThroughSec(opts?.partialThroughSec ?? null);
      setWaitingSeg(null);
      waitingSegRef.current = null;
      stalledRef.current = null;
      wantPlayRef.current = autoplay;
      const segIndex = prog.segments.findIndex(
        (s) => effectivePos < s.startSec + s.durationSec,
      );
      const current =
        segIndex === -1 ? prog.segments.length - 1 : segIndex;
      currentSegRef.current = current;
      setCurrentSeg(current);
      loadedSegRef.current = current;
      positionRef.current = effectivePos;
      setPosition(effectivePos);
      resetClock(prog.videoId, effectivePos);
      freezeAudible();
      // 看门狗停滞计时从装载这一刻起算（v4.7）：给整档起播/
      // 定位留出约 6 秒，不拿上一段/上一档的旧前进时刻误判。
      watchdogRef.current.lastCurrentTime = effectivePos;
      watchdogRef.current.lastAdvanceMs = Date.now();
      watchdogRef.current.lastAudibleAdvanceMs = Date.now();
      watchdogRef.current.waitingSinceMs = null;
      watchdogRef.current.pausedSinceMs = null;
      if (audio.src !== url) {
        revokeSlotBlob(activeAudioRef.current);
        audio.src = url;
      }
      // 备用播放器已预装定位好（v4.9）就不再重复定位，免得
      // 切换瞬间又等一次 seek；没预装才在当前播放器上定位。
      if (
        !standbyPrepared ||
        Math.abs(audio.currentTime - effectivePos) > 0.6
      ) {
        const applyPosition = () => {
          try {
            // 文件时长被误报得比节目短很多时不拿它钳位置（v4.5），
            // 免得定位到假结尾、从头播或假装听完。
            const durationOk =
              Number.isFinite(audio.duration) &&
              audio.duration > prog.durationSec * 0.8;
            audio.currentTime = durationOk
              ? Math.min(effectivePos, Math.max(0, audio.duration - 0.3))
              : effectivePos;
          } catch {
            // 等 loadedmetadata 时再设一次
          }
        };
        applyPosition();
        audio.addEventListener("loadedmetadata", applyPosition, {
          once: true,
        });
      }
      if (autoplay) {
        // v4.2：play() 这次没出声也保留播放意图，canplay 后立刻
        // 重试、退避续播不放弃，不再把意图清掉停在段口。
        scheduleMergedPlayRetry(prog.videoId, url, {
          reset: true,
          statusMessage: opts?.statusMessage,
        });
      } else {
        clearMergedRetry();
        setStatus(opts?.statusMessage ?? "");
      }
      savePlaybackSession(true);
    },
    [
      activeAudio,
      clearMergedRetry,
      clearPendingMergedSwap,
      clearSwitchTimer,
      ensureAudibleOutput,
      ensureMergedLocalWhole,
      estimatedPosition,
      freezeAudible,
      isMergedCoolingDown,
      markHiddenSwitchRisk,
      prepareStandbySwap,
      recordStallEvent,
      resetClock,
      revokeSlotBlob,
      savePlaybackSession,
      scheduleMergedPlayRetry,
      setStatus,
      standbyAudio,
      swapToPreparedStandby,
    ],
  );
  startMergedRef.current = startMerged;

  /** 执行待切换（v4.8）：当前段已播完（或用户拖动/恢复等
   *  明确动作）时，一次切换到备好的完整文件，从 positionSec
   *  当前播放时间点继续，后面不再换文件。等待期间取回手机
   *  的完整文件优先（本地 blob 长度确定、切换马上出声，不
   *  等云端取流定位）；还没取回就直接切云端大文件地址。 */
  const executePendingMergedSwap = useCallback(
    (positionSec: number, autoplay: boolean): boolean => {
      const prog = programRef.current;
      const pending = pendingMergedSwapRef.current;
      if (!prog || !pending || pending.videoId !== prog.videoId) {
        return false;
      }
      // 已在播完整文件就不用再切，等待作废（不来回换文件）。
      if (
        mergedRef.current?.videoId === prog.videoId &&
        !mergedRef.current.partialThroughSec
      ) {
        clearPendingMergedSwap(prog.videoId);
        return false;
      }
      pendingMergedSwapRef.current = null;
      const url = pending.localUrl ?? pending.cloudUrl;
      if (!url) return false;
      if (pending.localOwned && pending.localUrl) {
        // 备好的完整文件转交本地整份管理，播放结束/换节目
        // 时按 v4.6 规则清理，不在这里释放正在播的文件。
        revokeMergedLocal();
        mergedLocalUrlRef.current = pending.localUrl;
        mergedLocalVideoIdRef.current = prog.videoId;
        setMergedLocalState({
          videoId: prog.videoId,
          phase: "ready",
          percent: 100,
          loadedBytes: 0,
        });
      }
      recordStallEvent(
        "pending-merged-swap-executed",
        `boundary=${pending.boundarySec} pos=${positionSec} local=${Boolean(pending.localUrl)}`,
      );
      void startMerged(url, positionSec, autoplay, {
        local: Boolean(pending.localUrl),
        statusMessage: autoplay
          ? "已下载完成，正在播放完整文件。"
          : "已暂停，点播放从当前位置接着听完整文件。",
      });
      return true;
    },
    [
      clearPendingMergedSwap,
      recordStallEvent,
      revokeMergedLocal,
      startMerged,
    ],
  );

  /** 待切换段界检查（v4.8，timeupdate/看门狗共用）：播到当
   *  前段段界就一次切完整文件、从当前时间点继续。错过段界
   *  也立刻切（v4.9，见下），不重排下一段。用户暂停不执
   *  行、不自动出声，等待保留到恢复播放段界再切。 */
  const checkPendingMergedBoundary = useCallback(
    (pos: number): boolean => {
      const prog = programRef.current;
      const pending = pendingMergedSwapRef.current;
      if (!prog || !pending || pending.videoId !== prog.videoId) {
        return false;
      }
      if (!wantPlayRef.current) return false;
      // 最后一段的段界就是节目结尾：播完直接收尾，不切完整
      // 文件重播最后半秒。
      if (pending.boundarySec >= prog.durationSec - 0.1) return false;
      if (pos < pending.boundarySec - 0.35) return false;
      // 错过段界（v4.9 改，v4.8 曾息屏重排到下一段段尾）：
      // 能走到这里说明 JS 此刻还在跑，立刻用预装好的备用播
      // 放器一次切到完整文件，不再等下一段段界——分段模式
      // 段尾切换靠 JS，息屏 JS 被冻结就会停在段口到亮屏才
      // 恢复，多等一段就多一次停住的风险。切换走备用预装
      // （v4.9），不在当前段中间重装当前播放器。
      if (pos > pending.boundarySec + 2.5) {
        recordStallEvent(
          "pending-merged-swap-missed-executed",
          `pos=${pos} boundary=${pending.boundarySec} visibility=${document.visibilityState}`,
        );
      }
      return executePendingMergedSwap(
        Math.min(Math.max(pos, 0), Math.max(0, prog.durationSec - 0.5)),
        true,
      );
    },
    [executePendingMergedSwap, recordStallEvent],
  );

  /** 整档备好后切过去（v3.9，v4.8 等当前段播完再切，用户
   *  定）：声音片段全部下载好并拼接成完整文件后，正在出声
   *  时不马上在当前段中间换文件——息屏时段中间换文件正是
   *  静音前进（时钟走、没声音）的嫌疑。等当前声音片段自然
   *  播完到段界，再一次切换到云端大文件、从当前播放时间点
   *  继续，后面不再换文件。等待期间后台把云端完整文件整份
   *  取到手机备好，段界切换马上接着播、不用等取流定位；
   *  取不到段界直接切云端地址。当前段已在手机本地（分段
   *  blob/本地拼接连续数据），云端拼好删片段也不影响它播
   *  完。没在出声（暂停/等段/停滞）没有当前段要等，立刻
   *  切，暂停状态切过去也不自动出声。已在等段界时重复同
   *  步不重复取文件、不提前切。整档刚失败过在 90 秒冷却内
   *  不切（冷却过后同步会自动再确认，手动点播放立刻清除
   *  冷却）。 */
  const swapToMerged = useCallback(
    (videoId: string, url: string, local: boolean) => {
      const prog = programRef.current;
      if (!prog || prog.videoId !== videoId) return;
      // 已在播完整文件不来回切；播的是本地增量拼接的连续数据
      // （还没拼满）时，云端完整文件拼好了等段界切过去。
      if (
        mergedRef.current?.videoId === videoId &&
        !mergedRef.current.partialThroughSec
      ) {
        clearPendingMergedSwap(videoId);
        return;
      }
      if (isMergedCoolingDown(videoId)) return;
      // 已在等当前段播完：第一份备好的完整文件为准，后到的
      // 同步/本地拼/云端拼都不提前切、不重复取文件。
      if (pendingMergedSwapRef.current?.videoId === videoId) return;
      const audio = activeAudio();
      const pos = Math.max(positionRef.current, estimatedPosition());
      const audibleNow =
        wantPlayRef.current &&
        audio !== null &&
        !audio.paused &&
        waitingSegRef.current === null &&
        pos < prog.durationSec - 2.5;
      if (!audibleNow) {
        void startMerged(url, pos, wantPlayRef.current, { local });
        return;
      }
      const boundary = segmentBoundaryAfter(prog, pos);
      if (!boundary || boundary.boundarySec - pos < 0.8) {
        // 已到段界跟前：现在切就是段界切换，从当前时间点续。
        void startMerged(url, pos, true, { local });
        return;
      }
      const pending = {
        videoId,
        cloudUrl: local ? "" : url,
        localUrl: local ? url : null,
        localOwned: false,
        boundarySec: boundary.boundarySec,
        fromSegIndex: boundary.index,
      };
      pendingMergedSwapRef.current = pending;
      recordStallEvent(
        "pending-merged-swap-armed",
        `boundary=${boundary.boundarySec} pos=${pos} local=${local}`,
      );
      setStatus(
        `完整文件已拼好，等当前段播完（到 ${fmt(boundary.boundarySec)}）一次切到完整文件接着播，之后不再换文件…`,
      );
      savePlaybackSession(true);
      // v4.9：等待期间就把完整文件预装进备用播放器、定位到
      // 段界备好，当前段照常播；段界一到一次切换过去 play()，
      // 不在息屏时对当前播放器换 src 再定位（那一下容易停到
      // 亮屏才恢复）。段界重排后预装位置跟着 pending 走，
      // 执行切换时还会再对齐一次。
      const prearmStandby = (standbyUrl: string) => {
        void prepareStandbySwap(standbyUrl, () => pending.boundarySec, {
          expectedDurationSec: prog.durationSec,
          timeoutMs: 30_000,
          isStillValid: () =>
            pendingMergedSwapRef.current === pending &&
            programRef.current?.videoId === videoId,
        });
      };
      prearmStandby(url);
      if (local) return;
      // 等待期间后台整份取回完整文件备好，段界切换马上出
      // 声。超时按当前段剩余时间给（最少 15 秒、最多 4 分
      // 钟）；段界到了还没取回就切云端地址，这份取回后释放。
      const fetchKey = `${videoId}:${url}`;
      if (mergedSwapFetchRef.current === fetchKey) return;
      mergedSwapFetchRef.current = fetchKey;
      const timeoutMs = Math.min(
        240_000,
        Math.max(15_000, (boundary.boundarySec - pos) * 1_000),
      );
      void (async () => {
        const blobUrl = await fetchLocalBlobUrl(url, timeoutMs);
        if (mergedSwapFetchRef.current === fetchKey) {
          mergedSwapFetchRef.current = "";
        }
        if (!blobUrl) return;
        if (pendingMergedSwapRef.current !== pending) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        pending.localUrl = blobUrl;
        pending.localOwned = true;
        // 内存整份取回后备用播放器改装内存文件（v4.9），段
        // 界切换不用等云端取流定位。
        prearmStandby(blobUrl);
        setStatus(
          `完整文件已拼好并备到手机，等当前段播完（到 ${fmt(pending.boundarySec)}）一次切过去接着播，之后不再换文件…`,
        );
      })();
    },
    [
      activeAudio,
      clearPendingMergedSwap,
      estimatedPosition,
      fetchLocalBlobUrl,
      isMergedCoolingDown,
      prepareStandbySwap,
      recordStallEvent,
      savePlaybackSession,
      segmentBoundaryAfter,
      setStatus,
      startMerged,
    ],
  );

  /** 分段下齐后拼整档（v3.8，v3.9 拼好删片段）：两条路并行，
   *  哪条先好先切——①手机本地把已缓存分段文件取回来拼成一个
   *  blob（快，覆盖「全部段已下载、点播放」时 29 秒段口之前就
   *  切过去）；②服务端 prepareMergedAudio 拼一份存云端并删除
   *  片段，以后点播放直接单文件起播、不用再在手机上拼。已在
   *  整档播放/拼过/失败过的不重复拼。 */
  const maybePrepareMerged = useCallback(
    (videoId: string) => {
      const prog = programRef.current;
      if (!prog || prog.videoId !== videoId) return;
      if (
        mergedRef.current?.videoId === videoId &&
        !mergedRef.current.partialThroughSec
      ) {
        return;
      }
      if (isMergedCoolingDown(videoId)) return;
      if (mergedPrepRef.current === videoId) return;
      const total = prog.segments.length;
      if (total === 0 || readySetRef.current.size < total) return;
      mergedPrepRef.current = videoId;
      // ②服务端拼一份存云端（后台，不挡播放）。
      void api
        .prepareMergedAudio({ videoId })
        .then((res) => {
          if (res.ok && res.url) {
            // 服务端整档已拼好、片段已删：清单百分比变 100%。
            refreshLibrary();
            // 本地完整文件已在播就不来回切，服务端这份留给下次
            // 点播；播的是本地增量拼接（没拼满）就切云端完整文件。
            if (
              mergedRef.current?.videoId !== videoId ||
              mergedRef.current.partialThroughSec
            ) {
              swapToMerged(videoId, res.url, false);
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (mergedPrepRef.current === videoId) {
            mergedPrepRef.current = "";
          }
        });
      // ①手机本地拼：增量拼接（v4.7）已在逐段下载拼接时不用
      // 再整份重取重拼，拼满后 maybeSwitchAssembled 会切过去；
      // 没有增量拼接数据时才走旧的并行取段拼整份。
      if (assemblyRef.current?.videoId === videoId) return;
      const urls: string[] = [];
      for (let i = 0; i < total; i += 1) {
        const url = segUrlsRef.current.get(i);
        if (!url) return;
        urls.push(url);
      }
      void (async () => {
        try {
          const parts: Blob[] = new Array(total) as Blob[];
          let next = 0;
          const workers = Array.from(
            { length: Math.min(4, total) },
            async () => {
              while (next < total) {
                const index = next;
                next += 1;
                const res = await fetch(urls[index] ?? "", { cache: "no-store" });
                if (!res.ok) throw new Error("segment fetch failed");
                parts[index] = await res.blob();
              }
            },
          );
          await Promise.all(workers);
          if (programRef.current?.videoId !== videoId) return;
          if (
            mergedRef.current?.videoId === videoId &&
            !mergedRef.current.partialThroughSec
          ) {
            return;
          }
          const blob = new Blob(parts, { type: "audio/aac" });
          revokeMergedLocal();
          const objectUrl = URL.createObjectURL(blob);
          mergedLocalUrlRef.current = objectUrl;
          mergedLocalVideoIdRef.current = videoId;
          setMergedLocalState({
            videoId,
            phase: "ready",
            percent: 100,
            loadedBytes: 0,
          });
          swapToMerged(videoId, objectUrl, true);
        } catch {
          // 本地拼不成等服务端那份，分段播放照常。
        }
      })();
    },
    [isMergedCoolingDown, refreshLibrary, revokeMergedLocal, swapToMerged],
  );

  /** 把云端已下载的段同步回播放页（v3.7）：边播边下的后台队列在
   *  云端把全部剩余段下进缓存，但播放页的打勾以前只来自客户端
   *  预取的后两三段，下完的段不打勾、百分比不涨，看起来像只下
   *  了两三段。现在队列进度变化和播放中定期调这里，把云端已下
   *  载段号和播放地址合并进来，打勾实时反映全部段进度；下一段
   *  地址到手也立刻提前备到手机上。 */
  const syncReadyFromServer = useCallback(
    async (
      videoId: string,
      opts?: { force?: boolean },
    ): Promise<string> => {
      const inFlight = syncReadyInFlightRef.current;
      if (inFlight?.videoId === videoId) {
        if (!opts?.force) {
          // v4.2：同步进行中又有进度变化（比如整档刚拼好）不再
          // 直接丢弃，记下来这次同步完立刻再查一次最新状态。
          syncReadyPendingRef.current = true;
          return inFlight.promise;
        }
        // 切换失败恢复要最新状态：等旧同步结束再查一次，不拿
        // 拼整档之前的旧快照判断没有整档。
        await inFlight.promise.catch(() => "");
        const again = syncReadyInFlightRef.current;
        if (again?.videoId === videoId) return again.promise;
      }
      const task = (async (): Promise<string> => {
        try {
          const fresh = await api.getCachedProgram({ videoId });
          if (!fresh.ok || programRef.current?.videoId !== videoId) {
            return "";
          }
          if (fresh.mergedUrl) {
            // 整档已拼好、片段已删除（v3.9）：手机上记的片段地址
            // 可能已失效，清掉只留服务端还确认存在的，免得段尾还
            // 握着已删的下一段地址切换失败（v4.2 根因）。备用播放
            // 器里装的若不是已下载到手机的本地文件，一并清掉。
            const stillThere = new Set(
              fresh.readySegmentUrls.map((r) => r.index),
            );
            for (const k of [...segUrlsRef.current.keys()]) {
              if (!stillThere.has(k)) segUrlsRef.current.delete(k);
            }
            if (
              standbySegRef.current >= 0 &&
              !stillThere.has(standbySegRef.current) &&
              !standbyPrepRef.current?.blobReady
            ) {
              standbySegRef.current = -1;
              standbyUrlRef.current = "";
              standbyPrepRef.current = null;
              standbyFetchSeqRef.current += 1;
            }
            programRef.current = {
              ...programRef.current,
              mergedUrl: fresh.mergedUrl,
            };
            setProgram(programRef.current);
          } else if (programRef.current.mergedUrl) {
            // 服务端确认整档已不在（源节目变化删了旧整档等）：清
            // 掉手机上记的旧整档地址，免得段尾优先切一个已删文件。
            programRef.current = { ...programRef.current, mergedUrl: "" };
            setProgram(programRef.current);
            clearPendingMergedSwap(videoId);
          }
          for (const r of fresh.readySegmentUrls) {
            if (
              !segUrlsRef.current.has(r.index) ||
              r.index > currentSegRef.current + 1
            ) {
              segUrlsRef.current.set(r.index, r.url);
            }
          }
          setReadySet((prev) => {
            const next = new Set(prev);
            for (const seg of fresh.segments) {
              if (seg.ready) next.add(seg.index);
            }
            for (const k of segUrlsRef.current.keys()) next.add(k);
            return next.size === prev.size ? prev : next;
          });
          const nextIndex = currentSegRef.current + 1;
          const nextUrl = segUrlsRef.current.get(nextIndex);
          if (
            nextUrl &&
            !fresh.mergedUrl &&
            mergedRef.current?.videoId !== videoId
          ) {
            prepareStandby(videoId, nextIndex, nextUrl);
          }
          // 整档无缝播放（v3.8/v3.9，v4.8 等段界）：云端整档
          // 已拼好就切过去单文件播（片段已删除）——正在出声时
          // swapToMerged 等当前段播完到段界再一次切，不在段中
          // 间换文件；暂停/等段立刻切。整档已装好但暂停且意图
          // 为真，自动重试出声。还没拼但分段已下齐，就触发拼
          // 装（本地+服务端并行）。
          if (
            fresh.mergedUrl &&
            (mergedRef.current?.videoId !== videoId ||
              mergedRef.current.partialThroughSec)
          ) {
            swapToMerged(videoId, fresh.mergedUrl, false);
          } else if (
            fresh.mergedUrl &&
            mergedRef.current?.videoId === videoId &&
            wantPlayRef.current &&
            activeAudio()?.paused
          ) {
            scheduleMergedPlayRetry(videoId, mergedRef.current.url);
          } else if (
            fresh.segments.length > 0 &&
            fresh.segments.every((s) => s.ready)
          ) {
            maybePrepareMerged(videoId);
          }
          try {
            localStorage.setItem(
              `yg-program-${videoId}`,
              JSON.stringify({ version: APP_VERSION, program: fresh }),
            );
          } catch {
            // 本地存不下不挡播放
          }
          return fresh.mergedUrl;
        } catch {
          // 同步失败不打扰播放，下一轮再同步
          return "";
        }
      })();
      syncReadyInFlightRef.current = { videoId, promise: task };
      try {
        return await task;
      } finally {
        if (syncReadyInFlightRef.current?.promise === task) {
          syncReadyInFlightRef.current = null;
        }
        if (syncReadyPendingRef.current) {
          syncReadyPendingRef.current = false;
          if (programRef.current?.videoId === videoId) {
            void syncReadyRef.current?.(videoId);
          }
        }
      }
    },
    [
      activeAudio,
      clearPendingMergedSwap,
      maybePrepareMerged,
      prepareStandby,
      scheduleMergedPlayRetry,
      setReadySet,
      swapToMerged,
    ],
  );
  syncReadyRef.current = syncReadyFromServer;

  // 播放中每 15 秒同步一次云端下载进度（打勾/百分比实时涨），
  // 顺带刷新下载队列状态。页面在后台/息屏时不打扰（打勾是给
  // 眼睛看的，回来再同步），减少播放中的定时唤醒。
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const currentId = programRef.current?.videoId;
      if (!currentId) return;
      void syncReadyFromServer(currentId);
      void queryClient.invalidateQueries({ queryKey: ["downloadJobs"] });
    }, 15_000);
    return () => clearInterval(timer);
  }, [queryClient, syncReadyFromServer]);

  /** 取一段的播放地址（v3.6 持续后台重试）：解析实例/音频源是间歇性
   *  不可用，短窗口重试熬不过去就放弃正是用户截图卡在 0:29 的根因。
   *  现在退避拉长（1.2s→3s→7s→15s→30s 一轮，之后每 30 秒一轮），
   *  只要这段还在播放窗口内（当前段、后面两段、或刚跳过的上一段）
   *  就一直重试下去，持续数分钟以上；每轮把 attempt 传给服务端，
   *  服务端轮换实例顺序与音频格式。失败只显示不打断的「正在后台
   *  持续重试」状态，不再抛红字；只有确定性失败（没有这一段等）
   *  才报错。background=true 是播放中预取，绝不打断当前段。
   *  assembly=true 是手机本地增量拼接（v4.7）逐段下载：不受
   *  当前段后两段的窗口限制，一段接一段往后取拼到连续数据尾
   *  部；远段重试不刷状态行打扰播放。 */
  const ensureSegmentUrl = useCallback(
    async (
      videoId: string,
      index: number,
      opts?: { background?: boolean; assembly?: boolean },
    ): Promise<string | null> => {
      const cached = segUrlsRef.current.get(index);
      if (cached && programRef.current?.videoId === videoId) return cached;
      const inflight = inflightRef.current.get(index);
      if (inflight && programRef.current?.videoId === videoId) return inflight;
      const background = opts?.background ?? false;
      const assemblyFetch = opts?.assembly ?? false;
      const isRelevant = () =>
        programRef.current?.videoId === videoId &&
        (assemblyFetch ||
          (index >= currentSegRef.current - 1 &&
            index <= currentSegRef.current + 2));
      const markRetrying = () => {
        if (!segmentRetrySinceRef.current.has(index)) {
          segmentRetrySinceRef.current.set(index, Date.now());
        }
        setRetryingSet((prev) =>
          prev.has(index) ? prev : new Set(prev).add(index),
        );
      };
      const retryStatus = (attempts: number) => {
        if (programRef.current?.videoId !== videoId) return;
        // 增量拼接取远段的重试不刷状态行（v4.7），当前播放的
        // 状态不被后面段的下载进度盖掉。
        if (assemblyFetch && index > currentSegRef.current + 2) return;
        if (index === currentSegRef.current && waitingSegRef.current === index) {
          setStatus(
            `正在等第 ${index + 1} 段：解析实例或音频源暂时没返回，后台持续重试中（已试 ${attempts} 次，换实例/格式轮换），取到马上接着播；也可以点暂停，或点后面已备好的段号先听。`,
          );
        } else if (background || index > currentSegRef.current) {
          setStatus(
            `第 ${index + 1} 段这次没取到，正在后台持续重试（已试 ${attempts} 次，换实例/格式轮换），当前段照常播放；播到段口还没补上会先跳到已备好的下一段。`,
          );
        } else {
          setStatus(
            `第 ${index + 1} 段这次没取到，正在后台持续重试（已试 ${attempts} 次，换实例/格式轮换），取到马上接着播。`,
          );
        }
      };
      let task: Promise<string | null> = Promise.resolve(null);
      task = (async (): Promise<string | null> => {
        setPreparingSet((prev) => new Set(prev).add(index));
        let globalAttempt = 0;
        try {
          for (let cycle = 0; ; cycle += 1) {
            if (!isRelevant()) return null;
            try {
              const res = await callWithRetry(
                async () => {
                  const attempt = globalAttempt;
                  globalAttempt += 1;
                  return api.getSegment({ videoId, segment: index, attempt });
                },
                {
                  delays:
                    cycle === 0
                      ? [1_200, 3_000, 7_000, 15_000, 30_000, 30_000, 30_000]
                      : [30_000, 30_000, 30_000, 30_000],
                  shouldRetry: (r) => !r.ok && r.retryable,
                  isCancelled: () => !isRelevant(),
                  onSlow: () => {
                    if (!isRelevant()) return;
                    if (assemblyFetch && index > currentSegRef.current + 2) {
                      return;
                    }
                    if (globalAttempt > 1) {
                      markRetrying();
                      retryStatus(globalAttempt);
                    } else {
                      setStatus(
                        background || index > currentSegRef.current
                          ? `第 ${index + 1} 段这次取的时间有点长，还在取；没回来会自动重试，当前段照常播放…`
                          : `第 ${index + 1} 段这次取的时间有点长，还在取；没回来会自动重试…`,
                      );
                    }
                  },
                  onRetry: () => {
                    markRetrying();
                    retryStatus(globalAttempt);
                  },
                },
              );
              if (!isRelevant()) return null;
              if (res.ok) {
                segUrlsRef.current.set(index, res.url);
                setReadySet((prev) => new Set(prev).add(index));
                segmentRetrySinceRef.current.delete(index);
                segmentPermanentRef.current.delete(index);
                setRetryingSet((prev) => {
                  if (!prev.has(index)) return prev;
                  const next = new Set(prev);
                  next.delete(index);
                  return next;
                });
                setError("");
                if (
                  statusRef.current.includes(`第 ${index + 1} 段`) &&
                  index !== currentSegRef.current
                ) {
                  setStatus("");
                }
                // 下一段取到就立刻装进备用播放器预加载，段尾无缝切换。
                prepareStandby(videoId, index, res.url);
                // 等这一段等到暂停/放弃后它取到了：用户还想播就自动续上。
                const stalled = stalledRef.current;
                if (
                  stalled &&
                  stalled.videoId === videoId &&
                  stalled.index === index &&
                  currentSegRef.current === index &&
                  loadedSegRef.current !== index &&
                  wantPlayRef.current
                ) {
                  stalledRef.current = null;
                  void loadSegmentRef.current?.(index, stalled.offsetSec, true);
                }
                return res.url;
              }
              if (!res.retryable) {
                segmentPermanentRef.current.add(index);
                if (!assemblyFetch || index <= currentSegRef.current + 2) {
                  setError(res.message);
                  setStatus("");
                }
                return null;
              }
              // 可重试失败：这一轮试完还没取到，落到下面等 30 秒再来一轮，
              // 不放弃、不抛红字。
              markRetrying();
              retryStatus(globalAttempt);
            } catch (err) {
              if (err instanceof RetryCancelledError || !isRelevant()) {
                return null;
              }
              // 网络出错一整轮：同样持续重试，不停在原地。
              markRetrying();
              retryStatus(globalAttempt);
            }
            // 轮与轮之间等 30 秒（分片等，换节目/跳远了立刻脱身）。
            for (let waited = 0; waited < 30_000; waited += 1_000) {
              if (!isRelevant()) return null;
              await sleep(1_000);
            }
          }
        } finally {
          if (inflightRef.current.get(index) === task) {
            inflightRef.current.delete(index);
          }
          setPreparingSet((prev) => {
            if (!prev.has(index)) return prev;
            const next = new Set(prev);
            next.delete(index);
            return next;
          });
          setRetryingSet((prev) => {
            if (!prev.has(index)) return prev;
            const next = new Set(prev);
            next.delete(index);
            return next;
          });
        }
      })();
      inflightRef.current.set(index, task);
      return task;
    },
    [prepareStandby, setReadySet, setStatus],
  );

  /** 播放时提前备好后面两段，并行预取（v3.6）：下一段取不到持续
   *  重试的同时，下下段照样备好，播到段口下一段还没补上就能先跳到
   *  已备好的下下段，不停在段口假死。第一段只有 30 秒，备两段给
   *  第 3 段留出整段第 2 段的重试时间。 */
  const prefetchAhead = useCallback(
    (videoId: string, index: number) => {
      const prog = programRef.current;
      if (!prog || prog.videoId !== videoId) return;
      // 整档单文件播放中不用预取分段（v3.8）；待段界切完整
      // 文件时下一段不会再播（v4.8），不预取、不抢带宽。
      if (mergedRef.current?.videoId === videoId) return;
      if (pendingMergedSwapRef.current?.videoId === videoId) return;
      const nextUrl = segUrlsRef.current.get(index + 1);
      if (nextUrl) prepareStandby(videoId, index + 1, nextUrl);
      const key = `${videoId}:${index}`;
      if (prefetchChainRef.current.has(key)) return;
      prefetchChainRef.current.add(key);
      const tasks = [index + 1, index + 2]
        .filter((next) => next < prog.segments.length)
        .map((next) => ensureSegmentUrl(videoId, next, { background: true }));
      void Promise.allSettled(tasks).finally(() => {
        prefetchChainRef.current.delete(key);
      });
    },
    [ensureSegmentUrl, prepareStandby],
  );


  /** 本地拼好的连续段切入播放（v4.7 增量拼接）：iOS 播放器不
   *  能对正在播放的 blob 无缝追加数据，所以下载一段拼一段存
   *  在内存连续数据里，播放用最接近的办法——拼好的连续段在当
   *  前位置切入，赶在拼接到头前约 60 秒换上更长的连续文件。
   *  段交界在连续文件内部，播放不因分段交界停；切入是同播放
   *  器重装定位，可能有一下短暂停顿，续播超时验证+看门狗停
   *  滞自愈兜底。分段模式下拼到覆盖当前段+下一段才切（交界
   *  已在文件内）；已在播拼接文件时拼得更长且快播到拼接头才
   *  换更长的，不每拼一段就重装打断。用户暂停时不擅自切（拖
   *  动定位到拼接范围内除外，切过去仍是暂停状态）。返回是否
   *  已切入。 */
  const maybeSwitchAssembled = useCallback(
    (targetPos?: number, autoplayOverride?: boolean): boolean => {
      const prog = programRef.current;
      const assembly = assemblyRef.current;
      if (!prog || !assembly || assembly.videoId !== prog.videoId) {
        return false;
      }
      if (assembly.throughIndex < 0 || !assembly.url) return false;
      const merged = mergedRef.current;
      if (merged?.videoId === prog.videoId && !merged.partialThroughSec) {
        return false;
      }
      if (isMergedCoolingDown(prog.videoId)) return false;
      // 已在等段界切完整文件（v4.8）：本地拼接不再抢先在段
      // 中间切入，当前段播完一次切完整文件、之后不换文件。
      // 段界/拖动等明确动作由 loadSegment 先执行待切换。
      if (pendingMergedSwapRef.current?.videoId === prog.videoId) {
        return false;
      }
      const pos =
        targetPos ?? Math.max(positionRef.current, estimatedPosition());
      if (pos >= prog.durationSec - 2.5) return false;
      const total = prog.segments.length;
      const complete = assembly.throughIndex >= total - 1;
      if (merged?.videoId === prog.videoId && merged.partialThroughSec) {
        if (assembly.throughSec <= merged.partialThroughSec + 1) {
          return false;
        }
        if (
          targetPos === undefined &&
          !complete &&
          merged.partialThroughSec - pos >= 60
        ) {
          return false;
        }
        if (!complete && assembly.throughSec < pos + 5) return false;
      } else {
        const segIndexRaw = prog.segments.findIndex(
          (s) => pos < s.startSec + s.durationSec,
        );
        const segIndex = segIndexRaw === -1 ? total - 1 : segIndexRaw;
        if (!complete && assembly.throughIndex < segIndex + 1) {
          return false;
        }
        if (!complete && assembly.throughSec < pos + 30) return false;
      }
      const autoplay = autoplayOverride ?? wantPlayRef.current;
      if (!autoplay && targetPos === undefined) return false;
      // 自动切入（非拖动/段界等明确动作）时：本地已拼满完
      // 整文件就走待段界切换（v4.8 用户定），等当前段播完
      // 再一次切完整文件。还没拼满的连续段息屏也立刻切入
      // （v4.9 改，v4.8 曾息屏 defer）：分段模式段尾切换靠
      // JS（ended/timeupdate/定时器触发备用段 play()），息
      // 屏 JS 定时器/脚本被系统冻结时段口出现无声空档、页
      // 面被挂起无法自己切段，停到亮屏才恢复——用户息屏等
      // 十几秒不恢复正是这样。连续文件是单个 <audio> 文件，
      // 息屏不需要 JS 就能一直播到拼接头，所以越早切入越
      // 安全；切入走备用播放器预装切换（v4.9），不在正在出
      // 声的播放器上重装，静音前进嫌疑也随之减小，亮屏验证
      // 仍保留。
      if (targetPos === undefined && autoplay) {
        const audio = activeAudio();
        const audibleNow =
          audio !== null &&
          !audio.paused &&
          waitingSegRef.current === null;
        if (audibleNow && complete) {
          swapToMerged(prog.videoId, assembly.url, true);
          return true;
        }
      }
      void startMerged(assembly.url, pos, autoplay, {
        local: true,
        partialThroughSec: complete ? undefined : assembly.throughSec,
        statusMessage: complete
          ? "已下载完成，正在播放完整文件。"
          : `正在播放手机内存拼接的连续声音（已拼 ${assembly.throughIndex + 1}/${total} 段，后面继续下载拼接）…`,
      });
      // 旧的拼接地址（更短的连续文件）不再用，释放掉；当前播
      // 的这份和最新拼接地址保留。
      for (const url of [...assembly.urls]) {
        if (url !== assembly.url) {
          URL.revokeObjectURL(url);
          assembly.urls.delete(url);
        }
      }
      return true;
    },
    [activeAudio, estimatedPosition, isMergedCoolingDown, startMerged, swapToMerged],
  );
  maybeSwitchAssembledRef.current = maybeSwitchAssembled;

  /** 手机本地增量拼接（v4.7，用户定）：节目一开始播就逐段下
   *  载到手机，下载一段就拼到前面数据结尾，内存里存放连续连
   *  贯的声音数据；正在播放的是前面时间点，拼接的是后面时间
   *  点。顺序从第 0 段拼起保证连续文件位置与节目时间对齐，
   *  一段接一段取（不并行抢带宽，当前段播放优先由预取/队列
   *  保证），每拼一段更新界面拼接进度并尝试切入连续播放。
   *  云端完整文件已拼好就不用本地拼（直接播完整文件，片段已
   *  删也取不到）；整档失败冷却中退回分段时恢复拼接。只拼当
   *  前一档，换节目释放旧拼接数据。 */
  const startAssembly = useCallback(
    (videoId: string) => {
      const prog = programRef.current;
      if (!prog || prog.videoId !== videoId) return;
      let assembly = assemblyRef.current;
      if (assembly && assembly.videoId !== videoId) {
        clearAssembly();
        assembly = null;
      }
      if (!assembly) {
        assembly = {
          videoId,
          generation: 0,
          parts: [],
          throughIndex: -1,
          throughSec: 0,
          url: "",
          urls: new Set<string>(),
          running: false,
        };
        assemblyRef.current = assembly;
        setAssembledInfo(null);
      }
      if (assembly.running) return;
      const merged = mergedRef.current;
      if (
        merged?.videoId === videoId &&
        !merged.partialThroughSec
      ) {
        return;
      }
      if (prog.mergedUrl && !isMergedCoolingDown(videoId)) return;
      if (assembly.throughIndex >= prog.segments.length - 1) {
        maybeSwitchAssembled();
        return;
      }
      assembly.running = true;
      const generation = (assembly.generation += 1);
      const current = assembly;
      void (async () => {
        try {
          while (
            assemblyRef.current === current &&
            current.generation === generation &&
            programRef.current?.videoId === videoId
          ) {
            const program = programRef.current;
            const total = program.segments.length;
            const index = current.throughIndex + 1;
            if (index >= total) break;
            const mergedNow = mergedRef.current;
            if (
              mergedNow?.videoId === videoId &&
              !mergedNow.partialThroughSec
            ) {
              break;
            }
            if (program.mergedUrl && !isMergedCoolingDown(videoId)) {
              break;
            }
            if (segmentPermanentRef.current.has(index)) break;
            const seg = program.segments[index];
            if (!seg) break;
            const url =
              segUrlsRef.current.get(index) ??
              (await ensureSegmentUrl(videoId, index, {
                background: true,
                assembly: true,
              }));
            if (
              assemblyRef.current !== current ||
              current.generation !== generation ||
              programRef.current?.videoId !== videoId
            ) {
              return;
            }
            if (!url) {
              await sleep(5_000);
              continue;
            }
            let blob: Blob | null = null;
            try {
              const ctrl = new AbortController();
              const timer = setTimeout(() => ctrl.abort(), 60_000);
              try {
                const res = await fetch(url, {
                  signal: ctrl.signal,
                  cache: "no-store",
                });
                if (res.ok) blob = await res.blob();
              } finally {
                clearTimeout(timer);
              }
            } catch {
              blob = null;
            }
            if (
              assemblyRef.current !== current ||
              current.generation !== generation ||
              programRef.current?.videoId !== videoId
            ) {
              return;
            }
            if (!blob || blob.size === 0) {
              // 这一段地址失效（多半云端拼整档后片段已删）：清
              // 掉地址、同步确认整档，稍后重试或切完整文件。
              if (segUrlsRef.current.get(index) === url) {
                segUrlsRef.current.delete(index);
              }
              void syncReadyRef.current?.(videoId, { force: true });
              await sleep(3_000);
              continue;
            }
            // 下载一段拼一段：拼到前面连续数据结尾，重组连续
            // Blob 并生成新地址；旧地址等切入新文件后再释放，
            // 正在播的那份不提前撤销。
            current.parts.push(blob);
            current.throughIndex = index;
            current.throughSec = seg.startSec + seg.durationSec;
            const assembledUrl = URL.createObjectURL(
              new Blob(current.parts, { type: "audio/aac" }),
            );
            current.url = assembledUrl;
            current.urls.add(assembledUrl);
            for (const stale of [...current.urls]) {
              if (
                stale !== assembledUrl &&
                stale !== mergedRef.current?.url
              ) {
                URL.revokeObjectURL(stale);
                current.urls.delete(stale);
              }
            }
            setReadySet((prev) =>
              prev.has(index) ? prev : new Set(prev).add(index),
            );
            setAssembledInfo({
              videoId,
              throughIndex: index,
              total,
              throughSec: current.throughSec,
            });
            maybeSwitchAssembled();
          }
        } finally {
          if (assemblyRef.current === current) {
            current.running = false;
          }
        }
      })();
    },
    [
      clearAssembly,
      ensureSegmentUrl,
      isMergedCoolingDown,
      maybeSwitchAssembled,
      setReadySet,
    ],
  );
  startAssemblyRef.current = startAssembly;

  /** 把一段装进播放器并（按需）播放：这一段已在备用播放器里预加载
   *  好就直接切换过去 play()（无缝衔接）；否则先把这一段整份取
   *  到手机变本地 blob 再装进当前播放器（v4.5：冷启动第一段以
   *  前直接流式播云端地址，iPhone 上出声约 9 秒就卡住、位置停
   *  在 0:00；本地 blob 长度确定、不依赖云端地址的 Range/
   *  Content-Length，备用段 v3.7 起就是这么备的。取不到/超时
   *  退回云端地址流式播）。切换后立刻预取后面两段，并把紧接着
   *  的下一段装进备用播放器。 */
  const startSegment = useCallback(
    async (
      index: number,
      offsetSec: number,
      autoplay: boolean,
      segUrl: string,
      token: number,
      statusMessage?: string,
    ) => {
      const prog = programRef.current;
      if (!prog) return;
      const seg = prog.segments[index];
      if (!seg) return;
      setError("");
      clearSwitchTimer();
      const prevLoadedSeg = loadedSegRef.current;
      loadedSegRef.current = index;
      audioErrorRetryRef.current = { seg: index, count: 0 };
      let audio: HTMLAudioElement | null;
      const standbyEl = standbyAudio();
      const standbyPrepared =
        standbySegRef.current === index &&
        standbyUrlRef.current === segUrl &&
        Boolean(standbyEl) &&
        (standbyEl?.src === segUrl ||
          (Boolean(standbyPrepRef.current?.objectUrl) &&
            standbyEl?.src === standbyPrepRef.current?.objectUrl));
      if (standbyPrepared) {
        // 无缝切换：备用播放器已备好这一段（本地 blob 或云端预
        // 加载），换它当当前播放器，直接 play()。
        const old = activeAudio();
        activeAudioRef.current = 1 - activeAudioRef.current;
        audio = activeAudio();
        standbySegRef.current = -1;
        standbyUrlRef.current = "";
        standbyPrepRef.current = null;
        standbyFetchSeqRef.current += 1;
        if (audio) {
          audio.muted = false;
          audio.volume = 1;
          audio.playbackRate = 1;
        }
        if (old && old !== audio && !old.paused) old.pause();
      } else {
        audio = activeAudio();
        if (!audio) return;
        // 这一段已经装在当前播放器里（可能是本地 blob 文件）就
        // 不要换源重载，免得白白重新缓冲断一下。
        const alreadyLoaded =
          prevLoadedSeg === index &&
          Boolean(audio.src) &&
          !audio.src.startsWith("data:") &&
          !audio.error;
        if (!alreadyLoaded && audio.src !== segUrl) {
          let playUrl = segUrl;
          let localUrl: string | null = null;
          if (!segUrl.startsWith("blob:")) {
            localUrl = await fetchLocalBlobUrl(segUrl, 6_000);
            if (token !== loadTokenRef.current) {
              if (localUrl) URL.revokeObjectURL(localUrl);
              return;
            }
            if (localUrl) playUrl = localUrl;
          }
          revokeSlotBlob(activeAudioRef.current);
          if (localUrl) {
            blobUrlBySlotRef.current[activeAudioRef.current] = localUrl;
            blobVideoIdBySlotRef.current[activeAudioRef.current] =
              prog.videoId;
          }
          audio.src = playUrl;
        }
      }
      if (!audio) return;
      ensureAudibleOutput(audio);
      audio.playbackRate = 1;
      resetClock(prog.videoId, seg.startSec + offsetSec);
      freezeAudible();
      const applyOffset = () => {
        try {
          // 文件时长被误报得比这一段短很多时不拿它钳位置（v4.5）。
          const durationOk =
            Number.isFinite(audio.duration) &&
            audio.duration > seg.durationSec * 0.8;
          audio.currentTime = durationOk
            ? Math.min(offsetSec, Math.max(0, audio.duration - 0.2))
            : offsetSec;
        } catch {
          // 某些浏览器要等 canplay，loadedmetadata 时再设一次即可
        }
      };
      if (offsetSec > 0) {
        applyOffset();
        audio.addEventListener("loadedmetadata", applyOffset, { once: true });
      } else if (audio.currentTime > 0.5 && audio.readyState >= 1) {
        try {
          audio.currentTime = 0;
        } catch {
          // 预加载的段本来就在 0 处，设不上也不挡播放
        }
      }
      if (autoplay) {
        try {
          await audio.play();
          if (token !== loadTokenRef.current) return;
          setPlaying(true);
          setStatus(statusMessage ?? "");
        } catch {
          if (token !== loadTokenRef.current) return;
          if (!wantPlayRef.current) {
            // 用户已经暂停，不自动恢复。
            setPlaying(false);
            savePlaybackSession(true);
            return;
          }
          // v4.2 根因修复：段尾切换失败（多半是云端拼好整档删了
          // 片段、手机还握着已删的下一段地址）保留播放意图，自动
          // 同步查整档并从当前位置切整档续播；没整档就清失效地址
          // 重取段。以前这里把意图清掉，error 兜底也被关掉，下载
          // 到 100% 反而停在 29 秒段口不再往下播。
          setPlaying(false);
          setStatus("切换没成功，正在自动改播完整文件、从当前位置接着播…");
          savePlaybackSession(true);
          recoverPlaybackRef.current?.({
            videoId: prog.videoId,
            segment: index,
            positionSec: seg.startSec + offsetSec,
          });
          return;
        }
      } else {
        setStatus(statusMessage ?? "");
      }
      prefetchAhead(prog.videoId, index);
    },
    [
      activeAudio,
      clearSwitchTimer,
      ensureAudibleOutput,
      fetchLocalBlobUrl,
      freezeAudible,
      prefetchAhead,
      resetClock,
      revokeSlotBlob,
      savePlaybackSession,
      setStatus,
      standbyAudio,
    ],
  );

  /** 播第 index 段：地址已备好立刻播（备用播放器预加载的无缝切换）；
   *  还没备好就进入「正在等这一段」状态持续重试，取到马上接着播。
   *  allowSkip（段尾自动衔接时）：等了一小会儿还没补上、后面已有
   *  备好的段，就先跳过去继续听，缺的段继续后台重试，不停在段口。 */
  const loadSegment = useCallback(
    async (
      index: number,
      offsetSec: number,
      autoplay: boolean,
      opts?: {
        allowSkip?: boolean;
        statusMessage?: string;
        bypassMerged?: boolean;
      },
    ) => {
      const prog = programRef.current;
      if (!prog || !activeAudio()) return;
      const seg = prog.segments[index];
      if (!seg) return;
      // 待段界切完整文件（v4.8）：走到这里说明当前段已播完
      // 到段界（或用户拖动/恢复等明确动作），一次切换到备好
      // 的完整文件、从这个时间点继续，之后不再换文件。明确
      // bypassMerged 按段播时等待作废，不留着之后突然切。
      if (opts?.bypassMerged) {
        clearPendingMergedSwap(prog.videoId);
      } else if (
        pendingMergedSwapRef.current?.videoId === prog.videoId &&
        executePendingMergedSwap(seg.startSec + offsetSec, autoplay)
      ) {
        return;
      }
      // 段尾优先切整档（v4.2）：服务端已确认整档拼好时，片段已
      // 删除，手机上记的片段地址可能已失效，不能再拿它切换。整
      // 档刚出错在 90 秒冷却内（v4.5，不是永久封印）、或调用方
      // 明确 bypassMerged，才走下面的分段路。
      if (
        !opts?.bypassMerged &&
        prog.mergedUrl &&
        !isMergedCoolingDown(prog.videoId)
      ) {
        await startMerged(prog.mergedUrl, seg.startSec + offsetSec, autoplay, {
          statusMessage: opts?.statusMessage,
        });
        return;
      }
      // 本地增量拼接优先（v4.7）：已拼好的连续数据覆盖这一段
      // 和下一段就直接切入连续播放，不再一段一段切换；整档刚
      // 失败冷却中 maybeSwitchAssembled 内部会挡住，先按段播。
      if (
        !opts?.bypassMerged &&
        maybeSwitchAssembledRef.current?.(
          seg.startSec + offsetSec,
          autoplay,
        )
      ) {
        return;
      }
      // 明确按分段播（点段号走 seekTo 不到这里；整档出错退回、
      // 取段续播等到这里）：退出整档模式。
      if (mergedRef.current?.videoId === prog.videoId) {
        mergedRef.current = null;
        setMergedMode(false);
        setMergedPartialThroughSec(null);
      }
      const token = ++loadTokenRef.current;
      // 分段播放的同时后台逐段下载拼接（v4.7），拼好自动切入
      // 连续播放；已在拼/已播完整文件时内部直接返回。
      startAssemblyRef.current?.(prog.videoId);
      wantPlayRef.current = autoplay;
      setCurrentSeg(index);
      currentSegRef.current = index;
      positionRef.current = seg.startSec + offsetSec;
      setPosition(seg.startSec + offsetSec);
      resetClock(prog.videoId, seg.startSec + offsetSec);
      freezeAudible();
      if (stalledRef.current?.index !== index) stalledRef.current = null;
      const cachedUrl = segUrlsRef.current.get(index);
      if (cachedUrl) {
        setWaitingSeg(null);
        waitingSegRef.current = null;
        await startSegment(
          index,
          offsetSec,
          autoplay,
          cachedUrl,
          token,
          opts?.statusMessage,
        );
        return;
      }
      // 还没备好：先把后面两段并行预取起来（跳段要有备好的目标），
      // 同时持续重试这一段。
      prefetchAhead(prog.videoId, index);
      setWaitingSeg(autoplay ? index : null);
      waitingSegRef.current = autoplay ? index : null;
      setPlaying(false);
      setStatus(opts?.statusMessage ?? `正在准备第 ${index + 1} 段…`);
      let settled = false;
      const ensurePromise = ensureSegmentUrl(prog.videoId, index).then(
        (url) => {
          settled = true;
          return url;
        },
      );
      const startedAt = Date.now();
      while (token === loadTokenRef.current) {
        const url = segUrlsRef.current.get(index);
        if (url) {
          setWaitingSeg(null);
          waitingSegRef.current = null;
          await startSegment(index, offsetSec, autoplay, url, token);
          return;
        }
        if (autoplay && opts?.allowSkip) {
          const retrySince =
            segmentRetrySinceRef.current.get(index) ?? startedAt;
          // 这段已经重试了一阵还没补上：段口不等了，立刻跳；刚开始
          // 取的给 10 秒宽限，免得白白跳过一段内容。
          const graceMs = Date.now() - retrySince > 15_000 ? 0 : 10_000;
          if (Date.now() - startedAt >= graceMs) {
            let nextReady = -1;
            for (let n = index + 1; n < prog.segments.length; n += 1) {
              if (segUrlsRef.current.has(n)) {
                nextReady = n;
                break;
              }
            }
            if (nextReady >= 0) {
              setWaitingSeg(null);
              waitingSegRef.current = null;
              const skipped = switchStartedRef.current;
              if (skipped) switchStartedRef.current = { ...skipped, to: nextReady };
              await loadSegmentRef.current?.(nextReady, 0, true, {
                allowSkip: true,
                statusMessage: `第 ${index + 1} 段还没取到，先跳到已备好的第 ${nextReady + 1} 段继续听；第 ${index + 1} 段还在后台重试，取回来段号会打✓，想听可点段号。`,
              });
              return;
            }
          }
        }
        if (settled) break;
        await sleep(400);
      }
      if (token !== loadTokenRef.current) return;
      // 确定性失败或重试任务脱身：记下停的位置，取到后自动续播；
      // 状态写明还在重试/可先听后面的段，不假死。
      setWaitingSeg(null);
      waitingSegRef.current = null;
      setPlaying(false);
      if (!segmentPermanentRef.current.has(index)) {
        stalledRef.current = {
          videoId: prog.videoId,
          index,
          offsetSec,
        };
        setStatus(
          `第 ${index + 1} 段还没取到，后台还在持续重试，取到会自动接着播；也可以点后面已备好的段号先听，或点播放再等。`,
        );
      }
      void ensurePromise;
    },
    [
      activeAudio,
      clearPendingMergedSwap,
      ensureSegmentUrl,
      executePendingMergedSwap,
      freezeAudible,
      isMergedCoolingDown,
      prefetchAhead,
      resetClock,
      setStatus,
      startMerged,
      startSegment,
    ],
  );
  loadSegmentRef.current = loadSegment;

  /** 段尾切换/当前段加载失败自动恢复（v4.2，v4.5 不放弃）：
   *  保留播放意图，每轮先强制同步重新确认整档（失败标记只是
   *  90 秒冷却、不是永久封印，冷却内也照样查、只是先按段播，
   *  冷却一过自动切回整档；手动点播放立刻清除冷却），拼好了
   *  从估算位置切整档续播；没整档就清掉失效地址重新取段接着
   *  播。退避立即、0.8、2、5、10、15、30 秒，之后 30 秒一
   *  轮持续恢复到出声或用户暂停，不再几次就放弃停在原地。
   *  失败计数按实际出声时长：中间出声满 4 秒清零。play() 失
   *  败和 error 事件同时触发只跑一条，恢复中又失败记 pending
   *  排下一轮。用户暂停（意图为假）不恢复。 */
  const recoverPlaybackAfterFailure = useCallback(
    (args: { videoId: string; segment: number; positionSec: number }) => {
      const prog = programRef.current;
      if (!prog || prog.videoId !== args.videoId) return;
      if (!wantPlayRef.current && !switchRecoveryRef.current) return;
      // v5.0 恢复路（5.4 退回）：保留播放意图，先强制同步确认
      // 云端整档拼好没有——拼好了从当前位置切整档续播（内存里
      // 已备好完整文件时 startMerged 直接用内存文件）；没整档就
      // 清掉可能已失效的片段地址，重新取当前段接着播。退避重试
      // 不放弃（30 秒一轮），用户暂停才停；出声满 4 秒计数清零。
      const key = `${args.videoId}:${args.segment}`;
      let state = switchRecoveryRef.current;
      if (!state || state.key !== key) {
        state = {
          key,
          videoId: args.videoId,
          segment: args.segment,
          attempts: 0,
          lastAudibleTotal: audibleTotalSec(args.videoId),
          inFlight: false,
          pending: false,
        };
        switchRecoveryRef.current = state;
      }
      if (state.inFlight) {
        state.pending = true;
        return;
      }
      state.inFlight = true;
      wantPlayRef.current = true;
      void (async () => {
        try {
          const delays = [0, 800, 2_000, 5_000, 10_000, 15_000, 30_000];
          for (;;) {
            if (
              programRef.current?.videoId !== args.videoId ||
              !wantPlayRef.current
            ) {
              return;
            }
            const pos = Math.min(
              Math.max(args.positionSec, estimatedPosition()),
              Math.max(0, prog.durationSec - 0.5),
            );
            const mergedUrl = await syncReadyFromServer(args.videoId, {
              force: true,
            }).catch(() => "");
            if (
              programRef.current?.videoId !== args.videoId ||
              !wantPlayRef.current
            ) {
              return;
            }
            if (mergedUrl && !isMergedCoolingDown(args.videoId)) {
              switchRecoveryRef.current = null;
              await startMerged(mergedUrl, pos, true, {
                statusMessage: "已切到完整文件，从当前位置接着播。",
              });
              return;
            }
            // 没整档（或整档冷却中）：清失效地址重取当前段。
            segUrlsRef.current.delete(args.segment);
            const seg = prog.segments[args.segment];
            const offset = seg ? Math.max(0, pos - seg.startSec) : 0;
            await loadSegment(args.segment, offset, true, {
              allowSkip: true,
              bypassMerged: isMergedCoolingDown(args.videoId),
            });
            const audio = activeAudio();
            if (audio && !audio.paused && !audio.error) {
              switchRecoveryRef.current = null;
              return;
            }
            const failure = nextFailureCount(
              {
                videoId: args.videoId,
                count: state.attempts,
                lastAudibleTotal: state.lastAudibleTotal,
              },
              args.videoId,
            );
            state.attempts = failure.count;
            state.lastAudibleTotal = failure.lastAudibleTotal;
            const delay =
              delays[Math.min(state.attempts, delays.length - 1)] ?? 30_000;
            setStatus(
              "这一段这次没接上，后台还在自动恢复，取到就接着播；也可以点暂停先停下。",
            );
            await sleep(delay);
          }
        } finally {
          state.inFlight = false;
          if (
            state.pending &&
            switchRecoveryRef.current === state &&
            wantPlayRef.current
          ) {
            state.pending = false;
            recoverPlaybackRef.current?.(args);
          }
        }
      })();
    },
    [
      activeAudio,
      audibleTotalSec,
      estimatedPosition,
      isMergedCoolingDown,
      loadSegment,
      nextFailureCount,
      setStatus,
      startMerged,
      syncReadyFromServer,
    ],
  );
  recoverPlaybackRef.current = recoverPlaybackAfterFailure;

  /** 整档连续失败退回按段重取（v4.5）：整档进 90 秒冷却（不是
   *  永久封印），清掉手机上记的旧片段地址，经 getSegment 重新
   *  取段从估算位置接着听；冷却过后同步/恢复自动再确认整档，
   *  手动点播放立刻清除冷却重新确认。onEnded 提前 ended 与
   *  onAudioError 整档出错共用。 */
  const fallbackToSegments = useCallback(
    (pos: number, note: string) => {
      const prog = programRef.current;
      if (!prog) return;
      // v5.0 退回路（5.4 退回）：整档连续失败就进 90 秒冷却，
      // 清掉手机上记的旧片段地址，经 getSegment 重新取段从当前
      // 位置接着听；冷却过后同步/恢复自动再确认整档，手动点
      // 播放立刻清除冷却重新确认。不停在原地等手动点。
      freezeAudible();
      clearMergedRetry();
      clearPendingMergedSwap(prog.videoId);
      markMergedFailed(prog.videoId);
      mergedRef.current = null;
      setMergedMode(false);
      setMergedPartialThroughSec(null);
      segUrlsRef.current = new Map();
      positionRef.current = Math.min(
        Math.max(0, pos),
        Math.max(0, prog.durationSec - 0.5),
      );
      setPosition(positionRef.current);
      setStatus(note);
      const indexRaw = prog.segments.findIndex(
        (seg) => positionRef.current < seg.startSec + seg.durationSec,
      );
      const index = indexRaw === -1 ? prog.segments.length - 1 : indexRaw;
      const seg = prog.segments[index];
      if (seg) {
        void loadSegment(index, Math.max(0, positionRef.current - seg.startSec), true, {
          allowSkip: true,
          bypassMerged: true,
          statusMessage: note,
        });
      }
      savePlaybackSession(true);
    },
    [
      clearMergedRetry,
      clearPendingMergedSwap,
      freezeAudible,
      loadSegment,
      markMergedFailed,
      savePlaybackSession,
      setStatus,
    ],
  );

  const seekTo = useCallback(
    (globalSec: number) => {
      const prog = programRef.current;
      const audio = activeAudio();
      if (!prog || prog.segments.length === 0) return;
      const target = Math.min(Math.max(0, globalSec), prog.durationSec - 0.5);
      // 本地增量拼接（v4.7）：拖到已拼好的连续数据范围内就切
      // 入/换上更长的连续文件定位；拖到还没拼到的地方退出拼接
      // 播放、按段取那一段，拼接在后台继续往后拼。
      const mergedNow = mergedRef.current;
      if (
        mergedNow?.videoId === prog.videoId &&
        mergedNow.partialThroughSec &&
        target > mergedNow.partialThroughSec - 1
      ) {
        if (
          maybeSwitchAssembledRef.current?.(
            target,
            wantPlayRef.current || playing || waitingSegRef.current !== null,
          )
        ) {
          return;
        }
        mergedRef.current = null;
        setMergedMode(false);
        setMergedPartialThroughSec(null);
      } else if (mergedNow?.videoId !== prog.videoId) {
        if (
          maybeSwitchAssembledRef.current?.(
            target,
            wantPlayRef.current || playing || waitingSegRef.current !== null,
          )
        ) {
          return;
        }
      }
      // 整档单文件播放（v3.8）：直接在文件内定位，不换段。
      // 本地拼接连续文件内拖动时待段界切换跟着新位置重排
      // （v4.8），拖到哪段就等哪段播完再切完整文件。
      if (mergedRef.current?.videoId === prog.videoId && audio) {
        clearSwitchTimer();
        rearmPendingBoundary(target);
        positionRef.current = target;
        resetClock(prog.videoId, target);
        freezeAudible();
        // 拖动定位后看门狗停滞计时重新起算（v4.7），定位缓冲
        // 的几秒不误判停滞重装。
        watchdogRef.current.lastCurrentTime = target;
        watchdogRef.current.lastAdvanceMs = Date.now();
        watchdogRef.current.lastAudibleAdvanceMs = Date.now();
        watchdogRef.current.waitingSinceMs = null;
        watchdogRef.current.pausedSinceMs = null;
        try {
          const durationOk =
            Number.isFinite(audio.duration) &&
            audio.duration > prog.durationSec * 0.8;
          audio.currentTime = durationOk
            ? Math.min(target, Math.max(0, audio.duration - 0.3))
            : target;
        } catch {
          // 定位失败保持原位置，timeupdate 会把显示拉回真实位置
        }
        setPosition(target);
        savePlaybackSession(true);
        return;
      }
      const index = prog.segments.findIndex(
        (s) => target < s.startSec + s.durationSec,
      );
      const segIndex = index === -1 ? prog.segments.length - 1 : index;
      const seg = prog.segments[segIndex];
      if (!seg) return;
      clearSwitchTimer();
      positionRef.current = target;
      resetClock(prog.videoId, target);
      freezeAudible();
      if (
        segIndex === currentSegRef.current &&
        loadedSegRef.current === segIndex &&
        audio &&
        audio.src &&
        !audio.src.startsWith("data:")
      ) {
        audio.currentTime = target - seg.startSec;
        rearmPendingBoundary(target);
        setPosition(target);
        savePlaybackSession(true);
        return;
      }
      void loadSegment(
        segIndex,
        target - seg.startSec,
        wantPlayRef.current || playing || waitingSegRef.current !== null,
      );
    },
    [
      activeAudio,
      clearSwitchTimer,
      freezeAudible,
      loadSegment,
      playing,
      rearmPendingBoundary,
      resetClock,
      savePlaybackSession,
    ],
  );

  const resolve = useMutation({
    mutationFn: (args: { value: string; attempt: number }) =>
      api.resolveVideo({ url: args.value, attempt: args.attempt }),
    // 失败由 playProgram 自动重试，全部失败才在那里如实提示。
    onError: () => undefined,
  });

  const filingInFlightRef = useRef<Set<string>>(new Set());

  /** 频道节目列表里播放过的节目自动归类：节目收藏最外层确保有与频道
   *  同名的分类（没有就新建），把这档节目放进去；原来在别的分类会移
   *  过来，已在该分类里不重复加。两边同一档节目、共用同一份缓存。
   *  归类失败不挡播放，只在列表/播放界面如实提示。 */
  const fileChannelPlay = useCallback(
    async (filing: ChannelFiling) => {
      // 同一档同时只归类一次（小三角、继续播放等入口可能连着触发）。
      const key = `${filing.channelId}:${filing.videoId}`;
      if (filingInFlightRef.current.has(key)) return;
      filingInFlightRef.current.add(key);
      try {
        const res = await api.fileChannelPlayedProgram(filing);
        if (res.ok) {
          if (programRef.current?.videoId === filing.videoId) {
            programRef.current = {
              ...programRef.current,
              isFavoriteProgram: true,
            };
            setProgram(programRef.current);
          }
          // 已经在同名分类里、这次没变化就不打扰；新建/加入/移过来才提示。
          if (!res.alreadyInCategory) {
            setListNote(res.message);
            setFavNote(res.message);
          }
        } else {
          setListNote(`自动归类没成功：${res.message}`);
          setFavNote(`自动归类没成功：${res.message}`);
        }
      } catch {
        setListNote("自动归类时网络出错，节目照常播放；过一会儿再播放一次会再归类。");
        setFavNote("自动归类时网络出错，节目照常播放；过一会儿再播放一次会再归类。");
      }
      filingInFlightRef.current.delete(key);
      refreshLibrary();
    },
    [refreshLibrary],
  );

  /** 界面开着时顺手推进云端下载队列（边播边下的百分比涨得快）；
   *  任务退避等待持续重试时睡到下一轮再推，关掉空间后由后台 agent
   *  任务和每 2 分钟的空间自带定时推进接着下。只跑一条循环。 */
  const advanceQueueInBackground = useCallback(() => {
    if (queueAdvanceLoopRef.current) return;
    queueAdvanceLoopRef.current = true;
    void (async () => {
      try {
        for (let guard = 0; guard < 300; guard += 1) {
          const adv = await api.advanceDownloadQueue({}).catch(() => null);
          refreshLibrary();
          // v4.2：正在播的这档刚下齐拼好整档（任务完成/队列空
          // 了）立刻强制同步切整档，不只靠列表刷新那条路，免得
          // 同步被漏掉、段尾还握着已删片段地址。
          const currentId = programRef.current?.videoId;
          if (
            currentId &&
            adv &&
            (!adv.active || adv.job?.status === "done") &&
            (!adv.job || adv.job.videoId === currentId)
          ) {
            void syncReadyRef.current?.(currentId, { force: true });
          }
          if (!adv || !adv.active) break;
          if (adv.retryAfterSec > 0) {
            await sleep(Math.min(adv.retryAfterSec, 95) * 1_000);
          }
        }
      } finally {
        queueAdvanceLoopRef.current = false;
      }
    })();
  }, [refreshLibrary]);

  /** 点播放就把这档加入云端后台下载队列（v3.6 边播边下，v3.9
   *  拼好删片段）：播放本身不等全部下完，第一段/整档就绪先播；
   *  队列在云端逐段下进缓存，下齐拼成整档并删除片段，列表百分
   *  比随之涨到 100%，暂停/切走节目/关掉空间队列都继续。整档
   *  已拼好的也入队：推进时重新解析确认源节目有没有被修改，变
   *  了删旧整档从零重新下载拼接。已在队列服务端不重复排。 */
  const enqueuePlaybackDownload = useCallback(
    (videoId: string, title: string) => {
      void (async () => {
        const res = await callWithRetry(
          () =>
            api.requestBackgroundDownload({
              targets: [{ videoId, title }],
              kind: "playback",
            }),
          { delays: [1_200, 3_000] },
        ).catch(() => null);
        refreshLibrary();
        if (res) {
          advanceQueueInBackground();
        } else {
          setListNote(
            "这档节目的后台下载队列这次没加上，播放照常、后面段会边播边预取；过一会儿再点播放会再加。",
          );
        }
      })();
    },
    [advanceQueueInBackground, refreshLibrary],
  );

  /** 播一档节目。goPlayer=true 进播放界面；false 就在当前清单界面里播，
   *  不切换界面。queueIds 给了就按这个顺序连续播放。channelFiling 给了
   *  说明是从频道节目列表里播的，解析成功后自动归类到频道同名分类。
   *  startAtSec/autoplay/restored 是页面重载后恢复上次播放用的
   *  （v3.7）：从保存的位置接着播，自动播放被拦就停在那里等点播放。 */
  const playProgram = useCallback(
    async (
      videoId: string,
      opts: {
        goPlayer: boolean;
        returnView: PlayerReturn;
        queueIds?: string[];
        queueIndex?: number;
        channelFiling?: ChannelFiling;
        startAtSec?: number;
        autoplay?: boolean;
        restored?: boolean;
      },
    ) => {
      const audio = activeAudio();
      const playToken = ++playTokenRef.current;
      playStartedAtRef.current = performance.now();
      if (opts.queueIds) {
        queueRef.current = {
          ids: opts.queueIds,
          index: opts.queueIndex ?? 0,
          returnView: opts.returnView,
          channelId: opts.channelFiling?.channelId,
        };
        setQueueInfo(
          opts.queueIds.length > 1
            ? { index: opts.queueIndex ?? 0, total: opts.queueIds.length }
            : null,
        );
      }
      // 在点击手势里先解锁两个播放器（静音），分段回来、段尾切换到
      // 备用播放器时才能直接播，不被自动播放策略拦。
      if (!playing && programRef.current?.videoId !== videoId) {
        // 不等静音播放的 promise：有些浏览器它要十几秒才 resolve，
        // 会把起播堵住。手势里调用 play() 本身就完成解锁，最多等
        // 250 毫秒就继续走缓存起播。
        await Promise.all(
          audioRefs.current.map(async (el, slot) => {
            if (!el) return;
            try {
              revokeSlotBlob(slot);
              el.muted = false;
              el.volume = 1;
              el.src = SILENT_WAV;
              await Promise.race([
                el.play().catch(() => undefined),
                new Promise((resolve) => setTimeout(resolve, 250)),
              ]);
              el.pause();
            } catch {
              // 解锁失败不挡路，后面播放被拦会提示点播放按钮
            }
          }),
        );
      }
      setError("");
      setCaptureNote("");
      setFavNote("");
      setPlayerReturn(opts.returnView);
      if (opts.goPlayer) setView("player");
      if (
        programRef.current?.videoId === videoId &&
        audio?.src &&
        !audio.src.startsWith("data:")
      ) {
        // 同一档节目：不重新解析，直接继续播。从频道列表里点的，
        // 照样自动归类到频道同名分类。边播边下的队列也确保已加入。
        if (opts.channelFiling) void fileChannelPlay(opts.channelFiling);
        enqueuePlaybackDownload(videoId, programRef.current.title);
        if (
          opts.startAtSec !== undefined &&
          Math.abs(opts.startAtSec - positionRef.current) > 2
        ) {
          seekTo(opts.startAtSec);
          if (opts.autoplay === false) {
            wantPlayRef.current = false;
            audio.pause();
            setPlaying(false);
          }
          return;
        }
        if (opts.autoplay === false) {
          wantPlayRef.current = false;
          audio.pause();
          setPlaying(false);
          return;
        }
        // 手动再点播放：自动恢复次数重置、整档失败冷却立刻清除
        // 并重新确认整档（v4.5，失败标记不永久封印），重新试一轮。
        switchRecoveryRef.current = null;
        prematureEndedRef.current = null;
        segPrematureRef.current = null;
        clearMergedFailed(videoId);
        void syncReadyFromServer(videoId, { force: true });
        if (waitingSegRef.current !== null) {
          const seg = programRef.current.segments[currentSegRef.current];
          const offset = seg
            ? Math.max(
                0,
                Math.max(position, estimatedPosition()) - seg.startSec,
              )
            : 0;
          await loadSegment(currentSegRef.current, offset, true);
          return;
        }
        wantPlayRef.current = true;
        if (!audio.paused) playStartedAtRef.current = null;
        if (mergedRef.current?.videoId === videoId && audio.paused) {
          // 整档已装好暂停着：立刻重试出声，canplay/退避兜底。
          scheduleMergedPlayRetry(videoId, mergedRef.current.url, {
            reset: true,
          });
          return;
        }
        // 本地增量拼接已拼好覆盖当前位置就切入连续播放（v4.7）。
        startAssemblyRef.current?.(videoId);
        if (
          mergedRef.current?.videoId !== videoId &&
          maybeSwitchAssembledRef.current?.(
            Math.max(position, estimatedPosition()),
            true,
          )
        ) {
          return;
        }
        try {
          await audio.play();
          setPlaying(true);
          setStatus("");
          if (mergedRef.current?.videoId !== videoId) {
            prefetchAhead(videoId, currentSegRef.current);
            // 分段已下齐但还没切整档：补拼整档删片段并切过去。
            maybePrepareMerged(videoId);
          }
        } catch {
          // 当前段地址可能已随拼整档删除：保留意图，自动查整档
          // 切过去续播，不停在原地只提示点播放（v4.2）。
          setPlaying(false);
          recoverPlaybackRef.current?.({
            videoId,
            segment: currentSegRef.current,
            positionSec: positionRef.current,
          });
        }
        return;
      }
      // 换一档节目：先停掉旧的，清掉旧封面/截帧和段状态。旧节目
      // 边播边下的云端队列不取消，继续在后台下完。
      const prevProgram = programRef.current;
      wantPlayRef.current = false;
      clearSwitchTimer();
      clearMergedRetry();
      switchRecoveryRef.current = null;
      prematureEndedRef.current = null;
      segPrematureRef.current = null;
      // 点播放一档新节目：整档失败冷却清除，重新确认整档（v4.5）。
      clearMergedFailed(videoId);
      freezeAudible();
      audibleRef.current = { videoId, totalSec: 0, sinceMs: null };
      resetClock(videoId, opts.startAtSec ?? 0);
      mergedSwapFetchRef.current = "";
      clearPendingMergedSwap();
      hiddenSwitchRiskRef.current = null;
      standbyFetchFailedRef.current = new Set();
      standbyFetchSeqRef.current += 1;
      standbyPrepRef.current = null;
      mergedRef.current = null;
      setMergedMode(false);
      setMergedPartialThroughSec(null);
      mergedPrepRef.current = "";
      revokeMergedLocal();
      revokeSlotBlob(0);
      revokeSlotBlob(1);
      for (const el of audioRefs.current) el?.pause();
      // 本地增量拼接只留当前一档（v4.7）：换节目先停旧声音再
      // 释放旧拼接数据，新节目下载片段后重新逐段拼接。
      clearAssembly();
      activeAudioRef.current = 0;
      standbySegRef.current = -1;
      standbyUrlRef.current = "";
      switchStartedRef.current = null;
      segmentRetrySinceRef.current = new Map();
      segmentPermanentRef.current = new Set();
      stalledRef.current = null;
      setWaitingSeg(null);
      waitingSegRef.current = null;
      setPreparingSet(new Set());
      setRetryingSet(new Set());
      setLastSwitchGapMs(null);
      setPlaying(false);
      programRef.current = null;
      setProgram(null);
      // 切换到其他节目播放（v4.6）：旧节目云端已拼成完整文件就
      // 删掉它留在本地的声音副本（含为完整音频下载备好的文件）；
      // 还没拼好先向服务端确认，确认拼好了才删。上面的槽位释放
      // 已停掉旧声音，这里补上内存文件缓存那份，不累积。
      if (prevProgram && prevProgram.videoId !== videoId) {
        void releaseLocalCopiesIfCloudMerged(prevProgram.videoId, {
          knownMergedUrl: prevProgram.mergedUrl,
        });
      }
      setCaptured(null);
      positionRef.current = opts.startAtSec ?? 0;
      setPosition(opts.startAtSec ?? 0);
      setCurrentSeg(0);
      currentSegRef.current = 0;
      setReadySet(new Set());
      loadedSegRef.current = -1;
      // 缓存优先起播（v3.6）：已有存档分段表/缓存段时直接用缓存段
      // 立即起播，不先重新解析、不等实例响应；解析刷新和后续段下载
      // 放后台并行。没存档才走下面的解析流程。
      setStatus("正在确认这档节目…");
      // 本地存的分段表优先：上次播过/解析过的节目点播放直接用本地
      // 分段表+已缓存段地址起播，不等服务端（服务端忙于后台下载时
      // 也不排队）；服务端缓存视图和解析刷新随后后台对齐。
      let localProgram: Program | null = null;
      try {
        const raw = localStorage.getItem(`yg-program-${videoId}`);
        if (raw) {
          const parsed = JSON.parse(raw) as {
            version: string;
            program: Program;
          };
          // 不按版本号作废本地分段表：升级版本后上次存的分段表
          // 照样能起播/恢复位置，云端同步会随后对齐最新状态。
          if (
            parsed.program?.videoId === videoId &&
            parsed.program.segments?.length > 0
          ) {
            localProgram = parsed.program;
          }
        }
      } catch {
        localProgram = null;
      }
      const cachedProgram = localProgram
        ? null
        : await api.getCachedProgram({ videoId }).catch(() => null);
      if (playTokenRef.current !== playToken) return;
      let result: Program | null =
        localProgram ??
        (cachedProgram && cachedProgram.ok ? cachedProgram : null);
      const fromCache = result !== null;
      if (!result) {
        setStatus("正在解析节目、取封面、准备第一段声音（30 秒）…");
        // 解析偶发失败自动重试（服务端内部也会换实例/换路线），
        // 全部失败才提示，不用用户反复点。
        result = await callWithRetry(
        (attempt) =>
          resolve.mutateAsync({
            value: `https://www.youtube.com/watch?v=${videoId}`,
            attempt,
          }),
        {
          delays: [1_500, 4_000, 10_000, 20_000, 40_000],
          shouldRetry: (r) => !r.ok,
          isCancelled: () => playTokenRef.current !== playToken,
          onSlow: () => {
            if (playTokenRef.current !== playToken) return;
            setStatus(
              "解析这次花的时间有点长，还在解析；再等一会儿没回来会自动重试…",
            );
          },
          onRetry: (attempt, reason) => {
            if (playTokenRef.current !== playToken) return;
            setStatus(
              reason === "timeout"
                ? `解析等太久没回来，正在自动重试（第 ${attempt} 次），稍等…`
                : `解析这次没通，正在自动重试（第 ${attempt} 次），稍等…`,
            );
          },
        },
        ).catch(() => null);
        if (playTokenRef.current !== playToken) return;
      }
      if (!result) {
        setError("解析请求持续重试后还是没发出去，检查网络后再点播放。");
        setStatus("");
        if (!opts.goPlayer) {
          setListNote("解析请求持续重试后还是没发出去，检查网络后再点播放。");
        }
        return;
      }
      queryClient.invalidateQueries({ queryKey: ["recents"] });
      if (!result.ok) {
        setError(result.message);
        setStatus("");
        if (!opts.goPlayer) setListNote(result.message);
        return;
      }
      programRef.current = result;
      setProgram(result);
      segUrlsRef.current = new Map(
        result.readySegmentUrls.map((r) => [r.index, r.url]),
      );
      inflightRef.current = new Map();
      setReadySet(
        new Set(result.segments.filter((s) => s.ready).map((s) => s.index)),
      );
      setStatus(result.message);
      if (!opts.goPlayer) setListNote("");
      // 从频道节目列表里播放的：解析成功就自动归类到频道同名分类
      // （不挡第一段声音，归类结果提示会随后显示）。
      if (opts.channelFiling) {
        void fileChannelPlay({
          ...opts.channelFiling,
          title: opts.channelFiling.title || result.title,
          durationSec: opts.channelFiling.durationSec || result.durationSec,
          published: opts.channelFiling.published || result.published,
        });
      }
      // 锁屏封面（v5.3）：只用已存手机本地的封面 blob 地址，
      // 不把云端封面地址交给系统——否则息屏/锁屏显示时系统会
      // 向云端取图。本地还没有就先不设 artwork，亮屏把封面存
      // 到本地后 ensureLocalCover 再补设；不挡播放出声。
      if ("mediaSession" in navigator) {
        const localCoverUrl = coverObjectUrlsRef.current.get(videoId);
        navigator.mediaSession.metadata = new MediaMetadata({
          title: result.title,
          artist: result.author || "听油管",
          artwork: localCoverUrl
            ? [{ src: localCoverUrl, sizes: "1280x720", type: "image/jpeg" }]
            : [],
        });
      }
      void ensureLocalCover(videoId, result.coverUrl);
      // 边播边下（v5.0）：加入云端后台队列（不等待），已拼整档
      // 先播云端整档、未拼好先播当前段，队列在云端把所有段下
      // 完拼成整档保留；已拼好的在队列里只重新解析确认源节目
      // 有没有变化，不重下全部段。暂停恢复不自动下载。
      if (opts.autoplay !== false) {
        enqueuePlaybackDownload(videoId, result.title);
      }
      try {
        localStorage.setItem(
          `yg-program-${videoId}`,
          JSON.stringify({
            version: APP_VERSION,
            program: result,
          }),
        );
      } catch {
        // 本地存不下不挡播放
      }
      if (localProgram) {
        // 本地分段表的打勾可能是旧的，立刻跟云端对齐一次。
        void syncReadyFromServer(videoId);
      }
      if (fromCache) {
        // 解析刷新放后台并行：更新存档流地址/封面，不挡起播；延后
        // 几秒再发，不跟起播和边播边下队列抢服务端。没变化只更新
        // 标题等元信息；发现源节目内容已变化（v3.9，服务端已删旧
        // 整档与片段）就换上新分段表、切回分段从当前位置重新取段
        // 接着听，并重新入队下载拼接，不继续播旧整档。
        const runBackgroundResolve = (coverRetry = 0) => {
          // v5.3：息屏不发解析/取封面请求（解析会顺带取封面、
          // 回来还会换封面图地址触发取图）。息屏时推迟到亮屏
          // 回来再跑，播放本身不靠这次刷新。
          if (document.visibilityState !== "visible") {
            const onVisible = () => {
              if (document.visibilityState !== "visible") return;
              document.removeEventListener("visibilitychange", onVisible);
              runBackgroundResolve(coverRetry);
            };
            document.addEventListener("visibilitychange", onVisible);
            return;
          }
          void api
          .resolveVideo({
            url: `https://www.youtube.com/watch?v=${videoId}`,
            attempt: 0,
          })
          .then((fresh) => {
            if (!fresh.ok || programRef.current?.videoId !== videoId) return;
            const current = programRef.current;
            const changed =
              fresh.contentChanged ||
              Boolean(current.mergedUrl && !fresh.mergedUrl) ||
              Math.abs(fresh.durationSec - current.durationSec) > 2;
            if (changed) {
              programRef.current = fresh;
              setProgram(fresh);
              segUrlsRef.current = new Map(
                fresh.readySegmentUrls.map((r) => [r.index, r.url]),
              );
              inflightRef.current = new Map();
              setReadySet(
                new Set(
                  fresh.segments.filter((s) => s.ready).map((s) => s.index),
                ),
              );
              segmentRetrySinceRef.current = new Map();
              segmentPermanentRef.current = new Set();
              mergedRef.current = null;
              setMergedMode(false);
              setMergedPartialThroughSec(null);
              clearAssembly(videoId);
              clearPendingMergedSwap(videoId);
              clearMergedFailed(videoId);
              try {
                localStorage.setItem(
                  `yg-program-${videoId}`,
                  JSON.stringify({ version: APP_VERSION, program: fresh }),
                );
              } catch {
                // 本地存不下不挡播放
              }
              const note =
                "发现源节目内容已变化，旧整档已删除，正在按新内容重新下载拼接…";
              setStatus(note);
              setListNote(note);
              const pos = Math.min(
                Math.max(0, positionRef.current),
                Math.max(0, fresh.durationSec - 0.5),
              );
              // 源变化后按新分段边播边下接着听（暂停状态只提示，
              // 点播放再播）。
              if (wantPlayRef.current) {
                void playProgramRef.current?.(videoId, {
                  goPlayer: viewRef.current === "player",
                  returnView: opts.returnView,
                  queueIds: queueRef.current?.ids,
                  queueIndex: queueRef.current?.index,
                  startAtSec: pos,
                });
              }
              refreshLibrary();
              return;
            }
            if (fresh.segments.length === current.segments.length) {
              programRef.current = {
                ...current,
                title: fresh.title,
                author: fresh.author,
                authorId: fresh.authorId,
                durationSec: fresh.durationSec,
                coverUrl: fresh.coverUrl || current.coverUrl,
                isFavoriteProgram: fresh.isFavoriteProgram,
                isFavoriteChannel: fresh.isFavoriteChannel,
                mergedUrl: fresh.mergedUrl || current.mergedUrl,
              };
              setProgram(programRef.current);
              if (programRef.current.coverUrl) {
                void ensureLocalCoverRef.current(
                  videoId,
                  programRef.current.coverUrl,
                );
              } else if (coverRetry < 2) {
                // 服务端封面后台补取还没存好（v5.3 解析不等封面）：
                // 亮屏再刷新一两次拿封面地址存本地，息屏自动推迟。
                setTimeout(() => runBackgroundResolve(coverRetry + 1), 6_000);
              }
            }
          })
            .catch(() => undefined);
        };
        setTimeout(runBackgroundResolve, 4_000);
      }
      const startAt = Math.min(
        Math.max(0, opts.startAtSec ?? 0),
        Math.max(0, result.durationSec - 0.5),
      );
      const startIndexRaw = result.segments.findIndex(
        (s) => startAt < s.startSec + s.durationSec,
      );
      const startIndex =
        startIndexRaw === -1 ? result.segments.length - 1 : startIndexRaw;
      const restoredMessage = opts.restored
        ? opts.autoplay === false
          ? `已恢复到上次的位置 ${fmt(startAt)}，点播放继续听。`
          : `已恢复到上次播放位置 ${fmt(startAt)}；如果没自动出声，点播放继续听。`
        : undefined;
      // v5.0 播放规则（5.4 退回）：已拼整档点播放先播云端整档
      // 出声，后台把整档备到手机内存、备好切内存文件；未拼好从
      // 当前段边播边下，云端下齐拼成整档后当前段播完再切完整
      // 文件。不等整档下到手机才出声，不把音频落盘存手机本地。
      // 暂停恢复只装好位置停住，不自动下载。
      if (result.mergedUrl) {
        await startMerged(result.mergedUrl, startAt, opts.autoplay !== false, {
          statusMessage:
            restoredMessage ??
            (opts.autoplay === false
              ? "整档已拼好，点播放直接播完整文件，后台把整档备到手机内存。"
              : "整档已拼好，正在播放云端完整文件；后台把整档备到手机内存，备好切内存文件接着播，息屏不靠网络。"),
        });
      } else {
        const seg = result.segments[startIndex];
        await loadSegment(
          startIndex,
          seg ? Math.max(0, startAt - seg.startSec) : 0,
          opts.autoplay !== false,
          {
            statusMessage:
              restoredMessage ??
              (opts.autoplay === false
                ? "已恢复到这个位置，点播放从这里边播边下接着听。"
                : undefined),
          },
        );
      }
      savePlaybackSession(true);
      refreshLibrary();
    },
    [
      activeAudio,
      clearAssembly,
      clearMergedFailed,
      clearMergedRetry,
      clearPendingMergedSwap,
      clearSwitchTimer,
      enqueuePlaybackDownload,
      estimatedPosition,
      fileChannelPlay,
      freezeAudible,
      loadSegment,
      maybePrepareMerged,
      playing,
      position,
      prefetchAhead,
      queryClient,
      resetClock,
      resolve,
      refreshLibrary,
      releaseLocalCopiesIfCloudMerged,
      revokeMergedLocal,
      revokeSlotBlob,
      savePlaybackSession,
      scheduleMergedPlayRetry,
      seekTo,
      setReadySet,
      setStatus,
      startMerged,
      swapToMerged,
      syncReadyFromServer,
    ],
  );

  playProgramRef.current = playProgram;

  // 页面打开时恢复上次播放会话（v3.7）：上次在播放界面、或正在
  // 播放时页面被系统回收重载，回来自动回到播放界面和上次位置并
  // 尝试续播；自动播放被拦就停在位置上，点一次播放继续。只恢复
  // 24 小时内的会话；上次已回到主界面并暂停的，不打扰、正常打开。
  useEffect(() => {
    if (restoreAttemptedRef.current) return;
    restoreAttemptedRef.current = true;
    let session: PlaybackSession | null = null;
    try {
      const raw = localStorage.getItem("youguan-playback-session");
      if (raw) session = JSON.parse(raw) as PlaybackSession;
    } catch {
      session = null;
    }
    if (!session || !/^[\w-]{11}$/.test(session.videoId)) return;
    if (Date.now() - session.updatedAt > 24 * 60 * 60 * 1000) return;
    if (session.view !== "player" && !session.wantPlay) return;
    if (programRef.current) return;
    setUrl(`https://www.youtube.com/watch?v=${session.videoId}`);
    if (typeof session.categoryView === "number") {
      setCategoryView(session.categoryView);
    }
    if (session.selectedChannel) {
      setSelectedChannel(session.selectedChannel);
    }
    if (session.view === "programs") setView("programs");
    if (session.view === "recent") setView("recent");
    if (session.view === "audioFiles") setView("audioFiles");
    if (session.view === "channel" && session.selectedChannel) {
      setView("channel");
    }
    void playProgram(session.videoId, {
      goPlayer: session.view === "player",
      returnView: session.playerReturn ?? "input",
      queueIds: session.queue?.ids,
      queueIndex: session.queue?.index,
      // 频道文件夹里连续播放恢复后，队列下一档仍自动归类。
      channelFiling:
        session.queue?.channelId &&
        session.selectedChannel?.channelId === session.queue.channelId
          ? {
              videoId: session.videoId,
              channelId: session.queue.channelId,
              title: session.title,
            }
          : undefined,
      startAtSec: session.positionSec,
      autoplay: session.wantPlay,
      restored: true,
    });
  }, [playProgram]);

  /** 首页输入框点「确定」/点自动补全建议：进播放界面播。 */
  const start = useCallback(
    async (value: string) => {
      const videoId = parseVideoId(value);
      if (!videoId) {
        setError(
          "没认出这是油管节目链接。可以粘贴 watch、youtu.be、shorts 链接，或者只输入 11 位视频 ID。",
        );
        return;
      }
      await playProgram(videoId, {
        goPlayer: true,
        returnView: "input",
        queueIds: [videoId],
      });
    },
    [playProgram],
  );

  /** 清单里点节目名称：进播放界面播这档（正在播的就是它则直接进去）。
   *  从频道节目列表点名称进播放界面播放，也算播放过，自动归类到
   *  频道同名分类（channelMeta 带节目信息）。 */
  const openPlayer = useCallback(
    (
      videoId: string,
      returnView: PlayerReturn,
      channelMeta?: { title: string; durationSec?: number; published?: number },
    ) => {
      const channelFiling: ChannelFiling | undefined =
        returnView === "channel" && selectedChannel && channelMeta
          ? {
              videoId,
              channelId: selectedChannel.channelId,
              title: channelMeta.title,
              durationSec: channelMeta.durationSec,
              published: channelMeta.published,
            }
          : undefined;
      if (programRef.current?.videoId === videoId) {
        if (channelFiling) void fileChannelPlay(channelFiling);
        setPlayerReturn(returnView);
        setView("player");
        return;
      }
      void playProgram(videoId, {
        goPlayer: true,
        returnView,
        queueIds: [videoId],
        channelFiling,
      });
    },
    [fileChannelPlay, playProgram, selectedChannel],
  );

  const togglePlay = useCallback(async () => {
    const audio = activeAudio();
    if (!programRef.current) {
      await start(url);
      return;
    }
    if (!audio) return;
    if (waitingSegRef.current !== null) {
      // 整档完整文件自动续播/重试中点播放键：暂停，不再自动续
      // 播；点播放从当前位置接着听完整文件（不说按段播放）。
      if (mergedRef.current?.videoId === programRef.current.videoId) {
        wantPlayRef.current = false;
        clearMergedRetry();
        if (prematureEndedRef.current?.timer) {
          clearTimeout(prematureEndedRef.current.timer);
        }
        prematureEndedRef.current = null;
        switchRecoveryRef.current = null;
        setWaitingSeg(null);
        waitingSegRef.current = null;
        audio.pause();
        setPlaying(false);
        setStatus(
          mergedRef.current?.partialThroughSec
            ? "已暂停，点播放从当前位置接着听本地拼接的连续声音。"
            : "已暂停，点播放从当前位置接着听完整文件。",
        );
        savePlaybackSession(true);
        return;
      }
      // 正在等当前段取到：点播放键是暂停等待。后台重试和边播边下
      // 的云端队列都继续，段取到后点播放接着听。
      const index = waitingSegRef.current;
      loadTokenRef.current += 1;
      wantPlayRef.current = false;
      clearMergedRetry();
      switchRecoveryRef.current = null;
      setWaitingSeg(null);
      waitingSegRef.current = null;
      setPlaying(false);
      const seg = programRef.current.segments[index];
      stalledRef.current = {
        videoId: programRef.current.videoId,
        index,
        offsetSec: seg ? Math.max(0, position - seg.startSec) : 0,
      };
      setStatus(
        `已暂停等待第 ${index + 1} 段；后台还在持续重试、云端也在边播边下，取到后点播放接着听。`,
      );
      return;
    }
    if (playing) {
      wantPlayRef.current = false;
      clearSwitchTimer();
      clearMergedRetry();
      if (prematureEndedRef.current?.timer) {
        clearTimeout(prematureEndedRef.current.timer);
      }
      prematureEndedRef.current = null;
      // 暂停位置按估算位置记（currentTime 卡住时也不丢已听的）。
      positionRef.current = Math.max(
        positionRef.current,
        estimatedPosition(),
      );
      setPosition(positionRef.current);
      freezeAudible();
      audio.pause();
      setPlaying(false);
      savePlaybackSession(true);
      return;
    }
    // 从频道节目列表进来、暂停后又继续播的，也算在频道下播放过，
    // 自动归类到频道同名分类（已在里面则不重复加、不提示）。
    if (
      playerReturn === "channel" &&
      selectedChannel &&
      (!programRef.current.authorId ||
        programRef.current.authorId === selectedChannel.channelId)
    ) {
      void fileChannelPlay({
        videoId: programRef.current.videoId,
        channelId: selectedChannel.channelId,
        title: programRef.current.title,
        durationSec: programRef.current.durationSec,
        published: programRef.current.published,
      });
    }
    wantPlayRef.current = true;
    // 手动点播放重置自动恢复次数、整档失败冷却立刻清除并重新
    // 确认整档（v4.5，失败标记不永久封印），重新试一轮。同步
    // 查到整档会按估算位置切过去；下面先按当前段出声不等它。
    switchRecoveryRef.current = null;
    prematureEndedRef.current = null;
    segPrematureRef.current = null;
    clearMergedFailed(programRef.current.videoId);
    if (mergedRef.current?.videoId !== programRef.current.videoId) {
      void syncReadyFromServer(programRef.current.videoId, { force: true });
    }
    // 整档单文件播放（v3.8）：直接续播当前文件，不走分段装载。
    // 整档已装好暂停着也走这里立刻重试，canplay/退避兜底。
    if (mergedRef.current?.videoId === programRef.current.videoId) {
      scheduleMergedPlayRetry(
        programRef.current.videoId,
        mergedRef.current.url,
        { reset: true },
      );
      return;
    }
    // 本地增量拼接已拼好覆盖当前位置（v4.7）：恢复播放直接切
    // 入连续声音，不再按段播。
    startAssemblyRef.current?.(programRef.current.videoId);
    if (
      maybeSwitchAssembledRef.current?.(
        Math.max(position, estimatedPosition()),
        true,
      )
    ) {
      return;
    }
    if (
      !audio.src ||
      audio.src.startsWith("data:") ||
      loadedSegRef.current !== currentSegRef.current
    ) {
      // 听完后本地副本已清除（v4.6）、播放器里没装声音：点播放
      // 从头播，loadSegment 会直接切云端完整文件。
      if (position >= programRef.current.durationSec - 2.5) {
        await loadSegment(0, 0, true);
        return;
      }
      // 当前段还没装进播放器（之前取段失败停在这里）：点播放重新取
      // 这一段，从停下的位置（估算位置兜底）接着播，不重播上一段。
      const seg = programRef.current.segments[currentSegRef.current];
      const offset = seg
        ? Math.max(0, Math.max(position, estimatedPosition()) - seg.startSec)
        : 0;
      await loadSegment(currentSegRef.current, offset, true);
      return;
    }
    try {
      await audio.play();
      setPlaying(true);
      setStatus("");
      prefetchAhead(programRef.current.videoId, currentSegRef.current);
    } catch {
      // 当前段地址可能已随拼整档删除：保留意图，自动查整档切
      // 过去从当前位置续播（v4.2），不停在段口。
      setPlaying(false);
      recoverPlaybackRef.current?.({
        videoId: programRef.current.videoId,
        segment: currentSegRef.current,
        positionSec: positionRef.current,
      });
    }
  }, [
    activeAudio,
    clearMergedFailed,
    clearMergedRetry,
    clearSwitchTimer,
    estimatedPosition,
    fileChannelPlay,
    freezeAudible,
    loadSegment,
    playProgram,
    playerReturn,
    playing,
    position,
    prefetchAhead,
    savePlaybackSession,
    scheduleMergedPlayRetry,
    selectedChannel,
    setStatus,
    start,
    syncReadyFromServer,
    url,
  ]);

  /** 清单行里的小播放按钮（节目收藏清单和频道节目列表共用）：在当前
   *  列表界面里播，不切换到播放界面；正在播的就是这档时，按钮在
   *  播放/暂停之间切换。跟勾选框无关：没勾选也能直接点播放，勾选
   *  只是给批量操作用的。点下去先在列表里写明正在准备，解析要几秒，
   *  不能让用户觉得没生效。returnView 是从播放界面返回时回到的界面。 */
  const inlinePlay = useCallback(
    (
      target: {
        videoId: string;
        title: string;
        durationSec?: number;
        published?: number;
      },
      returnView: PlayerReturn = "programs",
    ) => {
      // 在频道节目列表里点小三角播放，自动归类到频道同名分类。
      const channelFiling: ChannelFiling | undefined =
        returnView === "channel" && selectedChannel
          ? {
              videoId: target.videoId,
              channelId: selectedChannel.channelId,
              title: target.title,
              durationSec: target.durationSec,
              published: target.published,
            }
          : undefined;
      if (programRef.current?.videoId === target.videoId) {
        if (channelFiling) void fileChannelPlay(channelFiling);
        void togglePlay();
        return;
      }
      setListNote(`正在播放「${target.title}」…`);
      void playProgram(target.videoId, {
        goPlayer: false,
        returnView,
        queueIds: [target.videoId],
        channelFiling,
      });
    },
    [fileChannelPlay, playProgram, selectedChannel, togglePlay],
  );

  /** 息屏听提示写到当前界面的信息行（播放页只显示 status、
   *  清单页两个都显示，只写一处免得重复）。 */
  const chatAudioNote = useCallback(
    (text: string) => {
      if (view === "player") {
        setStatus(text);
      } else {
        setListNote(text);
        setStatus("");
      }
    },
    [setStatus, view],
  );

  /** 发到聊天息屏听（v5.7）：点一下经聊天气泡机制给 Muse
   *  发一条请求（带节目名和视频 ID），Muse 把整档音频作为
   *  聊天附件发到用户当前正在用的聊天室（不写死聊天名字），用户点附件用 Muse 原生播放器息屏
   *  听（已真机验证息屏不断）。整档还没拼好时服务端先入队云
   *  端下载合并，拼好后 Muse 再发附件，这里不用轮询。 */
  const requestChatAudio = useCallback(
    async (target: { videoId: string; title: string }) => {
      if (chatAudioBusyId === target.videoId) return;
      // v6.6：点按钮这一下就自动把指令文字拷贝到剪贴板（必须
      // 在手势里发起，iOS 只认手势内的拷贝），不用再到小气泡
      // 里点拷贝；小气泡清单下面的按钮留作补救。
      const copyPromise = copyTextToClipboard(
        buildAutoCopyInstruction([target]),
      );
      setChatAudioBusyId(target.videoId);
      chatAudioNote(
        `正在自动拷贝指令并在后台备文件；还没有发到聊天，请回 Muse 聊天室粘贴发送。先把整档备成文件…`,
      );
      try {
        const [copied, res] = await Promise.all([
          copyPromise,
          api.requestChatAudio({
            videoId: target.videoId,
            title: target.title,
          }),
        ]);
        setCopyNotice(
          copied
            ? {
                kind: "ok",
                text: `✓ 已自动拷贝指令文字到剪贴板（「${target.title}」），还没有发到聊天。现在退出听油管，回到 Muse 聊天室，长按输入框粘贴并发送，Muse 就会把节目名和音频附件发到聊天里，点附件息屏听。文件还在后台备，Muse 会核对备齐再发。`,
              }
            : {
                kind: "bad",
                text: "✕ 自动拷贝没成功（iPhone 可能限制网页写剪贴板）。节目已在后台备文件：备好后打开小气泡，点备好清单下面的「一键拷贝」手动拷，再回 Muse 聊天室粘贴发送。想立刻息屏听，也可以用「下载到本地」存到手机「文件」点开听。",
              },
        );
        chatAudioNote(res.message);
        void queryClient.invalidateQueries({ queryKey: ["chat"] });
        refreshLibrary();
      } catch {
        const copied = await copyPromise.catch(() => false);
        setCopyNotice(
          copied
            ? {
                kind: "ok",
                text: `✓ 指令文字已自动拷贝到剪贴板（「${target.title}」），但这次请求没能送到 Muse 后台备文件。回 Muse 聊天室粘贴发送，Muse 会自己核对/备好文件再发节目名和附件；也可以过一会儿再点一次「发聊天息屏听」。`,
              }
            : {
                kind: "bad",
                text: "✕ 自动拷贝没成功，这次请求也没能送到 Muse。过一会儿再点一次「发聊天息屏听」；备好后小气泡清单下面还有「一键拷贝」按钮可以手动拷。想立刻息屏听，也可以用「下载到本地」。",
              },
        );
        chatAudioNote(
          "这次没能送到 Muse，过一会儿再点一次「发到聊天息屏听」。",
        );
      } finally {
        setChatAudioBusyId(null);
      }
    },
    [chatAudioBusyId, chatAudioNote, queryClient, refreshLibrary],
  );

  /** 统一发聊天息屏听（v6.0）：勾选（单选/多选/全选）后点
   *  批量工具栏上方的按钮，把选中清单（标题+videoId，按列表
   *  顺序）经既有 requestChatAudio 通道一次发给 Muse；Muse
   *  逐档发到当前聊天室，每档两条：先节目名、再音频附件，不拼大
   *  文件。没拼好的服务端入队云端拼接，拼好后按序补发。 */
  const requestChatAudioBatch = useCallback(
    async (targets: { videoId: string; title: string }[]) => {
      if (chatAudioBusyId === "__batch__") return;
      if (targets.length === 0) {
        chatAudioNote(
          "先勾选要发的节目（单选/多选/全选都可以），再点「统一发聊天息屏听」。",
        );
        return;
      }
      if (targets.length > 100) {
        chatAudioNote(
          `一次最多发 100 档到聊天，这次勾选了 ${targets.length} 档，请分批勾选再发。`,
        );
        return;
      }
      // v6.6：同单档，点按钮这一下自动拷贝写清所选节目名的
      // 指令文字，小气泡按钮留作补救。
      const copyPromise = copyTextToClipboard(
        buildAutoCopyInstruction(targets),
      );
      setChatAudioBusyId("__batch__");
      chatAudioNote(
        `正在自动拷贝指令并在后台备文件；还没有发到聊天，请回 Muse 聊天室粘贴发送。先把选中的 ${targets.length} 档按顺序备成文件…`,
      );
      try {
        const [copied, res] = await Promise.all([
          copyPromise,
          api.requestChatAudio({
            programs: targets.map((t) => ({
              videoId: t.videoId,
              title: t.title,
            })),
          }),
        ]);
        setCopyNotice(
          copied
            ? {
                kind: "ok",
                text: `✓ 已自动拷贝指令文字到剪贴板（选中的 ${targets.length} 档节目名都写在里面），还没有发到聊天。现在退出听油管，回到 Muse 聊天室，长按输入框粘贴并发送，Muse 就会逐档发节目名和音频附件，点附件息屏听。文件还在后台备，Muse 会核对备齐再发。`,
              }
            : {
                kind: "bad",
                text: "✕ 自动拷贝没成功（iPhone 可能限制网页写剪贴板）。节目已在后台备文件：备好后打开小气泡，点备好清单下面的「一键拷贝」手动拷，再回 Muse 聊天室粘贴发送。想立刻息屏听，也可以用「下载到本地」存到手机「文件」点开听。",
              },
        );
        chatAudioNote(res.message);
        void queryClient.invalidateQueries({ queryKey: ["chat"] });
        refreshLibrary();
      } catch {
        const copied = await copyPromise.catch(() => false);
        setCopyNotice(
          copied
            ? {
                kind: "ok",
                text: `✓ 指令文字已自动拷贝到剪贴板（选中的 ${targets.length} 档），但这次请求没能送到 Muse 后台备文件。回 Muse 聊天室粘贴发送，Muse 会自己核对/备好文件再逐档发节目名和附件；也可以过一会儿再点一次「统一发聊天息屏听」。`,
              }
            : {
                kind: "bad",
                text: "✕ 自动拷贝没成功，这次请求也没能送到 Muse。过一会儿再点一次「统一发聊天息屏听」；备好后小气泡清单下面还有「一键拷贝」按钮可以手动拷。想立刻息屏听，也可以用「下载到本地」。",
              },
        );
        chatAudioNote(
          "这次没能送到 Muse，过一会儿再点一次「统一发聊天息屏听」。",
        );
      } finally {
        setChatAudioBusyId(null);
      }
    },
    [chatAudioBusyId, chatAudioNote, queryClient, refreshLibrary],
  );

  /** 做分享链接（v6.8，用户定）：把一档节目的音频做成分享
   *  链接给亲友，亲友在电脑/手机点开就能听/下载。空间本身
   *  生成不了公开 https 链接（blobs 地址是 hatch-spaces://
   *  内部协议，空间外打不开，v5.7 实测），所以和发聊天同一
   *  套办法：点按钮这一下自动拷贝精简指令文字、后台备好
   *  .m4a 文件，用户回 Muse 聊天室粘贴发送，当前聊天的
   *  Muse 把备好的音频传到 Muse 文件存储生成分享链接发回
   *  聊天，并说明链接谁拿到谁能打开、会过期。界面必须写清
   *  点完链接还没有生成，不要误以为点完就有了。 */
  const requestShareLink = useCallback(
    async (target: { videoId: string; title: string }) => {
      if (shareBusyId === target.videoId) return;
      // 同发聊天：点按钮这一下就自动拷贝（必须在手势里发起，
      // iOS 只认手势内的拷贝），小气泡按钮留作补救。
      const copyPromise = copyTextToClipboard(
        buildShareLinkCopyInstruction(target),
      );
      setShareBusyId(target.videoId);
      chatAudioNote(
        "正在自动拷贝指令并在后台备文件；分享链接还没有生成，请回 Muse 聊天室粘贴发送。先把整档备成文件…",
      );
      try {
        const [copied, res] = await Promise.all([
          copyPromise,
          api.requestChatAudio({
            videoId: target.videoId,
            title: target.title,
            purpose: "share",
          }),
        ]);
        setCopyNotice(
          copied
            ? {
                kind: "ok",
                text: `✓ 已自动拷贝指令文字到剪贴板（「${target.title}」），分享链接还没有生成。现在退出听油管，回到 Muse 聊天室，长按输入框粘贴并发送，Muse 就会把备好的音频做成分享链接发回聊天，你再把链接转给亲友，亲友点开就能听/下载。文件还在后台备，Muse 会核对备齐再做链接。`,
              }
            : {
                kind: "bad",
                text: "✕ 自动拷贝没成功（iPhone 可能限制网页写剪贴板），分享链接还没有生成。节目已在后台备文件：备好后打开小气泡，点备好清单下面的「一键拷贝」手动拷，再回 Muse 聊天室粘贴发送，Muse 就会把分享链接发回聊天。",
              },
        );
        chatAudioNote(res.message);
        void queryClient.invalidateQueries({ queryKey: ["chat"] });
        refreshLibrary();
      } catch {
        const copied = await copyPromise.catch(() => false);
        setCopyNotice(
          copied
            ? {
                kind: "ok",
                text: `✓ 指令文字已自动拷贝到剪贴板（「${target.title}」），但这次请求没能送到 Muse 后台备文件，分享链接还没有生成。回 Muse 聊天室粘贴发送，Muse 会自己核对/备好文件再做分享链接发回聊天；也可以过一会儿再点一次「做分享链接」。`,
              }
            : {
                kind: "bad",
                text: "✕ 自动拷贝没成功，这次请求也没能送到 Muse，分享链接还没有生成。过一会儿再点一次「做分享链接」；备好后小气泡清单下面还有「一键拷贝」按钮可以手动拷。",
              },
        );
        chatAudioNote("这次没能送到 Muse，过一会儿再点一次「做分享链接」。");
      } finally {
        setShareBusyId(null);
      }
    },
    [shareBusyId, chatAudioNote, queryClient, refreshLibrary],
  );

  /** 分类层级（从最外层到这一层的名字），下载到手机的建议
   *  路径和 zip 里建文件夹都用它，跟听油管分类结构一致。 */
  const categorySegments = useCallback(
    (id: number): string[] => {
      const names: string[] = [];
      let cursor: number | undefined = id;
      const seen = new Set<number>();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const found: Category | undefined = categories.find(
          (c) => c.id === cursor,
        );
        if (!found) break;
        names.unshift(sanitizeFileName(found.name, "分类"));
        cursor = found.parentId;
      }
      return names;
    },
    [categories],
  );

  /** 一个分类连同全部子分类的 id（打包整个分类用）。 */
  const categorySubtreeIds = useCallback(
    (id: number): number[] => {
      const ids = [id];
      for (let i = 0; i < ids.length; i += 1) {
        for (const c of categories) {
          if (c.parentId === ids[i] && !ids.includes(c.id)) ids.push(c.id);
        }
      }
      return ids;
    },
    [categories],
  );

  /** 这档节目下载到手机时建议放的文件夹层级（「听油管」下面）：
   *  在节目收藏分类里的按分类层级，未分类的直接放「听油管」
   *  下面；还没收藏的（频道列表/最近播放）按频道名放一层。 */
  const suggestedFolderSegments = useCallback(
    (target: {
      videoId: string;
      author?: string;
      folderSegments?: string[];
    }): string[] => {
      // 频道文件夹里下载：建议放频道显示名文件夹下面。
      if (target.folderSegments && target.folderSegments.length > 0) {
        return target.folderSegments;
      }
      const fav = favPrograms.find((f) => f.videoId === target.videoId);
      if (fav && fav.categoryId > 0) return categorySegments(fav.categoryId);
      if (fav) return [];
      const author = sanitizeFileName(target.author ?? "", "");
      return author ? [author] : [];
    },
    [categorySegments, favPrograms],
  );

  /** 下载进度跟踪器（v6.1）：一次下载（单档/统一/打包）建一
   *  个，逐档记状态（云端预下载拼接中/已拼好等着取/正在取
   *  到手机/已取完），每次 publish 把总进度百分比、已取到手
   *  机档数与字节、当前两条线各在下哪一档写进底部进度面板。 */
  const createPhoneProgressTracker = useCallback(
    (
      label: string,
      targets: {
        videoId: string;
        title: string;
        mergedUrl?: string;
        cachedBytes?: number;
        totalSegments?: number;
        cachedSegments?: number;
      }[],
    ) => {
      const items = new Map<string, PhoneDownloadItemProgress>();
      for (const t of targets) {
        const merged = Boolean(t.mergedUrl);
        items.set(t.videoId, {
          videoId: t.videoId,
          title: t.title,
          status: merged ? "mergedReady" : "waitingCloud",
          percent: merged
            ? 100
            : t.totalSegments && t.totalSegments > 0
              ? Math.round(((t.cachedSegments ?? 0) / t.totalSegments) * 100)
              : null,
          bytes: 0,
          totalBytes: merged && t.cachedBytes ? t.cachedBytes : null,
          doneSegments: t.cachedSegments ?? 0,
          totalSegments: t.totalSegments ?? 0,
        });
      }
      const publish = (phase: PhoneDownloadPhase, message: string) => {
        const list = targets
          .map((t) => items.get(t.videoId))
          .filter((i): i is PhoneDownloadItemProgress => Boolean(i));
        const fetched = list.filter((i) => i.status === "fetched");
        const fraction =
          list.length > 0
            ? list.reduce((sum, i) => sum + phoneItemFraction(i), 0) /
              list.length
            : 0;
        const percent =
          phase === "ready" ||
          phase === "saving" ||
          phase === "saved" ||
          phase === "started"
            ? 100
            : phase === "zipping"
              ? 99
              : Math.min(99, Math.floor(fraction * 100));
        setPhoneDownloadProgress((prev) => ({
          label,
          phase,
          percent,
          fetchedCount: fetched.length,
          totalCount: list.length,
          fetchedBytes: list.reduce(
            (sum, i) =>
              sum +
              (i.status === "fetched" ||
              i.status === "fetching" ||
              i.status === "packaging"
                ? i.bytes
                : 0),
            0,
          ),
          knownTotalBytes: list.reduce(
            (sum, i) => sum + (i.totalBytes ?? 0),
            0,
          ),
          currentFetchTitle:
            list.find(
              (i) => i.status === "fetching" || i.status === "packaging",
            )?.title ?? "",
          cloudTitle:
            list.find((i) => i.status === "cloud")?.title ??
            list.find((i) => i.status === "waitingCloud")?.title ??
            "",
          message,
          items: list.map((i) => ({ ...i })),
          fileName: prev?.label === label ? prev.fileName : "",
          fileSize: prev?.label === label ? prev.fileSize : 0,
        }));
      };
      const update = (
        videoId: string,
        patch: Partial<PhoneDownloadItemProgress>,
      ) => {
        const item = items.get(videoId);
        if (item) items.set(videoId, { ...item, ...patch });
      };
      const get = (videoId: string) => items.get(videoId);
      return { publish, update, get };
    },
    [],
  );

  /** 下载到手机前把整档备齐：已拼好的直接用整档地址；没拼好
   *  的先入队云端后台下载（kind=whole），界面顺手推进队列并
   *  轮询，直到全部拼成整档。某档确定失败/被停止就如实报错，
   *  不拿残缺文件糊弄。v6.1 起带 onReady/onCloud 回调：哪档
   *  一拼好就立刻通知调用方开始取到手机（不等全部拼完），
   *  云端正在下哪一档、下到百分之多少也实时报给进度面板，
   *  这样「取已拼好的」和「云端预下载拼接没拼好的」两条线
   *  同时跑。 */
  const ensureMergedUrls = useCallback(
    async (
      targets: {
        videoId: string;
        title: string;
        mergedUrl?: string;
        cachedBytes?: number;
      }[],
      onProgress: (note: string) => void,
      opts?: {
        onReady?: (videoId: string, url: string, sizeBytes: number) => void;
        onCloud?: (info: {
          readyCount: number;
          totalCount: number;
          jobs: {
            videoId: string;
            title: string;
            status: string;
            percent: number;
            doneSegments: number;
            totalSegments: number;
          }[];
        }) => void;
      },
    ): Promise<Map<string, string>> => {
      const urls = new Map<string, string>();
      const notified = new Set<string>();
      const notifyReady = (videoId: string, url: string, sizeBytes: number) => {
        if (notified.has(videoId)) return;
        notified.add(videoId);
        opts?.onReady?.(videoId, url, sizeBytes);
      };
      for (const t of targets) {
        if (t.mergedUrl) {
          urls.set(t.videoId, t.mergedUrl);
          notifyReady(t.videoId, t.mergedUrl, t.cachedBytes ?? 0);
        }
      }
      const missing = () => targets.filter((t) => !urls.has(t.videoId));
      if (missing().length === 0) return urls;
      onProgress(
        urls.size > 0
          ? `已拼好的 ${urls.size} 档先取到手机，同时还有 ${missing().length} 档没拼好、已开始云端预下载拼接，哪档拼好就接着取哪档…`
          : `还有 ${missing().length} 档整档没拼好，正在云端预下载拼接，拼好就下载到手机…`,
      );
      for (let i = 0; i < missing().length; i += 50) {
        await api.requestBackgroundDownload({
          targets: missing()
            .slice(i, i + 50)
            .map((t) => ({ videoId: t.videoId, title: t.title })),
          kind: "whole",
        });
      }
      // 轮询云端状态：哪档刚拼好立刻 onReady 通知取到手机
      // （不等这一轮推进跑完、更不等全部拼完），云端每档下
      // 到百分之多少经 onCloud 报给进度面板。
      const pollCloud = async () => {
        const files = await api.getAudioFiles({}).catch(() => null);
        for (const item of files?.items ?? []) {
          if (
            item.hasMerged &&
            item.mergedUrl &&
            targets.some((t) => t.videoId === item.videoId)
          ) {
            urls.set(item.videoId, item.mergedUrl);
            notifyReady(item.videoId, item.mergedUrl, item.mergedSizeBytes);
          }
        }
        const jobs = await api.getDownloadJobs({}).catch(() => null);
        opts?.onCloud?.({
          readyCount: urls.size,
          totalCount: targets.length,
          jobs: (jobs?.jobs ?? [])
            .filter((j) => targets.some((t) => t.videoId === j.videoId))
            .map((j) => ({
              videoId: j.videoId,
              title: j.title,
              status: j.status,
              percent: j.percent,
              doneSegments: j.doneSegments,
              totalSegments: j.totalSegments,
            })),
        });
        return jobs;
      };
      await pollCloud();
      if (missing().length === 0) return urls;
      for (let guard = 0; guard < 900; guard += 1) {
        if (phoneDownloadCancelRef.current) throw new Error("cancelled");
        // 推进一轮可能要几分钟（逐段取音频）：不等它跑完才
        // 响应取消，每秒查一次取消标记，点了取消界面立刻停
        // （云端那一轮在后台继续拼，不白下）。
        const advPromise = api.advanceDownloadQueue({}).catch(() => null);
        const advState: {
          done: boolean;
          value: { retryAfterSec: number } | null;
        } = { done: false, value: null };
        void advPromise.then((v) => {
          advState.value = v;
          advState.done = true;
        });
        let lastPollAt = Date.now();
        while (!advState.done) {
          if (phoneDownloadCancelRef.current) throw new Error("cancelled");
          await Promise.race([advPromise, sleep(1_000)]);
          // 推进一轮可能跑几分钟：中间每约 4 秒轮询一次，
          // 云端进度实时更新，哪档先拼好就先通知取到手机，
          // 和正在取的已拼好节目并行，不互相等。
          if (!advState.done && Date.now() - lastPollAt >= 4_000) {
            lastPollAt = Date.now();
            await pollCloud();
            if (missing().length === 0) return urls;
          }
        }
        const jobs = await pollCloud();
        if (missing().length === 0) return urls;
        const failed = missing().filter((t) =>
          (jobs?.jobs ?? []).some(
            (j) =>
              j.videoId === t.videoId &&
              (j.status === "failed" || j.status === "cancelled"),
          ),
        );
        if (failed.length > 0) {
          throw new Error(
            `「${failed[0]?.title ?? ""}」云端下载没成功，这次没下载到手机；过一会儿再点一次。`,
          );
        }
        const current = (jobs?.jobs ?? []).find(
          (j) =>
            (j.status === "queued" || j.status === "running") &&
            missing().some((t) => t.videoId === j.videoId),
        );
        onProgress(
          `正在云端下载拼接整档：已拼好 ${urls.size}/${targets.length} 档${
            current
              ? `，正在下「${current.title}」${current.totalSegments > 0 ? ` ${current.percent}%` : ""}`
              : ""
          }，拼好就下载到手机，关掉空间云端也会继续下…`,
        );
        await sleep(advState.value && advState.value.retryAfterSec > 0 ? 5_000 : 1_500);
      }
      throw new Error(
        "云端拼接等太久还没好，这次先不下载到手机；整档在云端继续拼，过一会儿再点一次就快了。",
      );
    },
    [],
  );

  /** 把备好的文件交给手机保存（v5.8）：优先系统保存/分享面板
   *  （iPhone 在面板里选「存储到文件」再选位置，这是网页能
   *  用的唯一存法，不能自动写进下载目录）；面板弹不出来
   *  （准备太久手势过期）就把文件留在界面上，点「选保存
   *  位置」按钮再弹，不重新准备。没有分享面板的浏览器走
   *  普通下载。v6.1：保存这一步也写进度面板——面板打开等
   *  用户选位置时如实写「系统不给网页写入进度」，用户在面
   *  板里点完保存、面板返回后提示完成（网页看不到选的位
   *  置和实际写入，只能请用户到「文件」里确认，不假装）。 */
  const savePreparedToPhone = useCallback(
    async (file: File, suggestedPath: string, isZip: boolean) => {
      const markProgress = (
        phase: PhoneDownloadPhase,
        message: string,
      ) => {
        setPhoneDownloadProgress((prev) =>
          prev
            ? {
                ...prev,
                phase,
                percent: 100,
                message,
                fileName: file.name,
                fileSize: file.size,
              }
            : {
                label: file.name,
                phase,
                percent: 100,
                fetchedCount: 0,
                totalCount: 0,
                fetchedBytes: file.size,
                knownTotalBytes: file.size,
                currentFetchTitle: "",
                cloudTitle: "",
                message,
                items: [],
                fileName: file.name,
                fileSize: file.size,
              },
        );
      };
      const nav = navigator as unknown as {
        canShare?: (data: { files: File[] }) => boolean;
        share?: (data: { files: File[]; title?: string }) => Promise<void>;
      };
      let canShareFiles = false;
      try {
        canShareFiles = Boolean(nav.share && nav.canShare?.({ files: [file] }));
      } catch {
        canShareFiles = false;
      }
      if (canShareFiles && nav.share) {
        markProgress(
          "saving",
          `文件已备好（${fmtBytes(file.size)}），正在打开系统保存面板：请在面板里选「存储到文件」和保存位置。这一步系统不给网页进度，选完保存这里会提示完成。建议存到：${suggestedPath}。`,
        );
        try {
          await nav.share({ files: [file], title: file.name });
          setPhoneSaveReady(null);
          const doneNote = isZip
            ? `保存完成：系统保存面板已返回，「${file.name}」（${fmtBytes(file.size)}）已按你在面板里选的位置保存。网页看不到你选的位置，请到「文件」里确认。这个 zip 不能直接播放：到「文件」里点这个 zip 解压，得到「听油管」分类文件夹，点里面的 .m4a 节目就能播（是标准 .m4a，foobar2000、VLC 等播放器也能直接打开）。服务端整档仍保留，不会因下载到手机被删除。`
            : `保存完成：系统保存面板已返回，「${file.name}」（${fmtBytes(file.size)}）已按你在面板里选的位置保存。网页看不到你选的位置，请到「文件」里确认；这是标准 .m4a 音频文件，点开就能播，也可以用 foobar2000、VLC 打开。服务端整档仍保留，不会因下载到手机被删除。`;
          markProgress("saved", doneNote);
          chatAudioNote(doneNote);
          return;
        } catch (err) {
          // 用户在面板里取消，或准备太久手势过期面板没弹出来：
          // 文件留着，点界面上的按钮重新选位置，不用重新准备。
          setPhoneSaveReady({ file, suggestedPath, isZip });
          const readyNote =
            err instanceof Error && err.name === "AbortError"
              ? `刚才没保存。文件已备好（${fmtBytes(file.size)}，总进度 100%），点下面「选保存位置保存到手机」重新选，建议存到：${suggestedPath}。`
              : `文件已备好（${fmtBytes(file.size)}，总进度 100%），点下面「选保存位置保存到手机」弹出系统保存面板，建议存到：${suggestedPath}。`;
          markProgress("ready", readyNote);
          chatAudioNote(readyNote);
          return;
        }
      }
      const objectUrl = URL.createObjectURL(file);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = file.name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      setPhoneSaveReady(null);
      const startedNote = isZip
        ? `已开始下载「${file.name}」（${fmtBytes(file.size)}）：这个浏览器不给网页后续下载进度，请到手机「文件」的下载里看它下完没有；建议移到：${suggestedPath}。这个 zip 不能直接播放，下完后在「文件」里点它解压，点里面的 .m4a 节目播（标准 .m4a，foobar2000、VLC 都能播）。服务端整档仍保留。`
        : `已开始下载「${file.name}」（${fmtBytes(file.size)}）：这个浏览器不给网页后续下载进度，请到手机「文件」的下载里看它下完没有；建议移到：${suggestedPath}。这是标准 .m4a 音频文件，下完点开就能播，foobar2000、VLC 也能打开。服务端整档仍保留。`;
      markProgress("started", startedNote);
      chatAudioNote(startedNote);
    },
    [chatAudioNote],
  );

  /** 把一档已拼好的节目取到手机、备成真 .m4a（v6.9 修 Load
   *  failed，v7.0 修假 m4a）：云端整档是裸 ADTS AAC，以前直
   *  接改名 .m4a 存到手机，foobar2000 扫描报 Unsupported
   *  format or corrupted file（2026-12-24 实测）。现在交给手
   *  机前必须无损封装成标准 M4A 容器：服务端拼整档时已封装
   *  缓存的（prepareM4aDownload cached=true）直接取那份真
   *  .m4a；以前已拼好的旧整档服务端读不回字节、没封装缓存，
   *  就取整档到手机后用同一份封装代码（server/src/m4a.ts）
   *  在手机上封装。正在播的节目内存里已备好整档就用那份封
   *  装，不再向云端取。取文件走 fetchBlobWithProgress（v7.1：
   *  大文件优先 2 MB 分块逐块取、进度实时走，单块失败只重试
   *  这一块，每种取法都有超时、超时自动换下一种，不再卡在
   *  70% 已取 0 B）；取失败向服务端重新确认整档再取一轮。
   *  封装完校验文件头是 ftyp，
   *  封装不了如实报错，绝不把名实不符的文件存到手机。 */
  const fetchM4aBlobForPhone = useCallback(
    async (
      target: { videoId: string; title: string; durationSec?: number },
      url: string,
      expectedBytes: number,
      signal: AbortSignal,
      onProgress: (bytes: number, totalBytes: number | null) => void,
      onAttempt: (note: string) => void,
      onPackaging: () => void,
    ): Promise<Blob> => {
      // v7.1：向云端确认整档/封装缓存这一步也写进进度面板，
      // 不让面板停在「已取 0 B」看起来像卡死。
      onAttempt("正在向云端确认整档，确认好就开始取到手机…");
      const prep = await api
        .prepareM4aDownload({ videoId: target.videoId })
        .catch(() => null);
      if (prep && !prep.ok) throw new Error(prep.message);
      const params: AacStreamParams = prep
        ? {
            aot: prep.aot,
            sfi: prep.sfi,
            channels: prep.channels,
            durationSec: prep.durationSec || target.durationSec || 0,
            bitrate: prep.bitrate,
          }
        : {
            aot: 0,
            sfi: -1,
            channels: 0,
            durationSec: target.durationSec ?? 0,
            bitrate: 0,
          };
      const blobStartsWithFtyp = async (blob: Blob): Promise<boolean> => {
        const head = new Uint8Array(
          await blob.slice(0, 12).arrayBuffer().catch(() => new ArrayBuffer(0)),
        );
        return looksLikeMp4(head);
      };
      const packageAdtsBlob = async (adtsBlob: Blob): Promise<Blob> => {
        onPackaging();
        // 让进度面板先画出「正在封装」再做封装（大文件封装要
        // 一小会儿，别让界面看起来卡死）。
        await sleep(30);
        if (signal.aborted) throw abortError();
        const bytes = new Uint8Array(await adtsBlob.arrayBuffer());
        if (looksLikeMp4(bytes)) {
          return new Blob([adtsBlob], { type: "audio/mp4" });
        }
        const parsed = parseAdts(bytes);
        const { header, totalSize } = buildM4aHeader(parsed, params);
        const parts: BlobPart[] = [header as BlobPart];
        for (const frame of parsed.frames) {
          parts.push(
            new Uint8Array(
              bytes.buffer,
              bytes.byteOffset + frame.offset,
              frame.length,
            ) as BlobPart,
          );
        }
        const m4a = new Blob(parts, { type: "audio/mp4" });
        if (m4a.size !== totalSize || !(await blobStartsWithFtyp(m4a))) {
          throw new Error("封装出来的文件校验没通过");
        }
        return m4a;
      };
      const packageOrThrow = async (adtsBlob: Blob): Promise<Blob> => {
        try {
          return await packageAdtsBlob(adtsBlob);
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") throw err;
          throw new Error(
            `「${target.title}」封装成标准 .m4a 没成功（${err instanceof Error ? err.message : "未知原因"}）。没有把名实不符的文件存到手机；过一会儿再点一次「下载到本地」，或先用「发聊天息屏听」。`,
          );
        }
      };
      // 正在播的节目内存里已备好整档：直接封装那份，不向云端取。
      if (
        mergedLocalVideoIdRef.current === target.videoId &&
        mergedLocalUrlRef.current?.startsWith("blob:")
      ) {
        try {
          const local = await fetch(mergedLocalUrlRef.current, { signal });
          const blob = await local.blob();
          const mergedSize = prep?.mergedSizeBytes || expectedBytes;
          if (
            blob.size > 0 &&
            (mergedSize <= 0 || blob.size >= mergedSize * 0.95)
          ) {
            onProgress(blob.size, blob.size);
            return await packageOrThrow(blob);
          }
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") throw err;
          if (
            err instanceof Error &&
            err.message.includes("封装成标准 .m4a 没成功")
          ) {
            throw err;
          }
          // 内存里那份用不了就照常向云端取。
        }
      }
      // 服务端已有封装好的真 .m4a 缓存：直接取那份。
      if (prep?.cached && prep.url) {
        try {
          const blob = await fetchBlobWithProgress(
            prep.url,
            signal,
            onProgress,
            {
              expectedBytes: prep.sizeBytes > 0 ? prep.sizeBytes : expectedBytes,
              onAttempt,
            },
          );
          if (await blobStartsWithFtyp(blob)) {
            return new Blob([blob], { type: "audio/mp4" });
          }
          onAttempt("云端封装好的文件校验没通过，改取整档在手机上封装…");
        } catch (err) {
          if (
            signal.aborted ||
            (err instanceof Error && err.name === "AbortError")
          ) {
            throw err;
          }
          onAttempt("封装好的文件没取到，改取整档在手机上封装…");
        }
      }
      // 取裸 ADTS 整档到手机，再封装成真 .m4a。
      const mergedUrl = prep?.mergedUrl || url;
      const mergedExpected =
        prep && prep.mergedSizeBytes > 0 ? prep.mergedSizeBytes : expectedBytes;
      let adtsBlob: Blob;
      try {
        adtsBlob = await fetchBlobWithProgress(
          mergedUrl,
          signal,
          onProgress,
          { expectedBytes: mergedExpected, onAttempt },
        );
      } catch (err) {
        if (
          signal.aborted ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          throw err;
        }
        onAttempt("取文件没成功，正在向云端重新确认整档，再取一次…");
        const files = await api.getAudioFiles({}).catch(() => null);
        const item = files?.items.find((i) => i.videoId === target.videoId);
        if (!item?.hasMerged || !item.mergedUrl) {
          throw new Error(
            `「${target.title}」云端整档这次没确认到，可能还在拼接或刚被清理；点一次「预下载」等它 100% 后再点「下载到本地」。`,
          );
        }
        adtsBlob = await fetchBlobWithProgress(
          item.mergedUrl,
          signal,
          onProgress,
          {
            expectedBytes:
              item.mergedSizeBytes > 0 ? item.mergedSizeBytes : mergedExpected,
            onAttempt,
          },
        );
      }
      return packageOrThrow(adtsBlob);
    },
    [],
  );

  /** 一键下载一档到手机（v5.8，v6.1 加进度面板，v7.0 真
   *  m4a）：没拼好先云端预下载拼接（面板显示云端百分比），
   *  拼好取到手机（面板显示已取字节和百分比）并封装成标准
   *  .m4a（面板显示封装阶段，foobar2000/VLC 都能直接播），
   *  再弹系统保存面板存 .m4a（单档直接是音频文件、不用解
   *  压），文件名用节目名，建议路径按分类层级写明。 */
  const downloadOneToPhone = useCallback(
    async (target: {
      videoId: string;
      title: string;
      mergedUrl?: string;
      author?: string;
      cachedBytes?: number;
      totalSegments?: number;
      cachedSegments?: number;
      folderSegments?: string[];
      durationSec?: number;
    }) => {
      if (phoneDownloadBusy) return;
      const segments = suggestedFolderSegments(target);
      const suggestedPath = `文件 > 下载（或你选的位置）> 听油管${
        segments.length > 0 ? ` > ${segments.join(" > ")}` : ""
      }`;
      phoneDownloadCancelRef.current = false;
      const abort = new AbortController();
      phoneDownloadAbortRef.current = abort;
      setPhoneSaveReady(null);
      setPhoneDownloadBusy(target.title);
      const tracker = createPhoneProgressTracker(target.title, [target]);
      tracker.publish(
        "preparing",
        target.mergedUrl
          ? `整档已拼好，正在把「${target.title}」取到手机…`
          : `「${target.title}」还没拼好，正在云端预下载拼接，拼好就取到手机…`,
      );
      chatAudioNote(
        `正在准备「${target.title}」下载到手机（单档直接存 .m4a 音频文件），建议存到：${suggestedPath}。进度看界面底部面板。`,
      );
      try {
        const urls = await ensureMergedUrls(
          [target],
          (note) => tracker.publish("preparing", note),
          {
            onReady: (_id, _url, sizeBytes) => {
              tracker.update(target.videoId, {
                status: "mergedReady",
                percent: 100,
                totalBytes: sizeBytes > 0 ? sizeBytes : null,
              });
              tracker.publish(
                "preparing",
                `整档已拼好，正在把「${target.title}」取到手机…`,
              );
            },
            onCloud: (info) => {
              for (const job of info.jobs) {
                const item = tracker.get(job.videoId);
                if (
                  item &&
                  (item.status === "waitingCloud" || item.status === "cloud")
                ) {
                  tracker.update(job.videoId, {
                    status: job.status === "running" ? "cloud" : "waitingCloud",
                    percent: job.totalSegments > 0 ? job.percent : null,
                    doneSegments: job.doneSegments,
                    totalSegments: job.totalSegments,
                  });
                }
              }
              tracker.publish(
                "preparing",
                `正在云端预下载拼接「${target.title}」，拼好就取到手机…`,
              );
            },
          },
        );
        const url = urls.get(target.videoId);
        if (!url) throw new Error("整档地址没取到，过一会儿再点一次。");
        if (phoneDownloadCancelRef.current) throw new Error("cancelled");
        tracker.update(target.videoId, { status: "fetching", bytes: 0 });
        tracker.publish(
          "preparing",
          `正在把「${target.title}」取到手机…`,
        );
        let lastPublishAt = 0;
        const blob = await fetchM4aBlobForPhone(
          target,
          url,
          tracker.get(target.videoId)?.totalBytes ?? target.cachedBytes ?? 0,
          abort.signal,
          (bytes, totalBytes) => {
            const knownTotal =
              totalBytes ?? tracker.get(target.videoId)?.totalBytes ?? null;
            const pct =
              knownTotal && knownTotal > 0
                ? Math.min(100, Math.round((bytes / knownTotal) * 100))
                : null;
            tracker.update(target.videoId, {
              status: "fetching",
              bytes,
              totalBytes: knownTotal,
              percent: pct,
            });
            const now = Date.now();
            if (now - lastPublishAt >= 300) {
              lastPublishAt = now;
              tracker.publish(
                "preparing",
                `正在把「${target.title}」取到手机：已取 ${fmtBytes(bytes)}${knownTotal ? ` / ${fmtBytes(knownTotal)}（${pct}%）` : ""}…`,
              );
            }
          },
          (note) => tracker.publish("preparing", note),
          () => {
            tracker.update(target.videoId, { status: "packaging" });
            tracker.publish(
              "preparing",
              `「${target.title}」已取到手机，正在封装成标准 .m4a（foobar2000、VLC 都能直接播）…`,
            );
          },
        );
        if (blob.size === 0) throw new Error("整档文件是空的，过一会儿再点一次。");
        tracker.update(target.videoId, {
          status: "fetched",
          bytes: blob.size,
          totalBytes: blob.size,
          percent: 100,
        });
        tracker.publish(
          "preparing",
          `「${target.title}」已备成标准 .m4a（${fmtBytes(blob.size)}），正在打开系统保存面板…`,
        );
        const file = new File(
          [blob],
          `${sanitizeFileName(target.title, target.videoId)}.m4a`,
          { type: "audio/mp4" },
        );
        await savePreparedToPhone(file, suggestedPath, false);
      } catch (err) {
        const cancelled =
          phoneDownloadCancelRef.current ||
          (err instanceof Error &&
            (err.message === "cancelled" || err.name === "AbortError"));
        const note = cancelled
          ? "已取消下载到手机，云端已拼好的整档保留着，再点一次就快了。"
          : err instanceof Error
            ? err.message
            : "这次没能下载到手机，过一会儿再点一次。";
        tracker.publish(cancelled ? "cancelled" : "failed", note);
        chatAudioNote(note);
      } finally {
        setPhoneDownloadBusy(null);
        refreshLibrary();
      }
    },
    [
      chatAudioNote,
      createPhoneProgressTracker,
      ensureMergedUrls,
      fetchM4aBlobForPhone,
      phoneDownloadBusy,
      refreshLibrary,
      savePreparedToPhone,
      suggestedFolderSegments,
    ],
  );

  /** 统一/打包下载到手机（v5.8，v6.1 并行+进度面板，用户
   *  定）：选中节目/整个分类/全部收藏打成一个 zip，zip 内按
   *  听油管分类层级建文件夹。两条线同时发起、并行跑：已拼
   *  好整档的节目先开始取到手机（打包准备），同时没拼好的
   *  节目入队云端预下载拼接，哪档拼好就接着取哪档，不等全
   *  部拼完才开始。最终仍是一个 zip 保存（多选是 zip、不能
   *  直接播放，要在「文件」里点 zip 解压后播里面的 .m4a；
   *  单档走 downloadOneToPhone 直接存 .m4a）。底部进度面板
   *  明明白白显示两条线各在下哪一档、该档百分比、已取到手
   *  机多少档/多少字节、总进度百分比。 */
  const packProgramsToPhone = useCallback(
    async (
      targets: ListProgram[],
      opts: { label: string; zipName: string; includeCategoryIds: number[] },
    ) => {
      if (phoneDownloadBusy || targets.length === 0) return;
      const suggestedPath =
        "文件 > 下载（或你选的位置），解压后得到「听油管」文件夹，里面按分类层级放节目";
      phoneDownloadCancelRef.current = false;
      const abort = new AbortController();
      phoneDownloadAbortRef.current = abort;
      setPhoneSaveReady(null);
      setPhoneDownloadBusy(opts.label);
      const tracker = createPhoneProgressTracker(opts.label, targets);
      const readyAtStart = targets.filter((t) => t.mergedUrl).length;
      const parallelNote = (): string => {
        const states = targets.map((t) => tracker.get(t.videoId));
        const fetched = states.filter((i) => i?.status === "fetched").length;
        const fetching = states.find((i) => i?.status === "fetching");
        const packaging = states.find((i) => i?.status === "packaging");
        const cloud = states.find((i) => i?.status === "cloud");
        const waiting = states.filter(
          (i) => i?.status === "waitingCloud",
        ).length;
        const parts: string[] = [];
        if (fetching) {
          parts.push(
            `正在取「${fetching.title}」到手机${fetching.percent !== null ? ` ${fetching.percent}%` : ""}（已取 ${fmtBytes(fetching.bytes)}${fetching.totalBytes ? ` / ${fmtBytes(fetching.totalBytes)}` : ""}）`,
          );
        }
        if (packaging) {
          parts.push(`正在把「${packaging.title}」封装成标准 .m4a`);
        }
        if (cloud) {
          parts.push(
            `同时云端预下载拼接「${cloud.title}」${cloud.percent !== null ? ` ${cloud.percent}%` : ""}${cloud.totalSegments > 0 ? `（${cloud.doneSegments}/${cloud.totalSegments} 段）` : ""}`,
          );
        } else if (waiting > 0) {
          parts.push(`还有 ${waiting} 档在云端排队预下载拼接`);
        }
        parts.push(`已取到手机 ${fetched}/${targets.length} 档`);
        return `${parts.join("；")}。`;
      };
      tracker.publish(
        "preparing",
        readyAtStart > 0 && readyAtStart < targets.length
          ? `两条线同时开始：已拼好的 ${readyAtStart} 档先取到手机，另外 ${targets.length - readyAtStart} 档同时云端预下载拼接，哪档拼好就接着取哪档，最后打成一个 zip 保存。`
          : readyAtStart === targets.length
            ? `全部 ${targets.length} 档整档已拼好，正在逐档取到手机，最后打成一个 zip 保存。`
            : `共 ${targets.length} 档都还没拼好，正在云端预下载拼接，哪档拼好就先取哪档到手机，最后打成一个 zip 保存。`,
      );
      chatAudioNote(
        `正在打包${opts.label}（共 ${targets.length} 档）下载到手机：已拼好的先取到手机、没拼好的同时云端预下载拼接，最后打成一个 zip（zip 不能直接播放，存好后在「文件」里点它解压再播里面的 .m4a）。进度看界面底部面板。建议存到：${suggestedPath}。`,
      );
      try {
        // 取文件线：已拼好的立刻开始取，云端新拼好的经
        // onReady 接着排进同一条线；和云端预下载线并行。
        const fetchedBlobs = new Map<string, Blob>();
        const queuedIds = new Set<string>();
        const fetchQueue: { target: ListProgram; url: string }[] = [];
        let fetchActive = false;
        let fetchError: Error | null = null;
        const pumpFetch = async (): Promise<void> => {
          if (fetchActive) return;
          fetchActive = true;
          try {
            while (fetchQueue.length > 0) {
              if (phoneDownloadCancelRef.current || fetchError) break;
              const job = fetchQueue.shift();
              if (!job) break;
              const { target, url } = job;
              tracker.update(target.videoId, {
                status: "fetching",
                bytes: 0,
                percent: null,
              });
              tracker.publish("preparing", parallelNote());
              let lastPublishAt = 0;
              try {
                const blob = await fetchM4aBlobForPhone(
                  target,
                  url,
                  tracker.get(target.videoId)?.totalBytes ??
                    target.cachedBytes ??
                    0,
                  abort.signal,
                  (bytes, totalBytes) => {
                    const knownTotal =
                      totalBytes ??
                      tracker.get(target.videoId)?.totalBytes ??
                      null;
                    const pct =
                      knownTotal && knownTotal > 0
                        ? Math.min(100, Math.round((bytes / knownTotal) * 100))
                        : null;
                    tracker.update(target.videoId, {
                      status: "fetching",
                      bytes,
                      totalBytes: knownTotal,
                      percent: pct,
                    });
                    const now = Date.now();
                    if (now - lastPublishAt >= 300) {
                      lastPublishAt = now;
                      tracker.publish("preparing", parallelNote());
                    }
                  },
                  (note) =>
                    tracker.publish(
                      "preparing",
                      `「${target.title}」${note}`,
                    ),
                  () => {
                    tracker.update(target.videoId, { status: "packaging" });
                    tracker.publish("preparing", parallelNote());
                  },
                );
                if (blob.size === 0) {
                  throw new Error(
                    `「${target.title}」整档文件是空的，过一会儿再打包。`,
                  );
                }
                fetchedBlobs.set(target.videoId, blob);
                tracker.update(target.videoId, {
                  status: "fetched",
                  bytes: blob.size,
                  totalBytes: blob.size,
                  percent: 100,
                });
                tracker.publish("preparing", parallelNote());
              } catch (err) {
                if (
                  phoneDownloadCancelRef.current ||
                  (err instanceof Error && err.name === "AbortError")
                ) {
                  break;
                }
                fetchError =
                  err instanceof Error
                    ? new Error(
                        `「${target.title}」${err.message.replace(/^整档文件/, "整档文件")}`,
                      )
                    : new Error(`「${target.title}」整档文件这次没取到。`);
                tracker.update(target.videoId, { status: "failed" });
                // 取文件线失败就停云端线（云端队列本身还会由
                // 后台/定时任务继续拼，不白下），如实报错。
                phoneDownloadCancelRef.current = true;
                break;
              }
            }
          } finally {
            fetchActive = false;
          }
        };
        const enqueueFetch = (
          target: ListProgram,
          url: string,
          sizeBytes: number,
        ) => {
          if (fetchedBlobs.has(target.videoId) || queuedIds.has(target.videoId)) {
            return;
          }
          queuedIds.add(target.videoId);
          const item = tracker.get(target.videoId);
          if (item && item.status !== "fetching" && item.status !== "fetched") {
            tracker.update(target.videoId, {
              status: "mergedReady",
              percent: 100,
              totalBytes:
                sizeBytes > 0 ? sizeBytes : (item.totalBytes ?? null),
            });
          }
          fetchQueue.push({ target, url });
          void pumpFetch();
        };
        // 先启动取已拼好的这一条线……
        for (const target of targets) {
          if (target.mergedUrl) {
            enqueueFetch(target, target.mergedUrl, target.cachedBytes);
          }
        }
        // ……同时启动云端预下载拼接线（没拼好的入队推进，
        // 拼好一档 onReady 就把那档排进取文件线）。
        let cloudError: Error | null = null;
        const cloudPromise = ensureMergedUrls(
          targets,
          () => tracker.publish("preparing", parallelNote()),
          {
            onReady: (videoId, url, sizeBytes) => {
              const target = targets.find((t) => t.videoId === videoId);
              if (target) enqueueFetch(target, url, sizeBytes);
            },
            onCloud: (info) => {
              for (const job of info.jobs) {
                const item = tracker.get(job.videoId);
                if (
                  item &&
                  (item.status === "waitingCloud" || item.status === "cloud")
                ) {
                  tracker.update(job.videoId, {
                    status:
                      job.status === "running" ? "cloud" : "waitingCloud",
                    percent: job.totalSegments > 0 ? job.percent : null,
                    doneSegments: job.doneSegments,
                    totalSegments: job.totalSegments,
                  });
                }
              }
              tracker.publish("preparing", parallelNote());
            },
          },
        ).catch((err: unknown) => {
          cloudError =
            err instanceof Error ? err : new Error("云端预下载拼接没成功。");
          return null;
        });
        await cloudPromise;
        if (fetchError) throw fetchError;
        if (phoneDownloadCancelRef.current) throw new Error("cancelled");
        if (cloudError) {
          abort.abort();
          throw cloudError;
        }
        while (fetchedBlobs.size < targets.length) {
          if (fetchError) throw fetchError;
          if (phoneDownloadCancelRef.current) throw new Error("cancelled");
          tracker.publish("preparing", parallelNote());
          await sleep(400);
        }
        if (phoneDownloadCancelRef.current) throw new Error("cancelled");
        const folderPaths = new Set<string>(["听油管/"]);
        for (const id of opts.includeCategoryIds) {
          const segs = categorySegments(id);
          for (let i = 1; i <= segs.length; i += 1) {
            folderPaths.add(`听油管/${segs.slice(0, i).join("/")}/`);
          }
        }
        const usedPaths = new Set<string>();
        const fileEntries: { path: string; blob: Blob }[] = [];
        for (const target of targets) {
          const blob = fetchedBlobs.get(target.videoId);
          if (!blob) throw new Error(`「${target.title}」整档文件没取到。`);
          // 频道文件夹里勾选打包：zip 里放在频道显示名文件夹下面；
          // 节目收藏里按分类层级。
          const segs =
            target.folderSegments ??
            (target.categoryId > 0 ? categorySegments(target.categoryId) : []);
          for (let j = 1; j <= segs.length; j += 1) {
            folderPaths.add(`听油管/${segs.slice(0, j).join("/")}/`);
          }
          const base = sanitizeFileName(target.title, target.videoId);
          let path = `听油管/${segs.length > 0 ? `${segs.join("/")}/` : ""}${base}.m4a`;
          if (usedPaths.has(path)) {
            path = `听油管/${segs.length > 0 ? `${segs.join("/")}/` : ""}${base} (${target.videoId.slice(0, 6)}).m4a`;
          }
          let counter = 2;
          while (usedPaths.has(path)) {
            path = `听油管/${segs.length > 0 ? `${segs.join("/")}/` : ""}${base} (${counter}).m4a`;
            counter += 1;
          }
          usedPaths.add(path);
          fileEntries.push({ path, blob });
        }
        const totalFetchedBytes = fileEntries.reduce(
          (sum, e) => sum + e.blob.size,
          0,
        );
        tracker.publish(
          "zipping",
          `${targets.length} 档已全部取到手机（共 ${fmtBytes(totalFetchedBytes)}），正在按分类文件夹打成 zip…`,
        );
        chatAudioNote(
          `${targets.length} 档已全部取到手机，正在打成 zip，马上弹系统保存面板选位置。`,
        );
        const zipBlob = await buildZipBlob(
          [
            ...[...folderPaths]
              .sort()
              .map((path) => ({ path, blob: null as Blob | null })),
            ...fileEntries,
          ],
          (doneEntries, totalEntries, path) => {
            tracker.publish(
              "zipping",
              `正在打 zip：第 ${doneEntries}/${totalEntries} 个文件「${path.replace(/\/$/, "")}」…`,
            );
          },
        );
        if (phoneDownloadCancelRef.current) throw new Error("cancelled");
        const file = new File([zipBlob], opts.zipName, {
          type: "application/zip",
        });
        await savePreparedToPhone(file, suggestedPath, true);
      } catch (err) {
        const cancelled =
          err instanceof Error &&
          (err.message === "cancelled" || err.name === "AbortError");
        const note = cancelled
          ? "已取消打包下载到手机，云端已拼好的整档保留着，再点一次就快了。"
          : err instanceof Error
            ? err.message
            : "这次没能打包下载到手机，过一会儿再点一次。";
        tracker.publish(cancelled ? "cancelled" : "failed", note);
        chatAudioNote(note);
      } finally {
        setPhoneDownloadBusy(null);
        refreshLibrary();
      }
    },
    [
      categorySegments,
      chatAudioNote,
      createPhoneProgressTracker,
      ensureMergedUrls,
      fetchM4aBlobForPhone,
      phoneDownloadBusy,
      refreshLibrary,
      savePreparedToPhone,
    ],
  );

  /** 工具栏播放按钮：选中的节目按清单顺序一档接一档连续播放。 */
  const playSelected = useCallback(
    (
      list: ListProgram[],
      selected: Set<string> = selectedPrograms,
      returnView: PlayerReturn = "programs",
    ) => {
      const chosen = list.filter((p) => selected.has(p.videoId));
      const ids = chosen.map((p) => p.videoId);
      const first = ids[0];
      const firstProgram = chosen[0];
      if (!first || !firstProgram) return;
      setListNote(`开始连续播放选中的 ${ids.length} 档节目，按清单顺序一档接一档。`);
      void playProgram(first, {
        goPlayer: false,
        returnView,
        queueIds: ids,
        queueIndex: 0,
        channelFiling:
          returnView === "channel" && selectedChannel
            ? {
                videoId: first,
                channelId: selectedChannel.channelId,
                title: firstProgram.title,
                durationSec: firstProgram.durationSec,
                published: firstProgram.published,
              }
            : undefined,
      });
    },
    [playProgram, selectedChannel, selectedPrograms],
  );

  /** 预下载（终点是云端缓存，v5.0 做法）：云端下载全部片段
   *  拼成整档保留，100% 就是整档已拼好；以后点播放先播云端整
   *  档出声，后台把整档备到手机内存。关掉空间云端继续下载拼
   *  接，重开看百分比。已拼好的点预下载只重新确认源节目。 */
  const downloadPrograms = useCallback(
    async (
      targets: {
        videoId: string;
        title: string;
        totalSegments: number;
        cachedSegments: number;
        author?: string;
        authorId?: string;
        durationSec?: number;
        folderPath?: string;
      }[],
    ) => {
      if (downloading || targets.length === 0) return;
      downloadCancelRef.current = false;
      downloadTargetsRef.current = targets.map((t) => t.videoId);
      const first = targets[0];
      if (!first) return;
      const showPanel = (note: string) =>
        setDownloading({
          videoId: first.videoId,
          title: first.title,
          done: first.cachedSegments,
          total: first.totalSegments,
          programIndex: 0,
          programTotal: targets.length,
          phase: first.totalSegments > 0 ? "downloading" : "resolving",
          note,
        });
      showPanel("正在加入云端后台下载队列…");
      try {
        const res = await callWithRetry(
          () =>
            api.requestBackgroundDownload({
              targets: targets.map((t) => ({
                videoId: t.videoId,
                title: t.title,
              })),
              kind: "predownload",
            }),
          {
            delays: [1_200, 3_000],
            isCancelled: () => downloadCancelRef.current,
            onSlow: () =>
              showPanel(
                "加入后台队列这次花的时间有点长，还在加入；再等一会儿没回来会自动重试…",
              ),
            onRetry: (attempt, reason) =>
              showPanel(
                reason === "timeout"
                  ? `加入后台队列等太久没回来，正在自动重试（第 ${attempt} 次）…`
                  : `加入后台队列时网络不稳，正在自动重试（第 ${attempt} 次）…`,
              ),
          },
        );
        setListNote(
          `${res.message}预下载到云端缓存：云端下载全部片段拼成整档保留，100% 就是整档已拼好；以后点播放先播云端整档出声，后台把整档备到手机内存。关掉空间云端继续下载拼接。`,
        );
        refreshLibrary();
        // 空间开着时顺手推进队列（关掉后后台 agent/定时任务接着推）。
        for (let guard = 0; guard < 300; guard += 1) {
          if (downloadCancelRef.current) break;
          const jobsRes = await api.getDownloadJobs({}).catch(() => null);
          const mine = (jobsRes?.jobs ?? []).filter((j) =>
            downloadTargetsRef.current.includes(j.videoId),
          );
          const activeMine = mine
            .filter((j) => j.status === "queued" || j.status === "running")
            .sort((a, b) => a.id - b.id);
          const current = activeMine[0];
          if (!current) break;
          const targetIndex = targets.findIndex(
            (t) => t.videoId === current.videoId,
          );
          const showCurrent = (note: string) =>
            setDownloading({
              videoId: current.videoId,
              title: current.title || targets[targetIndex]?.title || "",
              done: current.doneSegments,
              total: current.totalSegments,
              programIndex: targetIndex >= 0 ? targetIndex : 0,
              programTotal: targets.length,
              phase: current.totalSegments > 0 ? "downloading" : "resolving",
              note,
            });
          showCurrent(
            current.message ||
              "云端正在后台下载，关掉这个空间也会继续…",
          );
          const adv = await callWithRetry(
            () => api.advanceDownloadQueue({}),
            {
              delays: [1_500, 4_000],
              timeoutMs: 180_000,
              slowNoticeMs: 25_000,
              isCancelled: () => downloadCancelRef.current,
              onSlow: () =>
                showCurrent(
                  "这一段在云端取的时间有点长，还在取；关掉空间也会继续，进度会接着更新…",
                ),
              onRetry: (attempt, reason) =>
                showCurrent(
                  reason === "timeout"
                    ? `推进下载等太久没回来，正在自动重试（第 ${attempt} 次），云端后台也在继续…`
                    : `推进下载时网络不稳，正在自动重试（第 ${attempt} 次），云端后台也在继续…`,
                ),
            },
          ).catch(() => null);
          refreshLibrary();
          if (!adv || !adv.active) break;
          // 任务在退避等待下一轮持续重试：本地循环停下不空转，云端
          // 定时推进到点接着下，进度面板会一直显示。
          if (adv.retryAfterSec > 0) break;
        }
        const finalJobs = await api.getDownloadJobs({}).catch(() => null);
        const mine = (finalJobs?.jobs ?? []).filter((j) =>
          downloadTargetsRef.current.includes(j.videoId),
        );
        const finished = mine.filter((j) => j.status === "done").length;
        const failed = mine.filter((j) => j.status === "failed");
        const stillActive = mine.some(
          (j) => j.status === "queued" || j.status === "running",
        );
        const parts: string[] = [];
        if (downloadCancelRef.current) parts.push("已停止预下载");
        if (finished > 0) parts.push(`${finished} 档已预下载到云端缓存，整档已拼好`);
        if (stillActive && !downloadCancelRef.current)
          parts.push("还有节目在云端下载拼接，关掉空间也会继续，重开空间能看到百分比");
        for (const job of failed) {
          parts.push(`「${job.title}」${job.message}`);
        }
        if (parts.length > 0) {
          setListNote(
            `${parts.join("；")}。以后点播放先播云端整档出声，后台把整档备到手机内存、备好切内存文件接着播。`,
          );
        }
      } catch {
        if (!downloadCancelRef.current) {
          setListNote(
            "加入云端后台下载队列时网络出错，自动重试后还是不行。如果刚才已经入队，云端会继续下载，重开空间能看到百分比；没入队的话过一会儿再点预下载。",
          );
        }
      }
      setDownloading(null);
      refreshLibrary();
    },
    [downloading, refreshLibrary],
  );

  const goBackFromPlayer = useCallback(() => {
    setShowHelp(false);
    setFavNote("");
    // 返回清单/首页不暂停，声音继续播，清单行里的小按钮可以暂停。
    setView(playerReturn);
  }, [playerReturn]);

  /** 点进频道文件夹（v6.2）：直接进节目收藏分类那套节目列表
   *  界面，不再是单独界面。origin 记从哪里进来的，返回时回到
   *  那里（频道收藏，或频道文件夹所在的那个分类）。 */
  const openChannel = useCallback(
    (channel: FavChannel, origin: "channels" | "programs" = "channels") => {
      setFavNote("");
      setListNote("");
      setChannelSort("newest");
      setSelectedChannelPrograms(new Set());
      setShowAddChooser(false);
      setShowRenameChannel(false);
      setShowMoveChannel(false);
      setConfirmDeleteChannel(false);
      setConfirmClear(false);
      setSelectedChannel({
        channelId: channel.channelId,
        name: channel.name,
        trueName: channel.trueName,
        parentCategoryId: channel.parentCategoryId,
        origin,
      });
      setView("channel");
    },
    [],
  );

  const captureCurrentFrame = useCallback(async () => {
    const prog = programRef.current;
    // v5.3：截屏画面只在亮屏点按钮时取，息屏绝不取 storyboard。
    if (!prog || capturing || document.visibilityState !== "visible") return;
    setCapturing(true);
    setCaptureNote("");
    try {
      const res = await api.captureFrame({
        videoId: prog.videoId,
        positionSec: position,
      });
      if (!res.ok) {
        setCaptureNote(res.message);
        return;
      }
      const dataUrl = await cropSheetFrame(
        res.sheetUrl,
        res.cropX,
        res.cropY,
        res.frameWidth,
        res.frameHeight,
      ).catch(() => null);
      if (!dataUrl) {
        setCaptureNote("帧取回来了，但这台设备没能把它裁出来，保留原封面。");
        return;
      }
      setCaptured({
        url: dataUrl,
        frameTimeSec: res.frameTimeSec,
        frameWidth: res.frameWidth,
        frameHeight: res.frameHeight,
        intervalSec: res.intervalSec,
      });
    } catch {
      setCaptureNote("截取时网络出错，保留原封面，稍后再试。");
    } finally {
      setCapturing(false);
    }
  }, [capturing, position]);

  // 锁屏/耳机控制
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.setActionHandler("play", () => void togglePlay());
    navigator.mediaSession.setActionHandler("pause", () => void togglePlay());
    navigator.mediaSession.setActionHandler("seekbackward", () =>
      seekTo(position - 15),
    );
    navigator.mediaSession.setActionHandler("seekforward", () =>
      seekTo(position + 15),
    );
  }, [togglePlay, seekTo, position]);

  // 系统媒体会话位置/状态同步（v4.9 补充）：以前只设了标题
  // 元数据，从没同步 playbackState 和位置状态，iPhone 锁屏/
  // 亮屏的系统播放进度只能按播放器文件位置猜，重装/换文件
  // 期间就是零秒——用户报告亮屏进度显示零秒、等一会儿自动
  // 播放又从停下处继续，与此对得上。现在把界面保持住的位
  // 置（暂停/重装期间不跳 0 的那个）和播放/暂停状态同步给
  // 系统，锁屏进度与空间内一致，也让系统把这当作正式的媒
  // 体播放会话。位置状态每秒随界面位置更新一次即可。
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const prog = program;
    if (!prog || prog.durationSec <= 0) return;
    try {
      navigator.mediaSession.playbackState =
        playing || waitingSeg !== null ? "playing" : "paused";
      navigator.mediaSession.setPositionState({
        duration: prog.durationSec,
        playbackRate: 1,
        position: Math.min(
          Math.max(0, position),
          Math.max(0, prog.durationSec - 0.1),
        ),
      });
    } catch {
      // 系统不支持位置状态不挡播放，空间内位置照常显示
    }
  }, [program, playing, waitingSeg, position]);

  /** 段尾衔接（分段模式）：下一段已提前下载到手机并装进备用播放
   *  器，段尾前按实测启动延迟提前定时切换（见 onTimeUpdate），
   *  ended 事件兜底；loadSegment 直接切换 play() 本地文件，不走
   *  取段/解析、不等网络。下一段还没补上则进入持续重试等待，
   *  宽限后先跳到已备好的下下段，不停在段口。整档单文件模式
   *  （v3.8）没有段尾，ended 就是整档听完，直接走收尾。 */
  const onEnded = useCallback(
    (slot: number) => {
      if (slot !== activeAudioRef.current) return;
      const prog = programRef.current;
      if (!prog) return;
      clearSwitchTimer();
      const audio = activeAudio();
      const isMerged = mergedRef.current?.videoId === prog.videoId;
      // 整档提前 ended 自动续播（v4.3，修用户实机报告）：整档已
      // 拼好、界面写着播完整文件，却在 29 秒和下一个原段界停住，
      // 手动点播放才继续，截图还显示「听完了」+位置=总时长+
      // 第 3 段。原因是 iPhone 播整档文件流时会在原段界附近提前
      // 触发 ended，而这里以前在整档模式下无条件走「听完了」
      // 分支：位置写成总时长、播放意图清掉，于是每到一个原段
      // 界就停。现在 ended 先核对位置（v4.5 用出声估算位置，
      // currentTime 卡在 0 时也不误判）：离节目结尾还远
      // （>2.5 秒）就不是听完，保留播放意图，立刻从停下处续播
      // 同一个完整文件，不等手动点、不跳段、不写总时长。连续
      // 失败计数按实际出声时长（v4.5）：续播后出声满 4 秒又
      // ended 算第一次（冷启动每轮出声约 9 秒、位置卡 0:00，
      // 旧算法按位置累加几次就耗尽放弃）；没怎么出声就又
      // ended 才累加，退避拉长不放弃，连续 5 次没出声退回按
      // 段重取（整档 90 秒冷却，之后自动再确认，不是封印）。
      // v4.7（E262 原段界 8:29 提前 ended、续播约 30 秒停在
      // 8:59 不自愈）：续播 play() 带超时验证，挂住/假成功不
      // 再当成功清掉等待，转整档重装续播；停滞事件记到本地；
      // 看门狗也不再被 waitingSeg 挡住（见看门狗一节）。
      const estimated = Math.max(positionRef.current, estimatedPosition());
      // 本地增量拼接播到拼接头（v4.7）：这不是整档提前 ended，
      // 是已拼好的连续数据播完了。拼接已拼得更长就换更长的连
      // 续文件接着播；还没拼到下一段就退回按段等下一段取到，
      // 拼接在后台继续，拼好再切入连续播放。
      const partialThrough = mergedRef.current?.partialThroughSec;
      if (
        isMerged &&
        partialThrough &&
        estimated >= partialThrough - 2.5 &&
        estimated < prog.durationSec - 2.5
      ) {
        if (!wantPlayRef.current) return;
        freezeAudible();
        if (maybeSwitchAssembledRef.current?.(estimated, true)) {
          return;
        }
        recordStallEvent(
          "assembled-partial-end-wait",
          `partialThrough=${partialThrough}`,
        );
        mergedRef.current = null;
        setMergedMode(false);
        setMergedPartialThroughSec(null);
        const segIndexRaw = prog.segments.findIndex(
          (seg) => estimated < seg.startSec + seg.durationSec,
        );
        const index =
          segIndexRaw === -1 ? prog.segments.length - 1 : segIndexRaw;
        const seg = prog.segments[index];
        void loadSegment(
          index,
          seg ? Math.max(0, estimated - seg.startSec) : 0,
          true,
          {
            statusMessage:
              "本地拼接已播到已下载处，正在准备下一段，下载后继续拼接连续播放…",
          },
        );
        return;
      }
      if (isMerged && estimated < prog.durationSec - 2.5) {
        if (!wantPlayRef.current) return;
        const resumePos = Math.max(0, estimated);
        recordStallEvent("merged-premature-ended", `resumePos=${resumePos}`);
        // v5.0：播的是云端流、本地完整文件已备好时，直接切
        // 本地文件从停下处续播，不再在云端流上定位重试（息
        // 屏断流后定位续播正是反复停的循环）；还没备好顺手
        // 启动后台备文件。
        if (
          !mergedRef.current?.local &&
          !mergedRef.current?.partialThroughSec
        ) {
          if (
            mergedLocalVideoIdRef.current === prog.videoId &&
            mergedLocalUrlRef.current
          ) {
            recordStallEvent("merged-local-swap", "premature-ended");
            void startMergedRef.current?.(
              mergedLocalUrlRef.current,
              resumePos,
              true,
              {
                local: true,
                statusMessage:
                  "已下载完成，正在播放手机内存里的完整文件，息屏不靠网络。",
              },
            );
            return;
          }
          if (mergedRef.current?.url) {
            ensureMergedLocalWhole(prog.videoId, mergedRef.current.url);
          }
        }
        freezeAudible();
        const prev = prematureEndedRef.current;
        const { count, lastAudibleTotal } = nextFailureCount(
          prev,
          prog.videoId,
        );
        if (prev?.timer) clearTimeout(prev.timer);
        prematureEndedRef.current = {
          videoId: prog.videoId,
          lastPos: resumePos,
          count,
          lastAudibleTotal,
          timer: null,
        };
        if (count >= 5 || !audio) {
          fallbackToSegments(
            resumePos,
            "完整文件连续几次没出声，先按段从当前位置接着播，稍后自动再确认完整文件…",
          );
          return;
        }
        const delays = [0, 0, 800, 2_000, 5_000];
        const delay = delays[count - 1] ?? 5_000;
        setPlaying(false);
        setWaitingSeg(currentSegRef.current);
        waitingSegRef.current = currentSegRef.current;
        setStatus(
          mergedRef.current?.partialThroughSec
            ? "正在播放手机内存拼接的连续声音，后面继续下载拼接…"
            : "已下载完成，正在播放完整文件…",
        );
        const resume = () => {
          if (programRef.current?.videoId !== prog.videoId) return;
          if (mergedRef.current?.videoId !== prog.videoId) return;
          if (!wantPlayRef.current) return;
          const el = activeAudio();
          if (!el) return;
          ensureAudibleOutput(el);
          markHiddenSwitchRisk("merged-premature-ended-resume");
          // 定位到停下处稍后一点，逼播放器从这里重新取流继续，
          // 不从头播、也不跳过后面的内容。
          try {
            el.currentTime = resumePos + 0.05;
          } catch {
            // 定位设不上就直接 play，timeupdate 会对齐显示位置
          }
          positionRef.current = resumePos;
          setPosition(resumePos);
          resetClock(prog.videoId, resumePos);
          // 看门狗停滞计时从这次续播起算（v4.7），验证窗口内
          // 不拿 ended 之前的前进时刻误判；真挂住超过约 6 秒
          // 看门狗照样重装接管。
          watchdogRef.current.lastAdvanceMs = Date.now();
          watchdogRef.current.lastAudibleAdvanceMs = Date.now();
          // v4.7 超时验证：play() 挂住或 resolve 了位置却不
          // 前进，都转整档重装续播，不假成功、不停在原段界。
          void attemptPlayVerified(el, prog.videoId).then((result) => {
            if (programRef.current?.videoId !== prog.videoId) return;
            if (!wantPlayRef.current || result === "aborted") return;
            if (result === "playing") {
              setPlaying(true);
              setWaitingSeg(null);
              waitingSegRef.current = null;
              setStatus(
                mergedRef.current?.partialThroughSec
                  ? "正在播放手机内存拼接的连续声音，后面继续下载拼接…"
                  : "已下载完成，正在播放完整文件。",
              );
              savePlaybackSession(true);
              return;
            }
            recordStallEvent(
              result === "timeout"
                ? "merged-ended-resume-play-timeout"
                : result === "stalled"
                  ? "merged-ended-resume-no-advance"
                  : "merged-ended-resume-play-rejected",
              `resumePos=${resumePos}`,
            );
            const url = mergedRef.current?.url;
            if (url) {
              scheduleMergedPlayRetry(prog.videoId, url, {
                reload: true,
              });
            }
          });
        };
        if (delay === 0) {
          resume();
        } else {
          const state = prematureEndedRef.current;
          state.timer = setTimeout(resume, delay);
        }
        savePlaybackSession(true);
        return;
      }
      const next = currentSegRef.current + 1;
      if (!isMerged && next < prog.segments.length) {
        // 分段模式提前 ended（还没到这一段结尾就 ended，v4.5
        // 按估算位置判断）：从停下处续播这一段，不跳过没听完
        // 的内容到下一段。段尾提前切换定时器只提前几百毫秒，
        // 2.5 秒阈值不会误伤它。连续失败按实际出声时长计数：
        // 出声满 4 秒又 ended 算第一次，没出声就又 ended 累加
        // 到 4 次走完整恢复（确认整档/重取段，退避不放弃）。
        const seg = prog.segments[currentSegRef.current];
        const segEstimated = seg
          ? Math.min(
              Math.max(estimated, seg.startSec),
              seg.startSec + seg.durationSec,
            )
          : estimated;
        if (
          seg &&
          audio &&
          wantPlayRef.current &&
          segEstimated < seg.startSec + seg.durationSec - 2.5 &&
          loadedSegRef.current === currentSegRef.current
        ) {
          freezeAudible();
          const prevSeg = segPrematureRef.current;
          const { count, lastAudibleTotal } = nextFailureCount(
            prevSeg && prevSeg.segment === currentSegRef.current
              ? prevSeg
              : null,
            prog.videoId,
          );
          segPrematureRef.current = {
            videoId: prog.videoId,
            segment: currentSegRef.current,
            count,
            lastAudibleTotal,
          };
          const resumeOffset = Math.max(
            0,
            Math.min(
              segEstimated - seg.startSec,
              seg.durationSec - 0.1,
            ),
          );
          if (count >= 4) {
            recoverPlaybackRef.current?.({
              videoId: prog.videoId,
              segment: currentSegRef.current,
              positionSec: seg.startSec + resumeOffset,
            });
            return;
          }
          positionRef.current = seg.startSec + resumeOffset;
          setPosition(positionRef.current);
          resetClock(prog.videoId, positionRef.current);
          ensureAudibleOutput(audio);
          markHiddenSwitchRisk("segment-premature-ended-resume");
          try {
            audio.currentTime = resumeOffset + 0.05;
          } catch {
            // 定位设不上就直接 play
          }
          // v4.7：续播 play() 同样带超时验证，挂住/假成功走
          // 完整恢复（确认整档/重取段），不假死在这一段里。
          void attemptPlayVerified(audio, prog.videoId).then((result) => {
            if (result === "playing" || result === "aborted") return;
            if (programRef.current?.videoId !== prog.videoId) return;
            if (!wantPlayRef.current) return;
            recordStallEvent(
              `segment-ended-resume-${result}`,
              `segment=${currentSegRef.current}`,
            );
            recoverPlaybackRef.current?.({
              videoId: prog.videoId,
              segment: currentSegRef.current,
              positionSec: seg.startSec + resumeOffset,
            });
          });
          return;
        }
        freezeAudible();
        if (!wantPlayRef.current) {
          // 用户已暂停正好到段界（v4.8）：不自动出声。待切
          // 完整文件就暂停状态切过去停在段界，点播放从这里
          // 接着听完整文件；没待切换记下下一段位置等点播放。
          const nextSeg = prog.segments[next];
          if (nextSeg) {
            positionRef.current = nextSeg.startSec;
            setPosition(nextSeg.startSec);
            currentSegRef.current = next;
            setCurrentSeg(next);
            if (
              !executePendingMergedSwap(nextSeg.startSec, false)
            ) {
              stalledRef.current = {
                videoId: prog.videoId,
                index: next,
                offsetSec: 0,
              };
              setPlaying(false);
              setStatus("已暂停，点播放从当前位置接着听。");
            }
          }
          savePlaybackSession(true);
          return;
        }
        switchStartedRef.current = { to: next, at: performance.now() };
        void loadSegment(next, 0, true, { allowSkip: true });
        return;
      }
      freezeAudible();
      // 真听完了待段界切换作废（v4.8，最后一段播完不用切）。
      clearPendingMergedSwap(prog.videoId);
      hiddenSwitchRiskRef.current = null;
      // 真到结尾（整档位置已接近总时长，或最后一段播完）才算
      // 听完；提前 ended 已在上面自动续播，不会走到这里。
      // 这档听完了：连续播放队列里还有下一档就接着播（不切换界面）。
      const queue = queueRef.current;
      if (queue && queue.index + 1 < queue.ids.length) {
        const nextId = queue.ids[queue.index + 1];
        if (nextId) {
          setListNote(
            `连续播放：第 ${queue.index + 2} / ${queue.ids.length} 档。`,
          );
          void playProgram(nextId, {
            goPlayer: viewRef.current === "player",
            // 队列从哪个列表开始就回哪个列表；频道文件夹里连续
            // 播放的下一档也自动归类到频道同名分类（标题解析后补）。
            returnView: queue.returnView ?? "programs",
            queueIds: queue.ids,
            queueIndex: queue.index + 1,
            channelFiling:
              queue.returnView === "channel" && queue.channelId
                ? {
                    videoId: nextId,
                    channelId: queue.channelId,
                    title: "",
                  }
                : undefined,
          });
          return;
        }
      }
      setPlaying(false);
      wantPlayRef.current = false;
      clearMergedRetry();
      switchRecoveryRef.current = null;
      positionRef.current = prog.durationSec;
      setPosition(prog.durationSec);
      setStatus("这档节目听完了。");
      if (queue && queue.ids.length > 1) {
        setListNote("选中的节目全部连续播放完了。");
      }
      queueRef.current = null;
      setQueueInfo(null);
      // 听完了就清掉恢复会话，下次打开正常进主界面。
      clearPlaybackSession();
      // 当前播放结束（v4.6）：云端已拼成完整文件就删掉本地声音
      // 片段副本（当前段/备用段/本地整份/备好的下载文件），下次
      // 再播直接播云端完整文件；还没拼好先确认，拼好了才删。
      void releaseLocalCopiesIfCloudMerged(prog.videoId, {
        onlyIfStillFinished: true,
      }).then((released) => {
        if (
          released &&
          programRef.current?.videoId === prog.videoId &&
          !wantPlayRef.current
        ) {
          setStatus(
            "这档节目听完了。手机内存里的声音副本已释放，下次播放直接播云端完整文件、后台再备到内存。",
          );
        }
      });
    },
    [
      activeAudio,
      attemptPlayVerified,
      clearMergedRetry,
      clearPendingMergedSwap,
      clearPlaybackSession,
      clearSwitchTimer,
      ensureAudibleOutput,
      ensureMergedLocalWhole,
      estimatedPosition,
      executePendingMergedSwap,
      fallbackToSegments,
      freezeAudible,
      loadSegment,
      markHiddenSwitchRisk,
      nextFailureCount,
      playProgram,
      recordStallEvent,
      releaseLocalCopiesIfCloudMerged,
      resetClock,
      savePlaybackSession,
      scheduleMergedPlayRetry,
      setStatus,
    ],
  );
  onEndedRef.current = onEnded;

  const onTimeUpdate = useCallback(
    (slot: number) => {
      if (slot !== activeAudioRef.current) return;
      const audio = activeAudio();
      const prog = programRef.current;
      if (!audio || !prog) return;
      // 看门狗记 currentTime 是否还在前进（v4.5）。
      const wd = watchdogRef.current;
      if (audio.currentTime > wd.lastCurrentTime + 0.25) {
        wd.lastCurrentTime = audio.currentTime;
        wd.lastAdvanceMs = Date.now();
        wd.waitingSinceMs = null;
      }
      // 整档单文件播放（v3.8）：位置就是文件位置，段号按位置推算
      // 只作显示；没有段尾切换、不用预取。v4.5 位置取出声估算
      // 与文件位置的较大者：currentTime 卡在 0 时显示照常前进、
      // 合并/恢复位置不丢；文件位置明显领先时把估算时钟对齐。
      if (mergedRef.current?.videoId === prog.videoId) {
        const filePos = audio.currentTime;
        const est = estimatedPosition();
        if (filePos > est + 1.5 && clockRef.current.sinceMs !== null) {
          clockRef.current.basePos = filePos;
          clockRef.current.sinceMs = Date.now();
        }
        // 本地增量拼接还没拼满时位置封顶拼到的地方（v4.7），
        // 估算时钟跑过拼接头不把显示带到还没下载的内容里。
        // v4.9 位置保持：暂停/定位/重装期间文件位置会回到 0
        // （load()/换 src 后定位还没设上），旧逻辑这时只取文
        // 件位置，把显示和存档位置都写成 0——用户亮屏看到位
        // 置在 0%、等恢复出声又跳回停下处，正是这么来的。没
        // 在出声时位置取已记位置与估算位置的较大者保持住，
        // 不被文件位置 0 拉回去；拖动定位时 seekTo 已把两者
        // 对齐到目标，保持的就是目标位置。
        const partialThrough = mergedRef.current.partialThroughSec;
        const pos = Math.min(
          audio.paused || audio.seeking
            ? Math.max(positionRef.current, est)
            : Math.max(filePos, est),
          partialThrough ?? prog.durationSec,
        );
        if (Math.floor(pos) !== Math.floor(positionRef.current)) {
          setPosition(pos);
        }
        positionRef.current = pos;
        savePlaybackSession();
        const segIndex = prog.segments.findIndex(
          (s) => pos < s.startSec + s.durationSec,
        );
        const current =
          segIndex === -1 ? prog.segments.length - 1 : segIndex;
        if (current !== currentSegRef.current) {
          currentSegRef.current = current;
          loadedSegRef.current = current;
          setCurrentSeg(current);
        }
        // 待段界切完整文件（v4.8）：本地拼接连续文件播到当
        // 前段段界，一次切云端大文件从当前时间点继续；错过
        // 段界息屏重排下一段，不在段中间硬切。
        if (partialThrough && checkPendingMergedBoundary(pos)) {
          return;
        }
        // 拼接已拼得更长、快播到拼接头时换更长的连续文件
        // （v4.7），赶在拼接到头之前，不停在拼接交界。
        if (partialThrough) {
          maybeSwitchAssembledRef.current?.();
        }
        return;
      }
      const seg = prog.segments[currentSegRef.current];
      if (!seg) return;
      // v4.5：位置取出声估算与文件位置的较大者（封顶段尾）：
      // 冷启动 currentTime 卡在 0、声音却在出时，显示照常前进，
      // 不再停在 0:00；文件位置明显领先时把估算时钟对齐过去。
      // v4.9 位置保持（同整档分支）：暂停/定位/重装期间文件
      // 位置回到段首，位置取已记位置与估算位置的较大者保持
      // 住，不被拉回段首/0%。
      const filePos = seg.startSec + audio.currentTime;
      const est = estimatedPosition();
      if (filePos > est + 1.5 && clockRef.current.sinceMs !== null) {
        clockRef.current.basePos = filePos;
        clockRef.current.sinceMs = Date.now();
      }
      const pos = Math.min(
        Math.max(
          audio.paused || audio.seeking
            ? Math.max(positionRef.current, est)
            : Math.max(filePos, est),
          seg.startSec,
        ),
        seg.startSec + seg.durationSec,
      );
      // 进度显示只在整秒变化时刷新界面（以前每次 timeupdate 都
      // 整页重渲染，费电费内存）；精确位置记在 ref 里供存会话用。
      if (Math.floor(pos) !== Math.floor(positionRef.current)) {
        setPosition(pos);
      }
      positionRef.current = pos;
      savePlaybackSession();
      // 待段界切完整文件（v4.8）：当前段播到段界跟前，一次
      // 切完整文件从当前时间点继续，之后不再换文件；ended/
      // 段尾定时器/loadSegment 也是同一条执行路，互为兜底。
      if (checkPendingMergedBoundary(pos)) return;
      // 本地增量拼接已覆盖当前段+下一段就切入连续播放
      // （v4.7），段交界在连续文件内部，不再段尾切换。
      if (maybeSwitchAssembledRef.current?.()) return;
      // 快到段尾时确保后面两段已在准备、下一段已提前下载到手机
      // 装进备用播放器（预取失败后台持续重试，不打断当前段）。
      if (seg.startSec + seg.durationSec - pos < 60) {
        prefetchAhead(prog.videoId, currentSegRef.current);
      }
      // 段尾提前切换（v3.8 自适应提前量）：分段还没下齐、没切到
      // 整档时，下一段已在备用播放器里能播，就提前 switchLeadRef
      // 毫秒切过去，补偿 iOS 备用播放器 play() 到出声的启动延迟
      // （提前量按上次实测延迟自动调整，见 onAudioPlay；v3.7 只
      // 提前 40 毫秒不够，段口仍明显卡一下）。息屏时定时器可能被
      // 系统推迟，ended 事件兜底。整档切好后这条路就用不上了。
      const nextIndex = currentSegRef.current + 1;
      if (
        wantPlayRef.current &&
        nextIndex < prog.segments.length &&
        standbySegRef.current === nextIndex
      ) {
        // 剩余时长按估算位置算（v4.5）：currentTime 卡住时段尾
        // 切换照常触发，不停在这一段里。
        const remaining = seg.startSec + seg.durationSec - pos;
        const leadSec = switchLeadRef.current / 1000;
        const standby = standbyAudio();
        if (
          remaining > 0 &&
          remaining < leadSec + 1.2 &&
          standby &&
          standby.readyState >= 3 &&
          switchTimerRef.current?.fromSeg !== currentSegRef.current
        ) {
          clearSwitchTimer();
          const fromSeg = currentSegRef.current;
          const fromSlot = activeAudioRef.current;
          switchTimerRef.current = {
            fromSeg,
            timer: setTimeout(
              () => {
                switchTimerRef.current = null;
                if (
                  currentSegRef.current === fromSeg &&
                  wantPlayRef.current &&
                  programRef.current?.videoId === prog.videoId &&
                  // v4.3：已切到整档完整文件就绝不再用段尾定时器
                  // 触发段切换/ended 处理，整档没有段界。
                  mergedRef.current?.videoId !== prog.videoId
                ) {
                  onEndedRef.current?.(fromSlot);
                }
              },
              Math.max(0, (remaining - leadSec) * 1000),
            ),
          };
        }
      }
    },
    [
      activeAudio,
      checkPendingMergedBoundary,
      clearSwitchTimer,
      estimatedPosition,
      prefetchAhead,
      savePlaybackSession,
      standbyAudio,
    ],
  );

  // 最近播放记录去重：同一档短时间内反复触发 play 事件（段间切换、
  // 切整档）只记一次；换一档或隔一会儿再播就更新播放时间。
  const lastRecordedRef = useRef<{ videoId: string; at: number }>({
    videoId: "",
    at: 0,
  });
  const recordPlayback = useCallback(
    (prog: Program) => {
      const now = Date.now();
      if (
        lastRecordedRef.current.videoId === prog.videoId &&
        now - lastRecordedRef.current.at < 90_000
      ) {
        return;
      }
      lastRecordedRef.current = { videoId: prog.videoId, at: now };
      void api
        .recordPlayback({
          videoId: prog.videoId,
          title: prog.title,
          author: prog.author,
          authorId: prog.authorId,
          durationSec: prog.durationSec,
          published: prog.published,
        })
        .then(() => {
          void queryClient.invalidateQueries({ queryKey: ["recentPlayed"] });
          void queryClient.invalidateQueries({ queryKey: ["library"] });
        })
        .catch(() => {
          // 记不上不影响播放，下次播放再记。
          lastRecordedRef.current = { videoId: "", at: 0 };
        });
    },
    [queryClient],
  );

  const onAudioPlay = useCallback((slot: number) => {
    if (slot !== activeAudioRef.current) return;
    setPlaying(true);
    const el = audioRefs.current[slot];
    // 声音真正开始播放才记最近播放（播放界面、清单行内小播放、
    // 频道列表、最近播放里再播、连续播放下一档都走这里）；静音
    // 解锁的 data: 地址不算，用户暂停后继续播也更新时间。
    if (
      programRef.current &&
      el &&
      el.src &&
      !el.src.startsWith("data:") &&
      wantPlayRef.current
    ) {
      recordPlayback(programRef.current);
      // v4.5：play 事件不等于出声（可能马上卡住/出错），不清
      // 恢复计数；计数按实际出声时长在下次失败时判断。出声账
      // 由 playing 事件开始计（onAudioPlaying）。
      if (waitingSegRef.current !== null) {
        setWaitingSeg(null);
        waitingSegRef.current = null;
      }
    }
    if (
      playStartedAtRef.current !== null &&
      programRef.current &&
      el &&
      !el.src.startsWith("data:")
    ) {
      setLastStartMs(
        Math.max(0, Math.round(performance.now() - playStartedAtRef.current)),
      );
      playStartedAtRef.current = null;
    }
    const started = switchStartedRef.current;
    if (started && started.to === currentSegRef.current) {
      const gapMs = Math.max(0, Math.round(performance.now() - started.at));
      setLastSwitchGapMs(gapMs);
      switchStartedRef.current = null;
      // 自适应提前量（v3.8）：这次实测的启动延迟就是下次段尾
      // 提前切换的提前量（多留 30 毫秒余量），记在手机上，
      // 下次打开空间也生效。分段下齐切整档后用不上这条路。
      if (gapMs > 0) {
        const lead = Math.min(650, Math.max(70, gapMs + 30));
        switchLeadRef.current = lead;
        try {
          localStorage.setItem("yg-switch-lead-ms", String(lead));
        } catch {
          // 存不了就只在本次生效
        }
      }
    }
  }, [recordPlayback]);

  const onAudioPause = useCallback(
    (slot: number) => {
      if (slot !== activeAudioRef.current) return;
      freezeAudible();
      if (!wantPlayRef.current) setPlaying(false);
      // 被系统暂停（来电/语音聊天占用等）也存下位置，页面万一
      // 被回收重载能恢复到这里。意图为真却被暂停时看门狗会自
      // 动恢复（v4.5），不停在原地。
      savePlaybackSession(true);
    },
    [freezeAudible, savePlaybackSession],
  );

  /** 真正出声（playing 事件，v4.5）：出声账与估算时钟开始走，
   *  看门狗的暂停/缓冲计时清零。 */
  const onAudioPlaying = useCallback(
    (slot: number) => {
      if (slot !== activeAudioRef.current) return;
      const prog = programRef.current;
      const el = audioRefs.current[slot];
      if (!prog || !el || !el.src || el.src.startsWith("data:")) return;
      if (!wantPlayRef.current) return;
      ensureAudibleOutput(el);
      beginAudible(prog.videoId);
      watchdogRef.current.waitingSinceMs = null;
      watchdogRef.current.pausedSinceMs = null;
      watchdogRef.current.lastCurrentTime = el.currentTime;
      watchdogRef.current.lastAdvanceMs = Date.now();
      watchdogRef.current.lastAudibleTotal = audibleTotalSec(prog.videoId);
      watchdogRef.current.lastAudibleAdvanceMs = Date.now();
      setPlaying(true);
    },
    [audibleTotalSec, beginAudible, ensureAudibleOutput],
  );

  /** 缓冲等待（waiting 事件，v4.5）：声音停了，出声账冻结；
   *  等太久看门狗走恢复（确认整档/重取段），不假死。 */
  const onAudioWaiting = useCallback((slot: number) => {
    if (slot !== activeAudioRef.current) return;
    if (!wantPlayRef.current) return;
    freezeAudible();
    if (watchdogRef.current.waitingSinceMs === null) {
      watchdogRef.current.waitingSinceMs = Date.now();
    }
  }, [freezeAudible]);

  /** 定位完成（seeked 事件，v4.5）：把估算时钟对齐到播放器实
   *  际位置，避免估算与真实内容脱节（程序定位续播时两者本就
   *  一致，用户拖动时 seekTo 已对齐，这里兜底）。 */
  const onAudioSeeked = useCallback((slot: number) => {
    if (slot !== activeAudioRef.current) return;
    const prog = programRef.current;
    const el = audioRefs.current[slot];
    if (!prog || !el || !el.src || el.src.startsWith("data:")) return;
    const seg = prog.segments[currentSegRef.current];
    const actual =
      mergedRef.current?.videoId === prog.videoId
        ? el.currentTime
        : (seg?.startSec ?? 0) + el.currentTime;
    // currentTime 卡在 0 的设备上 seeked 也报 0，不能把估算
    // 位置拉回开头；只有实际位置与估算接近、或明显领先时对齐。
    const est = estimatedPosition();
    if (actual > 0.5 && Math.abs(actual - est) < 3) {
      clockRef.current = {
        videoId: prog.videoId,
        basePos: actual,
        sinceMs: clockRef.current.sinceMs !== null ? Date.now() : null,
      };
      positionRef.current = actual;
    }
  }, [estimatedPosition]);

  /** 当前段的声音文件加载出错（手机网络抖动等）：自动确认整档/
   *  重新取这一段、从出错位置（估算位置兜底）接着播，退避重试
   *  不放弃（v4.5），失败计数按实际出声时长。备用播放器预加载
   *  出错不在这里处理，段尾切换时会走持续重试/跳段。 */
  const onAudioError = useCallback(
    (slot: number) => {
      if (slot !== activeAudioRef.current) return;
      const audio = activeAudio();
      const prog = programRef.current;
      if (!audio || !prog || !audio.src || audio.src.startsWith("data:")) return;
      // v4.2：不再被 wantPlay 守卫挡死。意图为真、或已有切换恢
      // 复/整档重试在进行，就自动恢复；用户明确暂停时不擅自出
      // 声，但仍清掉失效地址并记下位置，点播放时查整档/重取段
      // 从当前位置接着听，不撞已删地址停在段口。
      const shouldAutoRecover =
        wantPlayRef.current ||
        switchRecoveryRef.current?.videoId === prog.videoId ||
        mergedRetryRef.current?.videoId === prog.videoId;
      freezeAudible();
      // 整档文件加载出错（地址失效/缓存被清等，v3.8）：先重装
      // 完整文件续播，连续失败才退回分段（整档进 90 秒冷却、
      // 不是永久封印，v4.5；冷却过后自动再确认，手动点播放
      // 立刻清除冷却）。退回分段时清掉旧片段地址强制重新取段。
      if (mergedRef.current?.videoId === prog.videoId) {
        // v4.3：完整文件播到一半加载出错、位置离结尾还远时，先
        // 自动重装同一个完整文件从停下处续播（和提前 ended 同一
        // 条恢复路、共用连续失败计数，v4.5 按实际出声时长），
        // 不立刻退回按段播放；连续几次没出声还出错才退回按段。
        const resumePos = Math.max(
          0,
          positionRef.current,
          estimatedPosition(),
        );
        if (shouldAutoRecover) {
          recordStallEvent(
            "merged-audio-error",
            `resumePos=${resumePos} code=${audio.error?.code ?? ""}`,
          );
          // v5.0：云端流出错、本地完整文件已备好时直接切本
          // 地续播，不再重装云端流；还没备好顺手启动备文件。
          if (
            !mergedRef.current.local &&
            !mergedRef.current.partialThroughSec &&
            resumePos < prog.durationSec - 2.5
          ) {
            if (
              mergedLocalVideoIdRef.current === prog.videoId &&
              mergedLocalUrlRef.current
            ) {
              recordStallEvent("merged-local-swap", "audio-error");
              wantPlayRef.current = true;
              void startMergedRef.current?.(
                mergedLocalUrlRef.current,
                resumePos,
                true,
                {
                  local: true,
                  statusMessage:
                    "已下载完成，正在播放手机内存里的完整文件，息屏不靠网络。",
                },
              );
              return;
            }
            ensureMergedLocalWhole(prog.videoId, mergedRef.current.url);
          }
        }
        // 本地增量拼接在拼接头附近出错（v4.7）：多半是播到拼
        // 接数据结尾，不重装同一份短文件，退回按段等下一段，
        // 拼接继续往后拼。
        const partialThrough = mergedRef.current.partialThroughSec;
        if (
          shouldAutoRecover &&
          partialThrough &&
          resumePos >= partialThrough - 2.5 &&
          resumePos < prog.durationSec - 2.5
        ) {
          if (maybeSwitchAssembledRef.current?.(resumePos, true)) {
            return;
          }
          mergedRef.current = null;
          setMergedMode(false);
          setMergedPartialThroughSec(null);
          const segIndexRaw = prog.segments.findIndex(
            (seg) => resumePos < seg.startSec + seg.durationSec,
          );
          const index =
            segIndexRaw === -1 ? prog.segments.length - 1 : segIndexRaw;
          const seg = prog.segments[index];
          wantPlayRef.current = true;
          void loadSegment(
            index,
            seg ? Math.max(0, resumePos - seg.startSec) : 0,
            true,
            {
              statusMessage:
                "本地拼接已播到已下载处，正在准备下一段，下载后继续拼接连续播放…",
            },
          );
          return;
        }
        if (shouldAutoRecover && resumePos < prog.durationSec - 2.5) {
          const prev = prematureEndedRef.current;
          const { count, lastAudibleTotal } = nextFailureCount(
            prev,
            prog.videoId,
          );
          if (count <= 3) {
            if (prev?.timer) clearTimeout(prev.timer);
            prematureEndedRef.current = {
              videoId: prog.videoId,
              lastPos: resumePos,
              count,
              lastAudibleTotal,
              timer: null,
            };
            wantPlayRef.current = true;
            setPlaying(false);
            setWaitingSeg(currentSegRef.current);
            waitingSegRef.current = currentSegRef.current;
            setStatus(
              mergedRef.current?.partialThroughSec
                ? "正在播放手机内存拼接的连续声音，后面继续下载拼接…"
                : "已下载完成，正在播放完整文件…",
            );
            const url = mergedRef.current.url;
            const resume = () => {
              if (programRef.current?.videoId !== prog.videoId) return;
              if (mergedRef.current?.videoId !== prog.videoId) return;
              if (!wantPlayRef.current) return;
              const el = activeAudio();
              if (!el) return;
              const seekAndPlay = (target: HTMLAudioElement) => {
                try {
                  target.currentTime = resumePos + 0.05;
                } catch {
                  // 定位设不上先出声
                }
                positionRef.current = resumePos;
                setPosition(resumePos);
                resetClock(prog.videoId, resumePos);
                watchdogRef.current.lastAdvanceMs = Date.now();
                watchdogRef.current.lastAudibleAdvanceMs = Date.now();
                // v4.7 超时验证：重装后 play() 挂住/假成功转
                // 整档重试重装续播，不停在出错处。
                void attemptPlayVerified(target, prog.videoId).then(
                  (result) => {
                    if (programRef.current?.videoId !== prog.videoId) return;
                    if (!wantPlayRef.current || result === "aborted") return;
                    if (result === "playing") {
                      setPlaying(true);
                      setWaitingSeg(null);
                      waitingSegRef.current = null;
                      setStatus(
                mergedRef.current?.partialThroughSec
                  ? "正在播放手机内存拼接的连续声音，后面继续下载拼接…"
                  : "已下载完成，正在播放完整文件。",
              );
                      savePlaybackSession(true);
                      return;
                    }
                    recordStallEvent(
                      `merged-error-resume-${result}`,
                      `resumePos=${resumePos}`,
                    );
                    scheduleMergedPlayRetry(prog.videoId, url, {
                      reload: true,
                    });
                  },
                );
              };
              // 重装完整文件清掉出错状态（v4.9 先在备用播放器
              // 预装定位再切换，不在当前播放器 load() 把位置清
              // 成 0；备不好退回当前播放器 load()，元数据到了
              // 再定位续播，1.5 秒还没到也先试着播）。息屏重装
              // 记风险标记（v4.8），亮屏回来再强制验证一次。
              ensureAudibleOutput(el);
              markHiddenSwitchRisk("merged-error-reload");
              void (async () => {
                const prepared = await prepareStandbySwap(
                  url,
                  () => resumePos,
                  {
                    expectedDurationSec: prog.durationSec,
                    isStillValid: () =>
                      programRef.current?.videoId === prog.videoId &&
                      mergedRef.current?.url === url &&
                      wantPlayRef.current,
                  },
                );
                if (
                  programRef.current?.videoId !== prog.videoId ||
                  !wantPlayRef.current
                ) {
                  return;
                }
                if (prepared && swapToPreparedStandby(prepared)) {
                  recordStallEvent(
                    "merged-error-standby-swap",
                    `resumePos=${resumePos}`,
                  );
                  seekAndPlay(prepared);
                  return;
                }
                let done = false;
                const once = () => {
                  if (done) return;
                  done = true;
                  seekAndPlay(el);
                };
                el.addEventListener("loadedmetadata", once, {
                  once: true,
                });
                el.addEventListener("canplay", once, { once: true });
                try {
                  el.load();
                } catch {
                  // load 失败就直接定位播放
                }
                setTimeout(once, 1_500);
              })();
            };
            const delay = [0, 800, 2_000][count - 1] ?? 2_000;
            if (delay === 0) resume();
            else prematureEndedRef.current.timer = setTimeout(resume, delay);
            savePlaybackSession(true);
            return;
          }
        }
        if (!shouldAutoRecover) {
          // 用户明确暂停：整档进冷却、清失效状态，点播放时立刻
          // 清除冷却重新确认整档、从当前位置接着听。
          clearMergedRetry();
          markMergedFailed(prog.videoId);
          mergedRef.current = null;
          setMergedMode(false);
          setMergedPartialThroughSec(null);
          segUrlsRef.current = new Map();
          inflightRef.current = new Map();
          setReadySet(new Set());
          standbySegRef.current = -1;
          standbyUrlRef.current = "";
          standbyPrepRef.current = null;
          standbyFetchSeqRef.current += 1;
          clearSwitchTimer();
          loadedSegRef.current = -1;
          setPlaying(false);
          setStatus(
            "完整文件这次没加载出来，点播放会重新确认完整文件、从当前位置接着听。",
          );
          savePlaybackSession(true);
          return;
        }
        fallbackToSegments(
          resumePos,
          "完整文件这次没加载出来，先按段从当前位置接着播，稍后自动再确认完整文件…",
        );
        return;
      }
      const segIndex = currentSegRef.current;
      // 旧段的 error 事件（当前段号已切过去、声音还停在上一段）
      // 也不能丢：意图为真且播放器暂停时，按当前段走恢复。
      const seg = prog.segments[segIndex];
      const positionSec = seg
        ? Math.max(
            seg.startSec,
            Math.min(
              Math.max(positionRef.current, estimatedPosition()),
              seg.startSec + seg.durationSec - 0.1,
            ),
          )
        : Math.max(positionRef.current, estimatedPosition());
      const retry = audioErrorRetryRef.current;
      const count = retry.seg === segIndex ? retry.count + 1 : 1;
      audioErrorRetryRef.current = { seg: segIndex, count };
      // 旧地址可能已失效（拼整档后片段已删），清掉强制重新确认。
      segUrlsRef.current.delete(segIndex);
      loadedSegRef.current = -1;
      clearSwitchTimer();
      if (standbySegRef.current === segIndex) {
        standbySegRef.current = -1;
        standbyUrlRef.current = "";
        standbyPrepRef.current = null;
        standbyFetchSeqRef.current += 1;
      }
      if (!shouldAutoRecover) {
        setPlaying(false);
        setStatus(
          `第 ${segIndex + 1} 段声音这次没加载出来，点播放会先确认整档、再从当前位置接着听。`,
        );
        savePlaybackSession(true);
        return;
      }
      // v4.5 不放弃：走恢复路退避持续重试（确认整档优先），
      // 不再几次就报错停播；点播放键可暂停。
      wantPlayRef.current = true;
      setPlaying(false);
      setStatus(
        `第 ${segIndex + 1} 段声音加载出错，正在自动确认整档并从当前位置续播（第 ${count} 次，不会放弃）…`,
      );
      // 与 play() 失败共用同一条恢复路（查整档优先、没整档重取
      // 段），恢复已在进行时不重复排，免得两条路互相打架。
      if (!switchRecoveryRef.current?.inFlight) {
        recoverPlaybackRef.current?.({
          videoId: prog.videoId,
          segment: segIndex,
          positionSec,
        });
      }
    },
    [
      activeAudio,
      attemptPlayVerified,
      clearMergedRetry,
      clearSwitchTimer,
      ensureAudibleOutput,
      ensureMergedLocalWhole,
      estimatedPosition,
      fallbackToSegments,
      freezeAudible,
      loadSegment,
      markHiddenSwitchRisk,
      markMergedFailed,
      nextFailureCount,
      prepareStandbySwap,
      recordStallEvent,
      resetClock,
      savePlaybackSession,
      scheduleMergedPlayRetry,
      setReadySet,
      setStatus,
      swapToPreparedStandby,
    ],
  );

  // 播放看门狗（v4.5 冷启动卡死兜底，v4.7 整档停滞自愈）：
  // 每秒检查一次。意图为真时——①估算位置已走完这一段而
  // currentTime 还卡着（声音实际播完了这一段却没来 ended）：
  // 推进到下一段/确认整档；②整档位置约 6 秒不前进（E262 原
  // 段界 8:29 提前 ended/缓冲停滞、自动续播推进约 30 秒停在
  // 8:59 不自愈）：记停滞事件到本地，自动重装完整文件从停下
  // 处续播，连续多次重装还停才退回按段；③播放器被系统暂停/
  // 提前 ended 后停住超过 4 秒：自动恢复（整档走整档重试、
  // 分段走恢复路确认整档/重取段，退避不放弃）；④缓冲
  // waiting 超过 10 秒且 currentTime 不前进：走恢复。位置显
  // 示也靠它在 timeupdate 不来时按估算前进，不停在 0:00。
  // v4.7 关键修复：看门狗不再被 waitingSeg 挡死——以前整档
  // 续播中 waitingSeg 非空就直接 return，续播 play() 挂住/
  // 假成功后没人再管，停在 8:59 只能拖动或切走切回（重装）
  // 才恢复。分段模式等段取到仍由取段重试循环负责，看门狗不
  // 插手免得两条路打架；整档模式 waitingSeg 只是续播等待，
  // 看门狗照常监督。用户暂停（意图为假）看门狗不动作，绝不
  // 擅自出声。
  useEffect(() => {
    const timer = setInterval(() => {
      const prog = programRef.current;
      if (!prog || !wantPlayRef.current) return;
      const audio = activeAudio();
      if (!audio || !audio.src || audio.src.startsWith("data:")) return;
      const wd = watchdogRef.current;
      const now = Date.now();
      const est = Math.max(positionRef.current, estimatedPosition());
      // ⓪输出静音（v4.8）：muted/volume=0 时时钟照走却没
      // 声音，以前看门狗只看时间前进以为正常。发现立刻改回
      // 不静音/音量 1（不是重装，息屏也能做），记事件到本
      // 地，息屏时再记风险标记、亮屏强制重装验证一次。
      if (!audio.paused && (audio.muted || audio.volume <= 0.01)) {
        recordStallEvent(
          "watchdog-muted-output",
          `muted=${audio.muted} volume=${audio.volume} est=${est}`,
        );
        ensureAudibleOutput(audio);
        markHiddenSwitchRisk("watchdog-muted-output");
      }
      // 采样 currentTime 与出声账是否还在前进（timeupdate 不
      // 来时也靠这里记）。currentTime 大幅回退是换段/重装/定
      // 位，重置基线给几秒宽限，不误判停滞。
      const audible = audibleTotalSec(prog.videoId);
      if (audible > wd.lastAudibleTotal + 0.25) {
        wd.lastAudibleTotal = audible;
        wd.lastAudibleAdvanceMs = now;
      }
      if (audio.currentTime < wd.lastCurrentTime - 1.5) {
        wd.lastCurrentTime = audio.currentTime;
        wd.lastAdvanceMs = now;
      } else if (audio.currentTime > wd.lastCurrentTime + 0.25) {
        wd.lastCurrentTime = audio.currentTime;
        wd.lastAdvanceMs = now;
        wd.waitingSinceMs = null;
      }
      // 位置显示按估算前进（timeupdate 卡住时也不停在 0:00）。
      if (
        clockRef.current.sinceMs !== null &&
        est > positionRef.current + 0.9 &&
        est < prog.durationSec
      ) {
        positionRef.current = est;
        setPosition(est);
        savePlaybackSession();
      }
      const isMerged = mergedRef.current?.videoId === prog.videoId;
      // 待段界切完整文件兜底（v4.8）：本地拼接连续文件没有
      // 段尾 ended，timeupdate 息屏被推迟时靠看门狗到段界
      // 一次切完整文件；错过段界息屏重排下一段，不硬切。
      // 分段模式段界由 ended/段尾定时器/loadSegment 执行。
      if (isMerged && mergedRef.current?.partialThroughSec) {
        const partialThrough = mergedRef.current.partialThroughSec;
        if (
          checkPendingMergedBoundary(Math.min(est, partialThrough))
        ) {
          return;
        }
      }
      // ①估算走完这一段：推进下一段（整档已拼好 loadSegment 会
      // 优先切整档），不卡在这一段里没声。
      if (!isMerged && clockRef.current.sinceMs !== null) {
        const seg = prog.segments[currentSegRef.current];
        if (
          seg &&
          est >= seg.startSec + seg.durationSec - 0.3 &&
          audio.currentTime < seg.durationSec - 2.5 &&
          loadedSegRef.current === currentSegRef.current
        ) {
          freezeAudible();
          const next = currentSegRef.current + 1;
          if (next < prog.segments.length) {
            switchStartedRef.current = { to: next, at: performance.now() };
            void loadSegment(next, 0, true, { allowSkip: true });
          } else {
            onEndedRef.current?.(activeAudioRef.current);
          }
          return;
        }
      }
      // ②整档位置停滞（v4.7）：currentTime 约 6 秒不前进，且
      // 出声账也停了（真没声；冷启动 currentTime 卡在 0 但真
      // 出声时出声账在走，不误判），或估算位置已跑到文件位置
      // 前面 7 秒以上（没来 waiting/pause 事件的静默停滞）。
      // 离结尾还远才算停滞，真听完走 onEnded 收尾。
      if (isMerged && est < prog.durationSec - 2.5) {
        const filePos = audio.currentTime;
        const positionFrozen =
          wd.lastAdvanceMs > 0 && now - wd.lastAdvanceMs >= 6_000;
        const audibleFrozen =
          wd.lastAudibleAdvanceMs > 0 &&
          now - wd.lastAudibleAdvanceMs >= 6_000;
        const estimateRanAhead = filePos > 1 && est - filePos > 7;
        if (positionFrozen && (audibleFrozen || estimateRanAhead)) {
          const retry = mergedRetryRef.current;
          const retryPending =
            retry?.videoId === prog.videoId &&
            (retry.inFlight || retry.timer !== null);
          // 续播位置以文件真实位置为准：估算跑过头时不跳过没
          // 听到的内容，文件位置不可信（卡在 0）时用估算位置。
          const resumePos = Math.min(
            Math.max(
              0,
              filePos > 1
                ? Math.max(filePos, Math.min(est, filePos + 2))
                : est,
            ),
            Math.max(0, prog.durationSec - 0.5),
          );
          // 本地增量拼接停在拼接头（v4.7）：不是整档停滞重装
          // 同一份短文件，拼接更长就换更长的，还没拼到就退回
          // 按段等下一段、拼接继续。
          const partialThrough = mergedRef.current?.partialThroughSec;
          if (partialThrough && resumePos >= partialThrough - 3) {
            if (maybeSwitchAssembledRef.current?.(resumePos, true)) {
              return;
            }
            recordStallEvent(
              "assembled-partial-end-wait",
              `partialThrough=${partialThrough}`,
            );
            mergedRef.current = null;
            setMergedMode(false);
            setMergedPartialThroughSec(null);
            freezeAudible();
            const segIndexRaw = prog.segments.findIndex(
              (seg) => resumePos < seg.startSec + seg.durationSec,
            );
            const index =
              segIndexRaw === -1 ? prog.segments.length - 1 : segIndexRaw;
            const seg = prog.segments[index];
            void loadSegment(
              index,
              seg ? Math.max(0, resumePos - seg.startSec) : 0,
              true,
              {
                statusMessage:
                  "本地拼接已播到已下载处，正在准备下一段，下载后继续拼接连续播放…",
              },
            );
            return;
          }
          const actOnStall = (kind: string) => {
            wd.lastStallActionMs = now;
            recordStallEvent(kind, `resumePos=${resumePos}`);
            const prev = prematureEndedRef.current;
            const { count, lastAudibleTotal } = nextFailureCount(
              prev,
              prog.videoId,
            );
            if (prev?.timer) clearTimeout(prev.timer);
            prematureEndedRef.current = {
              videoId: prog.videoId,
              lastPos: resumePos,
              count,
              lastAudibleTotal,
              timer: null,
            };
            freezeAudible();
            positionRef.current = resumePos;
            setPosition(resumePos);
            resetClock(prog.videoId, resumePos);
            wd.waitingSinceMs = null;
            wd.pausedSinceMs = null;
            if (count >= 5) {
              fallbackToSegments(
                resumePos,
                "完整文件连续几次停住没恢复，先按段从当前位置接着播，稍后自动再确认完整文件…",
              );
              return;
            }
            setPlaying(false);
            setWaitingSeg(currentSegRef.current);
            waitingSegRef.current = currentSegRef.current;
            setStatus(
              partialThrough
                ? "本地拼接的连续声音停住了，正在自动重装、从停下处续播（停滞已记录在本地）…"
                : "完整文件停住了，正在自动重装、从停下处续播（停滞已记录在本地）…",
            );
            const url = mergedRef.current?.url;
            if (url) {
              scheduleMergedPlayRetry(prog.videoId, url, {
                reload: true,
              });
            }
            savePlaybackSession(true);
          };
          if (!retryPending && now - wd.lastStallActionMs >= 6_000) {
            actOnStall("merged-position-stall");
            return;
          }
          if (
            retryPending &&
            wd.lastStallActionMs > 0 &&
            now - wd.lastStallActionMs >= 15_000
          ) {
            // 已重装续播过、位置还停着：计数累加，连续多次不
            // 恢复退回按段（actOnStall 里 count>=5 处理），不
            // 无限重装同一处。
            actOnStall("merged-stall-persists");
            return;
          }
        }
      }
      // 分段等段/分段恢复进行中由各自的重试循环负责；整档模
      // 式不被 waitingSeg/恢复进行中挡住（v4.7）。
      if (waitingSegRef.current !== null && !isMerged) return;
      if (switchRecoveryRef.current?.inFlight && !isMerged) return;
      // ③意图为真却暂停着（系统暂停/提前 ended 后没恢复上）。
      if (audio.paused) {
        if (wd.pausedSinceMs === null) {
          wd.pausedSinceMs = now;
          return;
        }
        if (now - wd.pausedSinceMs < 4_000) return;
        if (now - wd.lastPausedPlayTryMs < 10_000) return;
        wd.lastPausedPlayTryMs = now;
        wd.pausedSinceMs = null;
        freezeAudible();
        if (isMerged) {
          const url = mergedRef.current?.url;
          if (url) scheduleMergedPlayRetry(prog.videoId, url);
        } else if (
          loadedSegRef.current === currentSegRef.current &&
          audio.src &&
          !audio.src.startsWith("data:") &&
          !audio.ended &&
          !audio.error
        ) {
          // v4.9：当前段文件还装在播放器里、只是被系统暂停
          // （息屏/来电/音频路由变化），先在同一个文件上直接
          // 续播验证，不先走换源恢复——息屏换源正是停到亮屏
          // 才恢复的嫌疑。直接续播没出声再走完整恢复。
          recordStallEvent(
            "watchdog-segment-paused-play-first",
            `segment=${currentSegRef.current} est=${est}`,
          );
          void attemptPlayVerified(audio, prog.videoId).then(
            (result) => {
              if (programRef.current?.videoId !== prog.videoId) return;
              if (!wantPlayRef.current || result === "aborted") return;
              if (result === "playing") {
                setPlaying(true);
                setWaitingSeg(null);
                waitingSegRef.current = null;
                return;
              }
              recordStallEvent(
                `watchdog-segment-paused-${result}`,
                `segment=${currentSegRef.current}`,
              );
              recoverPlaybackRef.current?.({
                videoId: prog.videoId,
                segment: currentSegRef.current,
                positionSec: Math.max(
                  est,
                  positionRef.current,
                  estimatedPosition(),
                ),
              });
            },
          );
        } else {
          recoverPlaybackRef.current?.({
            videoId: prog.videoId,
            segment: currentSegRef.current,
            positionSec: est,
          });
        }
        return;
      }
      wd.pausedSinceMs = null;
      // ④缓冲太久且 currentTime 不前进：走恢复，不假死。整档
      // 已有重装续播在进行时不抢着退回按段，停滞计数在②里
      // 累加到上限自然退回。
      if (
        wd.waitingSinceMs !== null &&
        now - wd.waitingSinceMs > 10_000 &&
        now - wd.lastAdvanceMs > 10_000
      ) {
        const retry = mergedRetryRef.current;
        const retryPending =
          isMerged &&
          retry?.videoId === prog.videoId &&
          (retry.inFlight || retry.timer !== null);
        if (retryPending) return;
        wd.waitingSinceMs = null;
        freezeAudible();
        if (isMerged) {
          recordStallEvent("merged-waiting-stall", `est=${est}`);
          fallbackToSegments(
            est,
            "完整文件缓冲卡住了，先按段从当前位置接着播，稍后自动再确认完整文件…",
          );
        } else {
          recoverPlaybackRef.current?.({
            videoId: prog.videoId,
            segment: currentSegRef.current,
            positionSec: est,
          });
        }
      }
    }, 1_000);
    return () => clearInterval(timer);
  }, [
    activeAudio,
    attemptPlayVerified,
    audibleTotalSec,
    checkPendingMergedBoundary,
    ensureAudibleOutput,
    estimatedPosition,
    fallbackToSegments,
    freezeAudible,
    loadSegment,
    markHiddenSwitchRisk,
    nextFailureCount,
    recordStallEvent,
    resetClock,
    savePlaybackSession,
    scheduleMergedPlayRetry,
    setStatus,
  ]);

  // 亮屏回来强制重装续播验证（v4.8）：息屏期间做过换文件/
  // 重装/续播类动作、或输出曾被静音时，播放器可能时钟照走
  // 却没声音（JS 测不到真声音输出）。亮屏一回来就强制重装
  // 当前文件、从当前播放位置续播并带超时验证一次，把假播
  // 放清掉。用户已暂停（意图为假）绝不自动出声，标记作废；
  // 息屏期间没做过这类动作就不打扰、照常播。
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      // v5.0 亮屏先切本地文件：息屏时完整文件已备到手机但
      // 正在播云端流没打断（或云端流已停住），亮屏立刻一次
      // 切到本地文件从当前位置续播，之后息屏不靠网络；这也
      // 替代了下面的亮屏重装验证（切本地本身就是重装验证，
      // 走备用播放器预装，位置不跳 0）。本地还没备好就启动
      // 后台备文件（息屏时取文件可能被系统推迟/失败）。
      {
        const progNow = programRef.current;
        const mergedNow = mergedRef.current;
        if (
          progNow &&
          mergedNow?.videoId === progNow.videoId &&
          !mergedNow.local &&
          !mergedNow.partialThroughSec &&
          wantPlayRef.current
        ) {
          if (
            mergedLocalVideoIdRef.current === progNow.videoId &&
            mergedLocalUrlRef.current
          ) {
            const posNow = Math.min(
              Math.max(positionRef.current, estimatedPosition()),
              Math.max(0, progNow.durationSec - 0.5),
            );
            if (posNow < progNow.durationSec - 2.5) {
              hiddenSwitchRiskRef.current = null;
              recordStallEvent(
                "merged-local-visible-swap",
                `pos=${posNow}`,
              );
              setStatus(
                "完整文件已备到手机内存，正在切到内存文件接着播，息屏不靠网络…",
              );
              void startMergedRef.current?.(
                mergedLocalUrlRef.current,
                posNow,
                true,
                {
                  local: true,
                  statusMessage:
                    "已下载完成，正在播放手机内存里的完整文件，息屏不靠网络。",
                },
              );
              return;
            }
          } else {
            ensureMergedLocalWhole(progNow.videoId, mergedNow.url);
          }
        }
      }
      const risk = hiddenSwitchRiskRef.current;
      if (!risk) return;
      hiddenSwitchRiskRef.current = null;
      const prog = programRef.current;
      const audio = activeAudio();
      if (!prog || prog.videoId !== risk.videoId || !audio) return;
      if (!wantPlayRef.current) return;
      if (!audio.src || audio.src.startsWith("data:")) return;
      const pos = Math.min(
        Math.max(positionRef.current, estimatedPosition()),
        Math.max(0, prog.durationSec - 0.5),
      );
      if (pos >= prog.durationSec - 2.5) return;
      recordStallEvent(
        "visible-force-reload",
        `risk=${risk.kind} pos=${pos}`,
      );
      ensureAudibleOutput(audio);
      if (mergedRef.current?.videoId === prog.videoId) {
        // 整档/本地拼接连续文件：重装当前文件从当前位置续播
        // 验证，play() 带超时验证，挂住/假成功走退避重装不
        // 放弃。v4.9 重装走备用播放器预装切换：声音还在播就
        // 不冻结估算时钟、不停当前声音，备好一次切换过去，
        // 位置不跳 0%、不等一会儿才恢复；已经停住则从停下
        // 处续播，位置保持住不显示 0%。
        positionRef.current = pos;
        setPosition(pos);
        if (audio.paused) {
          resetClock(prog.videoId, pos);
          freezeAudible();
        }
        setStatus("亮屏回来正在自动验证续播，位置保持当前位置…");
        scheduleMergedPlayRetry(prog.videoId, mergedRef.current.url, {
          reload: true,
          reloadStatusMessage:
            "亮屏回来正在自动验证续播，位置保持当前位置…",
          statusMessage:
            mergedRef.current.partialThroughSec
              ? "正在播放手机内存拼接的连续声音，后面继续下载拼接…"
              : "已下载完成，正在播放完整文件。",
        });
        savePlaybackSession(true);
        return;
      }
      // 分段模式：重装当前段文件、定位到段内位置续播验证；
      // 验证失败走完整恢复（确认整档/重取段），不假死。
      const seg = prog.segments[currentSegRef.current];
      if (!seg || loadedSegRef.current !== currentSegRef.current) {
        recoverPlaybackRef.current?.({
          videoId: prog.videoId,
          segment: currentSegRef.current,
          positionSec: pos,
        });
        return;
      }
      // v4.9：当前段文件先预装进备用播放器定位备好再切换验
      // 证，声音还在播就不停当前声音、不冻结位置；已经停住
      // 从停下处续播，位置保持住不显示 0%。备用备不好才退
      // 回当前播放器 load() 重装。
      if (audio.paused) {
        freezeAudible();
        resetClock(prog.videoId, pos);
        setPlaying(false);
        setWaitingSeg(currentSegRef.current);
        waitingSegRef.current = currentSegRef.current;
      }
      positionRef.current = pos;
      setPosition(pos);
      setStatus("亮屏回来正在自动验证续播，位置保持当前位置…");
      savePlaybackSession(true);
      const src = audio.src;
      void (async () => {
        const prepared = await prepareStandbySwap(
          src,
          () =>
            Math.max(
              0,
              Math.min(
                Math.max(positionRef.current, estimatedPosition()) -
                  seg.startSec,
                seg.durationSec - 0.1,
              ),
            ),
          {
            expectedDurationSec: seg.durationSec,
            isStillValid: () =>
              programRef.current?.videoId === prog.videoId &&
              wantPlayRef.current,
          },
        );
        let el = audio;
        if (prepared && swapToPreparedStandby(prepared)) {
          el = prepared;
          recordStallEvent(
            "visible-segment-standby-swap",
            `risk=${risk.kind} pos=${pos}`,
          );
        } else {
          if (
            programRef.current?.videoId !== prog.videoId ||
            !wantPlayRef.current
          ) {
            if (waitingSegRef.current === currentSegRef.current) {
              setWaitingSeg(null);
              waitingSegRef.current = null;
            }
            setPlaying(false);
            return;
          }
          recordStallEvent(
            "visible-segment-standby-fallback",
            `risk=${risk.kind} pos=${pos}`,
          );
          await new Promise<void>((resolve) => {
            let done = false;
            const once = () => {
              if (done) return;
              done = true;
              resolve();
            };
            audio.addEventListener("loadedmetadata", once, {
              once: true,
            });
            audio.addEventListener("canplay", once, { once: true });
            try {
              audio.load();
            } catch {
              once();
            }
            setTimeout(once, 1_500);
          });
          if (
            programRef.current?.videoId !== prog.videoId ||
            !wantPlayRef.current
          ) {
            // 用户已暂停/换节目：不自动出声，清掉等待显示。
            if (waitingSegRef.current === currentSegRef.current) {
              setWaitingSeg(null);
              waitingSegRef.current = null;
            }
            setPlaying(false);
            return;
          }
          try {
            audio.currentTime = Math.max(
              0,
              Math.min(
                Math.max(positionRef.current, estimatedPosition()) -
                  seg.startSec,
                seg.durationSec - 0.1,
              ),
            );
          } catch {
            // 定位设不上先出声，timeupdate 会对齐显示位置
          }
        }
        ensureAudibleOutput(el);
        const result = await attemptPlayVerified(el, prog.videoId);
        if (programRef.current?.videoId !== prog.videoId) return;
        if (!wantPlayRef.current || result === "aborted") {
          if (waitingSegRef.current === currentSegRef.current) {
            setWaitingSeg(null);
            waitingSegRef.current = null;
          }
          setPlaying(false);
          return;
        }
        if (result === "playing") {
          setPlaying(true);
          setWaitingSeg(null);
          waitingSegRef.current = null;
          setStatus("");
          savePlaybackSession(true);
          // 备用播放器刚被验证切换用掉，重新备下一段（v4.9）。
          prefetchAhead(prog.videoId, currentSegRef.current);
          return;
        }
        recordStallEvent(
          `visible-reload-${result}`,
          `risk=${risk.kind} pos=${pos}`,
        );
        recoverPlaybackRef.current?.({
          videoId: prog.videoId,
          segment: currentSegRef.current,
          positionSec: Math.max(
            pos,
            positionRef.current,
            estimatedPosition(),
          ),
        });
      })();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () =>
      document.removeEventListener("visibilitychange", onVisibility);
  }, [
    activeAudio,
    attemptPlayVerified,
    ensureAudibleOutput,
    ensureMergedLocalWhole,
    estimatedPosition,
    freezeAudible,
    prefetchAhead,
    prepareStandbySwap,
    recordStallEvent,
    resetClock,
    savePlaybackSession,
    scheduleMergedPlayRetry,
    setStatus,
    swapToPreparedStandby,
  ]);

  // 自动补全建议：裸 ID / 各种链接形态补全为标准 watch 链接 + 最近链接
  const suggestions = useMemo(() => {
    const text = url.trim();
    const list: { label: string; sub: string; value: string }[] = [];
    const videoId = parseVideoId(text);
    if (videoId) {
      const canonical = `https://www.youtube.com/watch?v=${videoId}`;
      if (canonical !== text) {
        list.push({ label: canonical, sub: "补全为标准链接，点此确定", value: canonical });
      }
    } else if (/^[\w-]{4,10}$/.test(text)) {
      list.push({
        label: `https://www.youtube.com/watch?v=${text}…`,
        sub: "继续输入 11 位视频 ID，会自动补全",
        value: url,
      });
    }
    for (const r of recents) {
      if (r.url === text) continue;
      if (
        !text ||
        r.url.includes(text) ||
        r.title.includes(text) ||
        r.videoId.includes(text)
      ) {
        list.push({ label: r.title || r.url, sub: r.url, value: r.url });
      }
    }
    return list.slice(0, 6);
  }, [url, recents]);

  const onUrlChange = (value: string) => {
    // 输入满 11 位视频 ID 就自动补全成标准链接
    if (/^[\w-]{11}$/.test(value.trim())) {
      setUrl(`https://www.youtube.com/watch?v=${value.trim()}`);
      return;
    }
    setUrl(value);
  };

  const toggleSelected = useCallback(
    (
      setter: React.Dispatch<React.SetStateAction<Set<string>>>,
      videoId: string,
      checked: boolean,
    ) => {
      setter((prev) => {
        const next = new Set(prev);
        if (checked) next.add(videoId);
        else next.delete(videoId);
        return next;
      });
      setConfirmClear(false);
    },
    [],
  );

  const urlVideoId = parseVideoId(url);
  const urlIsChannel = !urlVideoId && isChannelLike(url);
  const shownPosition = dragValue ?? position;
  const readyCount = Math.min(readySet.size, segments.length || readySet.size);
  // 当前节目边播边下的云端队列进度（播放页标题行实时显示全部段
  // 下载到哪了，不再只看到预取的两三段）。
  const currentDownloadJob = program
    ? activeDownloadJobs.find((j) => j.videoId === program.videoId)
    : undefined;
  const playingOrWaiting = playing || waitingSeg !== null;
  const playbackStateText = playing
    ? mergedPlayingLocal
      ? "正在播放手机内存里的完整文件"
      : mergedMode
        ? "正在播放云端完整文件"
        : "正在播放"
    : waitingSeg !== null
      ? "正在取声音…"
      : "已暂停";
  // 封面显示（v5.3）：优先手机本地封面；云端封面只作亮屏首次
  // 显示的兜底（取到后随即存本地）。息屏渲染（位置更新/连播
  // 换档）没有本地封面就不设云端图地址，不发取封面请求。
  const coverSrc =
    captured?.url ??
    (localCover && program && localCover.videoId === program.videoId
      ? localCover.url
      : typeof document !== "undefined" &&
          document.visibilityState === "visible"
        ? (program?.coverUrl ?? "")
        : "");
  const selectedList = displayedPrograms.filter((p) =>
    selectedPrograms.has(p.videoId),
  );
  const allDisplayedSelected =
    displayedPrograms.length > 0 &&
    displayedPrograms.every((p) => selectedPrograms.has(p.videoId));
  // 频道文件夹的节目列表（v6.2）：和节目收藏分类同一套行/批量
  // 功能，数据来自频道节目接口；author 用显示名（下载建议路径/
  // zip 文件夹按显示名），星星收藏时作者记油管真名。
  const channelListPrograms: ListProgram[] = (
    channelProgramsQuery.data?.programs ?? []
  ).map((prog) => {
    const fav = favPrograms.find((f) => f.videoId === prog.videoId);
    return {
      videoId: prog.videoId,
      title: prog.title,
      author: selectedChannel?.name ?? "",
      authorId: selectedChannel?.channelId ?? "",
      durationSec: prog.durationSec,
      published: prog.published,
      categoryId: fav?.categoryId ?? 0,
      totalSegments: prog.totalSegments,
      cachedSegments: prog.cachedSegments,
      cachedBytes: prog.cachedBytes,
      hasMerged: prog.hasMerged,
      mergedUrl: prog.mergedUrl,
      isFavorite: prog.isFavorite,
      isLive: prog.isLive,
      folderSegments: selectedChannel?.name
        ? [sanitizeFileName(selectedChannel.name, "频道")]
        : [],
    };
  });
  const channelSelectedList = channelListPrograms.filter((p) =>
    selectedChannelPrograms.has(p.videoId),
  );
  // 音频文件空间管理：已选条目与已选大小（列表刷新后已不存在的
  // 勾选自动不算）。
  const selectedAudioItems = audioFileItems.filter((item) =>
    selectedAudioFiles.has(item.videoId),
  );
  const selectedAudioBytes = selectedAudioItems.reduce(
    (sum, item) => sum + item.audioBytes,
    0,
  );
  // 音频文件空间管理（云端，v5.0 做法）：只列云端缓存里的音频
  // 文件（整档/片段），手机内存副本不落盘、不在这里管。
  const cloudAudioItems = audioFileItems.filter(
    (item) => (item.cloudBytes ?? item.audioBytes) > 0,
  );
  const cloudAudioBytes = cloudAudioItems.reduce(
    (sum, item) => sum + (item.cloudBytes ?? item.audioBytes),
    0,
  );
  const cacheLimitMbView = settingsQuery.data?.cacheLimitMb ?? 3072;
  const programLimitView = settingsQuery.data?.programLimit ?? 300;

  /** 列表行右侧的按钮组（节目收藏清单和频道节目列表共用）：
   *  小三角在当前列表里直接播/暂停；灰色「预下载」按钮显示云端
   *  已下载百分比（100% 整档已拼好变绿，点它重新确认源节目有
   *  没有变化），把节目下进云端缓存并拼整档保留；「发聊天
   *  息屏听」让 Muse 把整档音频发到聊天、点附件息屏听
   *  （v5.7）；「下载到手机」一键把整档存到手机「文件」
   *  （v5.8，走系统保存面板选位置，建议路径按分类层级）。 */
  const renderPlayDownloadButtons = (
    target: {
      videoId: string;
      title: string;
      totalSegments: number;
      cachedSegments: number;
      durationSec?: number;
      published?: number;
      mergedUrl?: string;
      hasMerged?: boolean;
      author?: string;
      authorId?: string;
      categoryId?: number;
    },
    returnView: PlayerReturn,
  ) => {
    const isCurrent = program?.videoId === target.videoId;
    const fullyDownloaded =
      target.totalSegments > 0 &&
      target.cachedSegments >= target.totalSegments;
    const backgroundJob = activeDownloadJobs.find(
      (j) => j.videoId === target.videoId,
    );
    const isDownloadingThis =
      downloading?.videoId === target.videoId || Boolean(backgroundJob);
    // 预下载百分比：下载中用实时进度（清单数据刷新前也准），平时用
    // 已缓存段数/总段数；还没解析过（总段数未知、一段没下）是 0%。
    const predownloadPercent = backgroundJob
      ? backgroundJob.totalSegments > 0
        ? backgroundJob.percent
        : null
      : isDownloadingThis
        ? downloading && downloading.total > 0
          ? Math.round((downloading.done / downloading.total) * 100)
          : null
        : target.totalSegments > 0
        ? Math.round((target.cachedSegments / target.totalSegments) * 100)
        : target.cachedSegments > 0
          ? null
          : 0;
    const predownloadPercentText =
      predownloadPercent === null ? "…" : `${predownloadPercent}%`;
    return (
      <>
        <button
          type="button"
          aria-label={
            isCurrent && playingOrWaiting
              ? `暂停节目：${target.title}`
              : `在列表里播放节目：${target.title}`
          }
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
          style={{
            background: isCurrent ? "var(--accent)" : "var(--surface2)",
            color: isCurrent ? "var(--on-accent)" : "var(--text)",
          }}
          onClick={() => inlinePlay(target, returnView)}
        >
          {isCurrent && playingOrWaiting ? <PauseIcon size={20} /> : <PlayIcon size={20} />}
        </button>
        <button
          type="button"
          aria-label={
            fullyDownloaded
              ? `云端整档已拼好（100%），点它确认源节目有没有变化：${target.title}`
              : isDownloadingThis
                ? `正在预下载到云端缓存（已下载 ${predownloadPercentText}）：${target.title}`
                : `预下载节目到云端缓存（已下载 ${predownloadPercentText}）：${target.title}`
          }
          className="flex h-11 w-11 shrink-0 flex-col items-center justify-center gap-0 rounded-full disabled:opacity-60"
          style={{
            background: "var(--surface2)",
            color: fullyDownloaded ? "var(--ok)" : "var(--text)",
          }}
          disabled={Boolean(downloading) || Boolean(backgroundJob)}
          onClick={() => void downloadPrograms([target])}
        >
          <span className="text-sm leading-tight font-bold tabular-nums">
            {predownloadPercentText}
          </span>
          <span className="text-[10px] leading-none font-bold">预下载</span>
        </button>
        <button
          type="button"
          aria-label={
            chatAudioBusyId === target.videoId
              ? `正在把这档节目交给 Muse 发到聊天：${target.title}`
              : `发聊天息屏听：点一下自动把指令文字拷贝到剪贴板并在后台备好整档文件，退出听油管回 Muse 聊天室粘贴发送，Muse 把节目名和附件发到当前聊天，点附件息屏不断：${target.title}`
          }
          className="flex h-11 w-11 shrink-0 flex-col items-center justify-center gap-0 rounded-full disabled:opacity-60"
          style={{
            background: "var(--surface2)",
            color: "var(--accent)",
          }}
          disabled={chatAudioBusyId === target.videoId}
          onClick={() => void requestChatAudio(target)}
        >
          <span className="text-[10px] leading-tight font-bold">
            {chatAudioBusyId === target.videoId ? "发送中" : "发聊天"}
          </span>
          <span className="text-[10px] leading-none font-bold">息屏听</span>
        </button>
        <button
          type="button"
          aria-label={
            phoneDownloadBusy
              ? `正在准备下载到手机：${phoneDownloadBusy}`
              : `下载到本地，把整档音频存到手机文件，建议存到下载下面的听油管文件夹按分类层级放：${target.title}`
          }
          className="flex h-11 w-11 shrink-0 flex-col items-center justify-center gap-0 rounded-full disabled:opacity-60"
          style={{
            background: "var(--surface2)",
            color: "var(--text)",
          }}
          disabled={Boolean(phoneDownloadBusy)}
          onClick={() => void downloadOneToPhone(target)}
        >
          <span className="text-[10px] leading-tight font-bold">
            {phoneDownloadBusy ? "准备中" : "下载到"}
          </span>
          <span className="text-[10px] leading-none font-bold">本地</span>
        </button>
        <button
          type="button"
          aria-label={
            shareBusyId === target.videoId
              ? `正在把这档节目交给 Muse 做分享链接：${target.title}`
              : `做分享链接给亲友：点一下自动把指令文字拷贝到剪贴板并在后台备好整档文件，分享链接还没有生成，退出听油管回 Muse 聊天室粘贴发送，Muse 把备好的音频做成分享链接发回聊天，你再转给亲友点开听或下载：${target.title}`
          }
          className="flex h-11 w-11 shrink-0 flex-col items-center justify-center gap-0 rounded-full disabled:opacity-60"
          style={{
            background: "var(--surface2)",
            color: "var(--text)",
          }}
          disabled={shareBusyId === target.videoId}
          onClick={() => void requestShareLink(target)}
        >
          <span className="text-[10px] leading-tight font-bold">
            {shareBusyId === target.videoId ? "准备中" : "做分享"}
          </span>
          <span className="text-[10px] leading-none font-bold">链接</span>
        </button>
      </>
    );
  };

  const renderDownloadingPanel = () => {
    const backgroundJob = [...activeDownloadJobs].sort(
      (a, b) =>
        (a.kind === "playback" ? 0 : a.kind === "whole" ? 1 : 2) -
          (b.kind === "playback" ? 0 : b.kind === "whole" ? 1 : 2) ||
        a.id - b.id,
    )[0];
    const panel: DownloadState | null = downloading
      ? backgroundJob && backgroundJob.videoId === downloading.videoId
        ? {
            ...downloading,
            done: Math.max(downloading.done, backgroundJob.doneSegments),
            total: backgroundJob.totalSegments || downloading.total,
            note:
              backgroundJob.doneSegments > downloading.done
                ? backgroundJob.message || downloading.note
                : downloading.note,
          }
        : downloading
      : backgroundJob
        ? {
            videoId: backgroundJob.videoId,
            title: backgroundJob.title,
            done: backgroundJob.doneSegments,
            total: backgroundJob.totalSegments,
            programIndex: 0,
            programTotal: activeDownloadJobs.length,
            phase: backgroundJob.totalSegments > 0 ? "downloading" : "resolving",
            note:
              backgroundJob.message ||
              "云端正在后台下载，关掉这个空间也会继续…",
          }
        : null;
    if (!panel) return null;
    return (
      <div className="mt-2 rounded-[10px] bg-[var(--bg)] p-3">
        <p role="status" className="text-sm leading-snug">
          {backgroundJob?.kind === "playback" &&
          backgroundJob.videoId === panel.videoId
            ? "预下载到云端缓存（云端下载全部片段拼成整档）"
            : "云端后台预下载"}
          第 {panel.programIndex + 1}/{panel.programTotal} 档「
          {panel.title}」
          {panel.phase === "resolving"
            ? "，正在解析节目…"
            : `，已下载 ${panel.done}/${panel.total} 段（${
                panel.total > 0
                  ? Math.round((panel.done / panel.total) * 100)
                  : 0
              }%）`}
        </p>
        {panel.note && (
          <p role="status" className="mt-1 text-sm leading-snug text-[var(--dim)]">
            {panel.note}
          </p>
        )}
        <div
          className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--surface2)]"
          role="progressbar"
          aria-label="预下载进度"
          aria-valuemin={0}
          aria-valuemax={panel.total || 1}
          aria-valuenow={panel.done}
        >
          <div
            className="h-full bg-[var(--accent)] transition-all"
            style={{
              width: `${
                panel.total > 0
                  ? Math.round((panel.done / panel.total) * 100)
                  : 5
              }%`,
            }}
          />
        </div>
        <button
          type="button"
          className="mt-2 rounded-[10px] bg-[var(--surface2)] px-3 py-2 text-sm font-semibold"
          onClick={() => {
            downloadCancelRef.current = true;
            setListNote("正在停止预下载（云端后台任务一起停），已下载好的段保留，下次重点预下载会接着下。");
            void api
              .cancelBackgroundDownload({
                videoIds:
                  downloadTargetsRef.current.length > 0
                    ? downloadTargetsRef.current
                    : [panel.videoId],
              })
              .then(() => {
                setDownloading(null);
                refreshLibrary();
              })
              .catch(() => undefined);
          }}
        >
          停止预下载
        </button>
      </div>
    );
  };

  /** 节目清单的一行（节目收藏分类、频道文件夹、最近播放共用，
   *  样式和功能一致，v6.2 频道当分类处理）：分类/频道带勾选框
   *  （批量操作用），最近播放不带、副标题写最近播放时间；点名称
   *  进播放界面，小三角在清单里直接播，灰色「预下载」按钮显示
   *  云端已下载百分比，每行还有「发聊天息屏听」「下载到本地」，
   *  星星按真实收藏状态显示（已收藏实心橙色、没收藏空心灰色，
   *  点它收藏/取消）。 */
  const renderProgramRow = (
    fav: ListProgram,
    source: "programs" | "recent" | "channel" = "programs",
  ) => {
    const isCurrent = program?.videoId === fav.videoId;
    const fullyDownloaded =
      fav.totalSegments > 0 && fav.cachedSegments >= fav.totalSegments;
    const partlyDownloaded = fav.cachedSegments > 0 && !fullyDownloaded;
    const isFavorite =
      source === "programs" ? true : Boolean(fav.isFavorite);
    const returnView: PlayerReturn =
      source === "recent"
        ? "recent"
        : source === "channel"
          ? "channel"
          : "programs";
    return (
      <li
        key={fav.videoId}
        className="rounded-[var(--radius)] bg-[var(--surface)] p-2 pl-3"
        style={
          isCurrent
            ? { outline: "2px solid var(--accent)", outlineOffset: "-2px" }
            : undefined
        }
      >
       <div className="flex flex-col">
       <div className="flex items-center gap-1">
        {source !== "recent" && (
          <input
            type="checkbox"
            aria-label={`选择节目：${fav.title}`}
            className="h-6 w-6 shrink-0"
            style={{ accentColor: "var(--accent)" }}
            checked={
              source === "channel"
                ? selectedChannelPrograms.has(fav.videoId)
                : selectedPrograms.has(fav.videoId)
            }
            onChange={(e) =>
              toggleSelected(
                source === "channel"
                  ? setSelectedChannelPrograms
                  : setSelectedPrograms,
                fav.videoId,
                e.target.checked,
              )
            }
          />
        )}
        <button
          type="button"
          aria-label={`打开播放界面播放节目：${fav.title}`}
          className="min-w-0 flex-1 px-1 py-1 text-left"
          onClick={() =>
            source === "channel"
              ? openPlayer(fav.videoId, "channel", {
                  title: fav.title,
                  durationSec: fav.durationSec,
                  published: fav.published,
                })
              : openPlayer(fav.videoId, returnView)
          }
        >
          <span className="line-clamp-2 text-base leading-snug font-semibold">
            {fav.title}
          </span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]">
            {isCurrent
              ? `${playbackStateText} ${fmt(position)} / ${fmt(duration)}${queueInfo ? ` · 连续播放第 ${queueInfo.index + 1}/${queueInfo.total} 档` : ""}`
              : [
                  source === "recent" && fav.playedAtMs
                    ? `${fmtPlayedAt(fav.playedAtMs)} 播放`
                    : "",
                  source === "channel" ? "" : fav.author,
                  fmtDate(fav.published),
                  fav.isLive
                    ? "直播中"
                    : fav.durationSec
                      ? fmt(fav.durationSec)
                      : "",
                  source === "channel" && fav.isFavorite
                    ? "已在节目收藏"
                    : "",
                  fav.hasMerged
                    ? `整档已拼好 ${fmtBytes(fav.cachedBytes)} · 点播放直接播完整文件`
                    : fullyDownloaded
                      ? "云端片段已下齐，播放时拼成完整文件"
                    : partlyDownloaded
                            ? `云端已下载 ${fav.cachedSegments}/${fav.totalSegments} 段`
                            : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </span>
          {fav.aiReason && (
            <span className="mt-0.5 block text-sm leading-snug text-[var(--dim)]">
              AI推荐
              {fav.aiAddedAtMs ? `（${fmtDayLabel(fav.aiAddedAtMs)}添加）` : ""}：
              {fav.aiReason}
            </span>
          )}
        </button>
        <button
          type="button"
          aria-label={
            isFavorite
              ? `取消收藏节目：${fav.title}`
              : `收藏节目：${fav.title}`
          }
          className="flex h-11 w-10 shrink-0 items-center justify-center rounded-[10px] disabled:opacity-50"
          style={{
            color: isFavorite ? "var(--accent)" : "var(--dim)",
          }}
          disabled={toggleFavProgram.isPending}
          onClick={() =>
            toggleFavProgram.mutate({
              videoId: fav.videoId,
              title: fav.title,
              // 频道行收藏时作者记油管真名，不记改过的显示名。
              author:
                source === "channel"
                  ? (selectedChannel?.trueName ?? fav.author)
                  : fav.author,
              authorId: fav.authorId,
              durationSec: fav.durationSec,
              published: fav.published,
            })
          }
        >
          <StarIcon filled={isFavorite} />
        </button>
       </div>
       <div className="flex items-center justify-end gap-1.5 pr-1 pb-1">
        {renderPlayDownloadButtons(fav, returnView)}
       </div>
       </div>
      </li>
    );
  };

  /** 统一/打包下载到手机按钮（v5.8，放在批量工具栏上方；
   *  v6.2 节目收藏分类和频道文件夹共用同一套）：勾选了节目就
   *  是「统一下载到手机」——只勾选 1 档直接存 .m4a 音频文件，
   *  勾选多档统一打包 zip；没勾选时打包整个当前分类（含子分
   *  类）/整个频道列表，在节目收藏最外层没勾选则打包全部收
   *  藏。zip 内按分类层级（频道按频道显示名）建文件夹。整包
   *  档数多，先点一次确认、再点一次才开始。 */
  const renderPackButton = (
    opts: {
      selected: ListProgram[];
      wholeTargets: ListProgram[];
      wholeLabel: string;
      wholeZipBase: string;
      confirmKey: string;
      includeCategoryIds: number[];
    } = (() => {
      const subtreeIds =
        categoryView !== null ? categorySubtreeIds(categoryView) : [];
      const wholeTargets =
        categoryView !== null
          ? favPrograms.filter((p) => subtreeIds.includes(p.categoryId))
          : favPrograms;
      return {
        selected: selectedList,
        wholeTargets,
        wholeLabel:
          categoryView !== null
            ? `整个「${currentCategory?.name ?? "分类"}」分类（含子分类）`
            : "全部收藏节目",
        wholeZipBase:
          categoryView !== null
            ? sanitizeFileName(currentCategory?.name ?? "分类", "分类")
            : "全部收藏",
        confirmKey:
          categoryView !== null
            ? `cat:${categoryView}:${wholeTargets.length}`
            : `all:${wholeTargets.length}`,
        includeCategoryIds:
          categoryView !== null ? subtreeIds : categories.map((c) => c.id),
      };
    })(),
  ) => {
    const selected = opts.selected;
    const targets = selected.length > 0 ? selected : opts.wholeTargets;
    const dateText = (() => {
      const d = new Date();
      return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    })();
    const label =
      selected.length > 0
        ? `选中的 ${selected.length} 档节目`
        : opts.wholeLabel;
    const zipName =
      selected.length > 0
        ? `听油管-选中节目-${dateText}.zip`
        : `听油管-${opts.wholeZipBase}-${dateText}.zip`;
    const confirmKey = selected.length > 0 ? "" : opts.confirmKey;
    const needsConfirm = Boolean(confirmKey) && confirmPackKey !== confirmKey;
    const singleTarget = targets.length === 1 ? targets[0] : undefined;
    return (
      <button
        type="button"
        aria-label={
          phoneDownloadBusy
            ? `正在打包下载到手机：${phoneDownloadBusy}`
            : selected.length === 1
              ? `统一下载到手机，只勾选了 1 档，直接存成 m4a 音频文件下载到你指定的手机本地路径，底部面板显示进度，保存面板里选位置`
              : selected.length > 1
                ? `统一下载到手机，把勾选的 ${selected.length} 档节目统一打包成 zip 下载到你指定的手机本地路径，已拼好的先取到手机、没拼好的同时云端预下载拼接，底部面板显示进度，zip 不能直接播放要先解压，保存面板里选位置`
                : `打包下载到手机，把${label}打成 zip，zip 里按听油管分类层级建文件夹，存到手机文件解压得到一整套听油管目录`
        }
        className="flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[10px] bg-[var(--accent)] px-2 py-2 text-center text-sm leading-snug font-bold text-[var(--on-accent)] disabled:opacity-40"
        disabled={targets.length === 0 || Boolean(phoneDownloadBusy)}
        onClick={() => {
          if (needsConfirm) {
            setConfirmPackKey(confirmKey);
            setListNote(
              singleTarget
                ? `再点一次「打包下载到手机」，就把${label}（共 1 档）直接存成 .m4a 音频文件下载到手机，建议存到「文件 > 下载 > 听油管」下面。`
                : `再点一次「打包下载到手机」，就把${label}（共 ${targets.length} 档）打成 zip 下载到手机：已拼好的先取到手机、没拼好的同时云端预下载拼接（两条线并行，底部面板显示正在下哪一档和总进度），zip 里按分类层级建文件夹（听油管/分类/子分类/节目.m4a），建议存到「文件 > 下载」；zip 不能直接播放，存好后在「文件」里点它解压，解压后就是一整套听油管目录，点里面的 .m4a 播。`,
            );
            return;
          }
          setConfirmPackKey("");
          if (singleTarget) {
            // 单选/只有 1 档：直接存 .m4a，不打 zip。
            void downloadOneToPhone(singleTarget);
            return;
          }
          void packProgramsToPhone(targets, {
            label,
            zipName,
            includeCategoryIds: selected.length > 0 ? [] : opts.includeCategoryIds,
          });
        }}
      >
        <FileDownIcon size={18} />
        {phoneDownloadBusy
          ? "正在打包下载到手机…"
          : selected.length > 0
            ? `统一下载到手机（已勾选 ${selected.length} 档${selected.length === 1 ? "，存 m4a" : "，打包 zip"}）`
            : confirmKey && !needsConfirm
              ? `再点一次打包下载到手机（${label}，共 ${targets.length} 档）`
              : `打包下载到手机（${label}，共 ${targets.length} 档，zip 按分类文件夹）`}
      </button>
    );
  };

  /** 统一发聊天息屏听按钮（v6.0，与统一下载并排在批量工具
   *  栏上方；v6.2 分类和频道文件夹共用）：勾选（单选/多选/
   *  全选）后点它，选中节目按列表顺序逐档发到当前聊天室，每档
   *  先节目名、再音频附件，不拼大文件；没勾选时不可点。 */
  const renderChatBatchButton = (
    selected: ListProgram[] = selectedList,
  ) => {
    const busy = chatAudioBusyId === "__batch__";
    return (
      <button
        type="button"
        aria-label={
          busy
            ? "正在把选中的节目交给 Muse 发到聊天"
            : selected.length > 0
              ? `统一发聊天息屏听：点一下自动把写清勾选 ${selected.length} 档节目名的指令文字拷贝到剪贴板并在后台按顺序备好文件，退出听油管回 Muse 聊天室粘贴发送，Muse 逐档先发节目名、再发音频附件到当前聊天，不拼大文件，点附件息屏听`
              : "统一发聊天息屏听，先勾选节目再点：点一下自动拷贝指令并备文件，回聊天室粘贴发出"
        }
        className="flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[10px] bg-[var(--surface)] px-2 py-2 text-center text-sm leading-snug font-bold text-[var(--text)] outline outline-2 outline-[var(--accent)] disabled:opacity-40"
        disabled={selected.length === 0 || busy}
        onClick={() => void requestChatAudioBatch(selected)}
      >
        <SendIcon size={18} />
        {busy
          ? "正在拷贝指令、备文件…"
          : selected.length > 0
            ? `统一发聊天息屏听（已勾选 ${selected.length} 档）`
            : "统一发聊天息屏听（先勾选）"}
      </button>
    );
  };

  /** 批量工具栏上方的整行：统一下载到手机 + 统一发聊天息屏听并排。
   *  不传参数是节目收藏分类那套；频道文件夹传自己的勾选/整表。 */
  const renderTopBatchButtons = (opts?: {
    selected: ListProgram[];
    wholeTargets: ListProgram[];
    wholeLabel: string;
    wholeZipBase: string;
    confirmKey: string;
    includeCategoryIds: number[];
  }) => (
    <>
      <div className="mt-2 flex items-stretch gap-2">
        {renderPackButton(opts)}
        {renderChatBatchButton(opts?.selected)}
      </div>
      <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
        提示：点「发聊天息屏听」只是自动拷贝指令、后台备文件，还没有发到聊天；要退出听油管回聊天窗口粘贴发送，Muse
        才会发节目名和附件。
      </p>
    </>
  );

  /** 下载到手机的底部进度面板（v5.8，v6.1 明明白白显示进
   *  度）：总进度百分比+进度条、已取到手机多少档/多少字节、
   *  两条线各在下哪一档（正在取到手机的/同时云端预下载拼
   *  接的）和逐档状态列表；打 zip、等保存面板、保存完成也
   *  都在这里提示（保存那一步系统不给网页进度，如实写状态，
   *  面板返回后提示完成）。文件备好但系统保存面板没弹出来
   *  时，留「选保存位置」按钮原地再点，不用重新准备。 */
  const renderPhoneSavePanel = () => {
    const progress = phoneDownloadProgress;
    if (!phoneSaveReady && !phoneDownloadBusy && !progress) return null;
    const itemStatusText = (item: PhoneDownloadItemProgress): string => {
      switch (item.status) {
        case "fetched":
          return `已取到手机 ${fmtBytes(item.bytes)} ✓`;
        case "packaging":
          return "正在封装成标准 .m4a…";
        case "fetching":
          return `正在取到手机 ${fmtBytes(item.bytes)}${item.totalBytes ? ` / ${fmtBytes(item.totalBytes)}` : ""}${item.percent !== null ? `（${item.percent}%）` : ""}`;
        case "mergedReady":
          return `整档已拼好，等着取到手机${item.totalBytes ? `（${fmtBytes(item.totalBytes)}）` : ""}`;
        case "cloud":
          return `云端预下载拼接中${item.totalSegments > 0 ? ` ${item.doneSegments}/${item.totalSegments} 段` : ""}${item.percent !== null ? `（${item.percent}%）` : ""}`;
        case "waitingCloud":
          return `云端排队预下载拼接${item.percent !== null && item.percent > 0 ? `（已下 ${item.percent}%）` : ""}`;
        case "failed":
          return "这次没取到";
      }
    };
    const donePhase =
      progress &&
      (progress.phase === "saved" ||
        progress.phase === "started" ||
        progress.phase === "cancelled" ||
        progress.phase === "failed");
    return (
      <div
        className="fixed inset-x-0 bottom-0 z-[46]"
        style={{ marginBottom: showNowPlaying ? 88 : 0 }}
      >
        <div className="mx-auto w-full max-w-2xl px-4 pb-safe">
          <div className="mb-2 rounded-[var(--radius)] bg-[var(--surface)] p-3 shadow-lg outline outline-1 outline-[var(--border)]">
            {progress ? (
              <>
                <div className="flex items-baseline gap-2">
                  <p className="min-w-0 flex-1 truncate text-base font-bold">
                    下载到手机：{progress.label}
                  </p>
                  <p
                    className="shrink-0 text-xl font-bold tabular-nums"
                    aria-label={`总进度 ${progress.percent}%`}
                  >
                    {progress.percent}%
                  </p>
                </div>
                <div
                  role="progressbar"
                  aria-label="下载到手机总进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progress.percent}
                  className="mt-1.5 h-3 overflow-hidden rounded-full bg-[var(--surface2)]"
                >
                  <div
                    className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
                    style={{ width: `${progress.percent}%` }}
                  />
                </div>
                {progress.totalCount > 0 && (
                  <p className="mt-1.5 text-sm leading-snug text-[var(--dim)] tabular-nums">
                    已取到手机 {progress.fetchedCount}/{progress.totalCount}{" "}
                    档 · 已取 {fmtBytes(progress.fetchedBytes)}
                    {progress.knownTotalBytes > progress.fetchedBytes
                      ? ` / 已知总大小 ${fmtBytes(progress.knownTotalBytes)}`
                      : ""}
                    {progress.currentFetchTitle
                      ? ` · 正在取「${progress.currentFetchTitle}」`
                      : ""}
                    {progress.cloudTitle
                      ? ` · 云端正在预下载拼接「${progress.cloudTitle}」`
                      : ""}
                  </p>
                )}
                <p role="status" className="mt-1 text-base leading-snug">
                  {progress.message}
                </p>
                {progress.items.length > 1 && (
                  <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto pr-1">
                    {progress.items.map((item) => (
                      <li
                        key={item.videoId}
                        className="flex items-baseline gap-2 text-sm leading-snug"
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {item.title}
                        </span>
                        <span
                          className={`shrink-0 tabular-nums ${
                            item.status === "fetched"
                              ? "font-semibold text-[var(--ok)]"
                              : item.status === "failed"
                                ? "font-semibold text-[var(--bad)]"
                                : "text-[var(--dim)]"
                          }`}
                        >
                          {itemStatusText(item)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <p role="status" className="text-base leading-snug">
                正在准备下载到手机：{phoneDownloadBusy}…
              </p>
            )}
            {phoneSaveReady ? (
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  aria-label="选保存位置保存到手机，弹出系统保存面板"
                  className="flex h-11 flex-1 items-center justify-center rounded-[10px] bg-[var(--accent)] px-2 text-base font-bold text-[var(--on-accent)]"
                  onClick={() =>
                    void savePreparedToPhone(
                      phoneSaveReady.file,
                      phoneSaveReady.suggestedPath,
                      phoneSaveReady.isZip,
                    )
                  }
                >
                  选保存位置保存到手机
                </button>
                <button
                  type="button"
                  aria-label="不保存这个文件了"
                  className="h-11 shrink-0 rounded-[10px] bg-[var(--surface2)] px-3 text-base font-semibold"
                  onClick={() => {
                    setPhoneSaveReady(null);
                    setPhoneDownloadProgress(null);
                  }}
                >
                  不存了
                </button>
              </div>
            ) : phoneDownloadBusy ? (
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  aria-label="取消下载到手机"
                  className="h-11 shrink-0 rounded-[10px] bg-[var(--surface2)] px-4 text-base font-semibold"
                  onClick={() => {
                    phoneDownloadCancelRef.current = true;
                    phoneDownloadAbortRef.current?.abort();
                    chatAudioNote("正在取消下载到手机…");
                  }}
                >
                  取消下载
                </button>
              </div>
            ) : donePhase ? (
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  aria-label="知道了，关掉下载进度提示"
                  className="h-11 shrink-0 rounded-[10px] bg-[var(--accent)] px-4 text-base font-bold text-[var(--on-accent)]"
                  onClick={() => setPhoneDownloadProgress(null)}
                >
                  知道了
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  /** 「移动节目」面板（节目收藏分类）：把勾选的节目移到某个
   *  分类。分类上方五个按钮里的「移动节目」和工具栏「移到
   *  分类」都打开它。 */
  const renderMoveProgramsPanel = () => {
    if (!showMovePanel || selectedList.length === 0) return null;
    return (
      <div id="move-programs-panel" className="mt-2 rounded-[10px] bg-[var(--bg)] p-3">
        <p className="text-sm text-[var(--dim)]">
          把选中的 {selectedList.length} 档节目移到：
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {categoryView !== null && (
            <button
              type="button"
              aria-label="把选中的节目移到节目收藏最外层（未分类）"
              className="rounded-[10px] bg-[var(--surface2)] px-3 py-2 text-base font-semibold disabled:opacity-50"
              disabled={movePrograms.isPending}
              onClick={() =>
                movePrograms.mutate({
                  videoIds: selectedList.map((p) => p.videoId),
                  categoryId: 0,
                })
              }
            >
              节目收藏最外层（未分类）
            </button>
          )}
          {categories
            .filter((c) => c.id !== categoryView)
            .map((c) => (
              <button
                key={c.id}
                type="button"
                aria-label={`移到分类：${categoryPath(c.id)}`}
                className="flex items-center gap-1.5 rounded-[10px] bg-[var(--surface2)] px-3 py-2 text-base font-semibold disabled:opacity-50"
                disabled={movePrograms.isPending}
                onClick={() =>
                  movePrograms.mutate({
                    videoIds: selectedList.map((p) => p.videoId),
                    categoryId: c.id,
                  })
                }
              >
                <FolderIcon size={16} />
                {categoryPath(c.id)}
              </button>
            ))}
          {categories.filter((c) => c.id !== categoryView).length === 0 &&
            categoryView === null && (
              <p className="text-base text-[var(--dim)]">
                还没有分类。先点上面的「新建分类」建一个文件夹，再把节目移进去。
              </p>
            )}
        </div>
      </div>
    );
  };

  /** 「移动节目」面板（频道文件夹）：把勾选的频道节目移到某个
   *  分类——还没收藏的会同时加入节目收藏，已经收藏的移过去。
   *  频道上方四个按钮里的「移动节目」和工具栏「移到分类」
   *  都打开它。 */
  const renderChannelMoveProgramsPanel = () => {
    if (!showAddChooser || channelSelectedList.length === 0 || !selectedChannel)
      return null;
    const chosen = channelSelectedList;
    const toPrograms = (categoryId: number, createCategoryName?: string) =>
      addProgramsToFavorites.mutate({
        programs: chosen.map((prog) => ({
          videoId: prog.videoId,
          title: prog.title,
          author: selectedChannel.trueName ?? selectedChannel.name,
          authorId: selectedChannel.channelId,
          durationSec: prog.durationSec,
          published: prog.published,
        })),
        categoryId,
        createCategoryName,
      });
    return (
      <div id="move-programs-panel" className="mt-2 rounded-[10px] bg-[var(--bg)] p-3">
        <p className="text-base font-semibold">
          把选中的 {chosen.length} 档节目移到哪个文件夹？
          <span className="block text-sm font-normal text-[var(--dim)]">
            还没收藏的会同时加入节目收藏，已经收藏的移过去，不会留两份。
          </span>
        </p>
        <div className="mt-2 space-y-2">
          <button
            type="button"
            aria-label={`以频道名称「${selectedChannel.name}」新建文件夹并把选中的节目移进去`}
            className="flex w-full items-center gap-2 rounded-[10px] bg-[var(--accent)] px-3 py-3 text-left text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
            disabled={addProgramsToFavorites.isPending}
            onClick={() => toPrograms(0, selectedChannel.name)}
          >
            <FolderIcon size={20} />
            以频道名称「{selectedChannel.name}」新建文件夹放进去
          </button>
          {categories.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-label={`移到分类：${categoryPath(c.id)}`}
              className="flex w-full items-center gap-2 rounded-[10px] bg-[var(--surface2)] px-3 py-3 text-left text-base font-semibold disabled:opacity-50"
              disabled={addProgramsToFavorites.isPending}
              onClick={() => toPrograms(c.id)}
            >
              <FolderIcon size={20} />
              <span className="min-w-0 flex-1">{categoryPath(c.id)}</span>
              <span className="shrink-0 text-sm text-[var(--dim)]">
                {c.count} 档
              </span>
            </button>
          ))}
          <button
            type="button"
            aria-label="移到节目收藏未分类"
            className="flex w-full items-center gap-2 rounded-[10px] bg-[var(--surface2)] px-3 py-3 text-left text-base font-semibold disabled:opacity-50"
            disabled={addProgramsToFavorites.isPending}
            onClick={() => toPrograms(0)}
          >
            <StarIcon filled={false} />
            不分类，直接放节目收藏外层
          </button>
          <button
            type="button"
            className="w-full rounded-[10px] px-3 py-2 text-base text-[var(--dim)]"
            onClick={() => setShowAddChooser(false)}
          >
            先不移动，收起
          </button>
        </div>
        {categories.length === 0 && (
          <p className="mt-2 text-sm text-[var(--dim)]">
            还没有节目分类：可以用频道名称新建一个文件夹，或者先不分类直接放节目收藏外层。
          </p>
        )}
      </div>
    );
  };

  /** 节目清单顶上的批量工具栏（节目收藏分类和频道文件夹共用，
   *  v6.2 同一套功能）：全选、连续播放、预下载、清已下载、移
   *  到分类。统一下载/统一发聊天在工具栏上方整行。 */
  const renderProgramToolbar = (
    list: ListProgram[],
    opts: {
      selectedSet: Set<string>;
      setSelectedSet: (next: Set<string>) => void;
      selected: ListProgram[];
      returnView: PlayerReturn;
      movePanelOpen: boolean;
      onToggleMovePanel: () => void;
      movePanel: ReactNode;
      selectAllId: string;
      selectAllLabel: string;
    } = {
      selectedSet: selectedPrograms,
      setSelectedSet: setSelectedPrograms,
      selected: selectedList,
      returnView: "programs",
      movePanelOpen: showMovePanel,
      onToggleMovePanel: () => setShowMovePanel((v) => !v),
      movePanel: renderMoveProgramsPanel(),
      selectAllId: "select-all-programs",
      selectAllLabel: "全选当前清单的节目",
    },
  ) => {
    const allSelected =
      list.length > 0 && list.every((p) => opts.selectedSet.has(p.videoId));
    return (
      <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-3">
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            id={opts.selectAllId}
            aria-label={opts.selectAllLabel}
            className="h-6 w-6 shrink-0"
            style={{ accentColor: "var(--accent)" }}
            checked={allSelected}
            onChange={(e) => {
              setConfirmClear(false);
              opts.setSelectedSet(
                e.target.checked
                  ? new Set(list.map((p) => p.videoId))
                  : new Set(),
              );
            }}
          />
          <label htmlFor={opts.selectAllId} className="text-base font-semibold">
            全选
          </label>
          <span className="text-sm text-[var(--dim)] tabular-nums">
            已选 {opts.selected.length} / {list.length} 档
          </span>
          {queueInfo && (
            <span className="ml-auto text-sm font-semibold text-[var(--accent)]">
              连续播放 {queueInfo.index + 1}/{queueInfo.total}
            </span>
          )}
        </div>
        <div className="mt-2 grid grid-cols-4 gap-2">
          <button
            type="button"
            aria-label="连续播放选中的节目"
            className="flex flex-col items-center gap-0.5 rounded-[10px] bg-[var(--surface2)] px-1 py-2 text-sm font-semibold disabled:opacity-40"
            disabled={opts.selected.length === 0}
            onClick={() =>
              playSelected(list, opts.selectedSet, opts.returnView)
            }
          >
            <PlayIcon size={20} />
            连续播放
          </button>
          <button
            type="button"
            aria-label="预下载选中的节目到云端缓存"
            className="flex flex-col items-center gap-0.5 rounded-[10px] bg-[var(--surface2)] px-1 py-2 text-sm font-semibold disabled:opacity-40"
            disabled={opts.selected.length === 0 || Boolean(downloading)}
            onClick={() => void downloadPrograms(opts.selected)}
          >
            <DownloadIcon size={20} />
            预下载
          </button>
          <button
            type="button"
            aria-label={
              confirmClear
                ? "确认清除选中节目的已下载内容"
                : "清除选中节目的已下载内容，释放空间"
            }
            className="flex flex-col items-center gap-0.5 rounded-[10px] px-1 py-2 text-sm font-semibold disabled:opacity-40"
            style={{
              background: confirmClear ? "var(--bad)" : "var(--surface2)",
              color: confirmClear ? "#fff" : "var(--text)",
            }}
            disabled={opts.selected.length === 0 || clearCache.isPending}
            onClick={() => {
              if (!confirmClear) {
                setConfirmClear(true);
                setListNote(
                  `再点一次「确认清除」，就把选中的 ${opts.selected.length} 档节目的云端整档/片段清掉释放空间；收藏还在，再听时重新下载。`,
                );
                return;
              }
              clearCache.mutate(opts.selected.map((p) => p.videoId));
            }}
          >
            <TrashIcon size={20} />
            {confirmClear ? "确认清除" : "清已下载"}
          </button>
          <button
            type="button"
            aria-label="把选中的节目移到分类"
            aria-expanded={opts.movePanelOpen}
            className="flex flex-col items-center gap-0.5 rounded-[10px] bg-[var(--surface2)] px-1 py-2 text-sm font-semibold disabled:opacity-40"
            disabled={
              opts.selected.length === 0 ||
              movePrograms.isPending ||
              addProgramsToFavorites.isPending
            }
            onClick={opts.onToggleMovePanel}
          >
            <FolderIcon size={20} />
            移到分类
          </button>
        </div>
        {opts.movePanel}
        {renderDownloadingPanel()}
      </div>
    );
  };

  /** 文件夹上方一排按钮（v6.3，用户定）：分类和频道不是完全
   *  通用的模块——节目收藏分类上方五个按钮，顺序固定：分类
   *  改名、移动分类、移动节目、删除分类、删除节目（删除当前
   *  勾选的节目，连服务端整档一起删）；频道上方四个按钮：
   *  频道改名、移动分类、移动节目、删除分类，没有「删除
   *  节目」，因为频道节目是刷出来的、不是记录在服务器上的
   *  内容。两边同一样式，移动节目都针对已勾选的节目。 */
  const renderFolderActionButtons = (opts: {
    renameLabel: string;
    renameOpen: boolean;
    onRename: () => void;
    moveOpen: boolean;
    onMove: () => void;
    deleteConfirm: boolean;
    deletePending: boolean;
    onDelete: () => void;
    moveProgramsOpen: boolean;
    onMovePrograms: () => void;
    /** 只有节目收藏分类有「删除节目」；频道不传这个。 */
    deletePrograms?: {
      confirm: boolean;
      pending: boolean;
      onDelete: () => void;
    };
    /** AI推荐开启时改名/移动分类/删除分类不可用，说明写在
     *  aria-label 里；移动节目、删除节目照常能用。 */
    folderLocked?: boolean;
  }) => (
    <div
      className={`mt-3 grid gap-2 ${opts.deletePrograms ? "grid-cols-5" : "grid-cols-4"}`}
    >
      <button
        type="button"
        aria-expanded={opts.renameOpen}
        aria-label={
          opts.folderLocked
            ? `${opts.renameLabel}（AI推荐开启时不能改，先在设置里关掉允许 AI 推荐）`
            : opts.renameLabel
        }
        className="rounded-[10px] bg-[var(--surface)] px-1 py-2.5 text-[15px] font-semibold whitespace-nowrap disabled:opacity-40"
        disabled={opts.folderLocked}
        onClick={opts.onRename}
      >
        {opts.renameLabel}
      </button>
      <button
        type="button"
        aria-expanded={opts.moveOpen}
        aria-label={
          opts.folderLocked
            ? "移动分类（AI推荐开启时不能移动，先在设置里关掉允许 AI 推荐）"
            : "移动分类，把当前文件夹移到其他分类下面"
        }
        className="rounded-[10px] bg-[var(--surface)] px-1 py-2.5 text-[15px] font-semibold whitespace-nowrap disabled:opacity-40"
        disabled={opts.folderLocked}
        onClick={opts.onMove}
      >
        移动分类
      </button>
      <button
        type="button"
        aria-expanded={opts.moveProgramsOpen}
        aria-label="移动节目，把已勾选的节目移到分类"
        className="rounded-[10px] bg-[var(--surface)] px-1 py-2.5 text-[15px] font-semibold whitespace-nowrap"
        onClick={opts.onMovePrograms}
      >
        移动节目
      </button>
      <button
        type="button"
        aria-label={
          opts.folderLocked
            ? "删除分类（AI推荐开启时不能删除，先在设置里关掉允许 AI 推荐）"
            : opts.deleteConfirm
              ? "确认删除分类"
              : "删除分类"
        }
        className="rounded-[10px] px-1 py-2.5 text-[15px] font-semibold whitespace-nowrap disabled:opacity-40"
        style={{
          background: opts.deleteConfirm ? "var(--bad)" : "var(--surface)",
          color: opts.deleteConfirm ? "#fff" : "var(--text)",
        }}
        disabled={opts.folderLocked || opts.deletePending}
        onClick={opts.onDelete}
      >
        {opts.deleteConfirm ? "确认删除" : "删除分类"}
      </button>
      {opts.deletePrograms && (
        <button
          type="button"
          aria-label={
            opts.deletePrograms.confirm
              ? "确认删除节目，连服务端整档一起删"
              : "删除节目，删除已勾选的节目，连服务端整档一起删"
          }
          className="rounded-[10px] px-1 py-2.5 text-[15px] font-semibold whitespace-nowrap disabled:opacity-40"
          style={{
            background: opts.deletePrograms.confirm
              ? "var(--bad)"
              : "var(--surface)",
            color: opts.deletePrograms.confirm ? "#fff" : "var(--text)",
          }}
          disabled={opts.deletePrograms.pending}
          onClick={opts.deletePrograms.onDelete}
        >
          {opts.deletePrograms.pending
            ? "删除中…"
            : opts.deletePrograms.confirm
              ? "确认删除"
              : "删除节目"}
        </button>
      )}
    </div>
  );

  /** 列表页右上角小问号：详细说明都在说明里，列表顶部只留一
   *  两行（v6.2）。 */
  const renderHelpButton = () => (
    <button
      type="button"
      aria-label="查看说明"
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface)] text-xl font-bold"
      onClick={() => setShowHelp(true)}
    >
      ?
    </button>
  );

  const showNowPlaying = Boolean(program) && view !== "player";

  // 主界面信息行（跑马灯）：AI推荐最近添加了什么、还有几档没看。
  const aiInfoText = (() => {
    if (!aiRecommend?.enabled) return "";
    const recent = aiRecommend.recent;
    if (recent.length === 0) {
      return "AI推荐已开启：Muse 会在后台根据你收藏的节目和频道，为你找可能感兴趣的节目，放进节目收藏最外层的「AI推荐」文件夹；找到新的会在这里提醒你。点这里打开「AI推荐」文件夹。";
    }
    const latestMs = recent[0]?.addedAtMs ?? 0;
    const latestDay = new Date(latestMs).toDateString();
    const sameDay = recent.filter(
      (r) => new Date(r.addedAtMs).toDateString() === latestDay,
    );
    const titles = sameDay
      .slice(0, 3)
      .map((r) => `「${r.title}」`)
      .join("、");
    const unseenNote =
      aiRecommend.unseenCount > 0
        ? `，其中 ${aiRecommend.unseenCount} 档还没看`
        : "";
    return `AI推荐：${fmtDayLabel(latestMs)}为你添加了 ${sameDay.length} 档节目：${titles}${sameDay.length > 3 ? " 等" : ""}${unseenNote}。点这里打开「AI推荐」文件夹。`;
  })();

  const openAiFolder = () => {
    const aiCategory = categories.find((c) => c.isAi);
    if (aiCategory) {
      openCategory(aiCategory);
    } else {
      setCategoryView(null);
      setView("programs");
    }
  };

  return (
    <div className="min-h-dvh-safe bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {/* 双播放器交替：一个播当前段，另一个预加载下一段，段尾无缝切换 */}
      {[0, 1].map((slot) => (
        <audio
          key={slot}
          ref={(el) => {
            audioRefs.current[slot] = el;
          }}
          preload="auto"
          onEnded={() => onEnded(slot)}
          onTimeUpdate={() => onTimeUpdate(slot)}
          onError={() => onAudioError(slot)}
          onPause={() => onAudioPause(slot)}
          onPlay={() => onAudioPlay(slot)}
          onPlaying={() => onAudioPlaying(slot)}
          onWaiting={() => onAudioWaiting(slot)}
          onSeeked={() => onAudioSeeked(slot)}
        />
      ))}
      <main
        className={
          view === "player"
            ? "mx-auto flex h-dvh-safe w-full max-w-2xl flex-col px-4 pt-3 pb-safe"
            : `mx-auto w-full max-w-2xl px-4 pt-5 ${showNowPlaying ? "pb-safe-offset-44" : "pb-safe-offset-16"}`
        }
      >
        {view === "input" && (
          <>
            <div className="mb-3 flex items-center justify-end gap-3">
              <span className="text-sm text-[var(--dim)] tabular-nums">
                版本 {APP_VERSION}
              </span>
              <button
                type="button"
                aria-label="打开设置"
                className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface)]"
                onClick={() => {
                  setSettingsNote("");
                  setSettingsError("");
                  aiCriteriaDirtyRef.current = false;
                  setShowSettings(true);
                }}
              >
                <GearIcon />
              </button>
              <button
                type="button"
                aria-label="查看说明"
                className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface)] text-xl font-bold"
                onClick={() => setShowHelp(true)}
              >
                ?
              </button>
            </div>
            {aiInfoText && (
              <button
                type="button"
                aria-label={aiInfoText}
                className="mb-2 flex w-full items-center gap-2 overflow-hidden rounded-[var(--radius)] bg-[var(--surface)] px-3 py-2 text-left"
                onClick={openAiFolder}
              >
                <span className="shrink-0 text-[var(--accent)]">
                  <SparklesIcon size={20} />
                </span>
                {aiRecommend && aiRecommend.unseenCount > 0 && (
                  <span className="shrink-0 rounded-full bg-[var(--accent)] px-2 py-0.5 text-sm font-bold text-[var(--on-accent)] tabular-nums">
                    {aiRecommend.unseenCount} 档新推荐
                  </span>
                )}
                <span className="ai-marquee min-w-0 flex-1 overflow-hidden">
                  <span className="ai-marquee-track">
                    <span className="ai-marquee-text" aria-hidden="true">
                      {aiInfoText}
                    </span>
                    <span
                      className="ai-marquee-text ai-marquee-copy"
                      aria-hidden="true"
                    >
                      {aiInfoText}
                    </span>
                  </span>
                </span>
                <span className="shrink-0 text-xl text-[var(--dim)]">›</span>
              </button>
            )}
            <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-3">
              <label htmlFor="program-url" className="text-base font-semibold">
                节目或频道链接
              </label>
              <input
                {...FIELDS.resolveVideo.url}
                id="program-url"
                aria-label="油管节目或频道链接"
                className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-3 py-3 text-base break-all"
                value={url}
                onChange={(e) => {
                  setLinkFavNote("");
                  onUrlChange(e.target.value);
                }}
                onFocus={() => setFocused(true)}
                onBlur={() => window.setTimeout(() => setFocused(false), 200)}
                placeholder="粘贴节目/频道链接，或只输入 11 位视频 ID"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              {focused && suggestions.length > 0 && (
                <ul className="mt-2 overflow-hidden rounded-[10px] border border-[var(--border)]">
                  {suggestions.map((s) => (
                    <li key={`${s.value}-${s.label}`}>
                      <button
                        type="button"
                        className="block w-full bg-[var(--surface)] px-3 py-3 text-left active:bg-[var(--surface2)]"
                        onClick={() => {
                          setUrl(s.value);
                          setFocused(false);
                          void start(s.value);
                        }}
                      >
                        <span className="block truncate text-base">{s.label}</span>
                        <span className="block truncate text-sm text-[var(--dim)]">
                          {s.sub}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {/* 确定和加入收藏相邻、同为橙色，宽度按文字内容适配；
                  这一行最右边是音频文件空间管理入口。 */}
              <div className="mt-3 flex items-center gap-1.5">
                <button
                  type="button"
                  className="h-11 shrink-0 rounded-[12px] bg-[var(--accent)] px-3 text-base font-bold whitespace-nowrap text-[var(--on-accent)] disabled:opacity-50"
                  disabled={resolve.isPending || !url.trim() || urlIsChannel}
                  onClick={() => void start(url)}
                >
                  {resolve.isPending ? "解析中…" : "确定"}
                </button>
                <button
                  type="button"
                  aria-label="把这个链接加入收藏（节目链接进节目收藏，频道链接进频道收藏）"
                  className="h-11 shrink-0 rounded-[12px] bg-[var(--accent)] px-3 text-base font-bold whitespace-nowrap text-[var(--on-accent)] disabled:opacity-50"
                  disabled={favoriteLink.isPending || !url.trim()}
                  onClick={() => favoriteLink.mutate(url.trim())}
                >
                  {favoriteLink.isPending ? "加入中…" : "加入收藏"}
                </button>
                <span className="min-w-1 flex-1" />
                <button
                  type="button"
                  aria-label="打开音频文件空间管理"
                  className="h-11 shrink-0 rounded-[12px] bg-[var(--surface2)] px-2.5 text-[15px] font-bold whitespace-nowrap"
                  onClick={() => {
                    setAudioNote("");
                    setConfirmClearAudio(false);
                    setSelectedAudioFiles(new Set());
                    setView("audioFiles");
                  }}
                >
                  音频文件空间管理
                </button>
              </div>
              {linkFavNote && (
                <p role="status" className="mt-2 text-base leading-relaxed">
                  {linkFavNote}
                </p>
              )}
            </div>

            {error && (
              <p
                role="alert"
                className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-4 text-lg leading-relaxed text-[var(--bad)]"
              >
                {error}
              </p>
            )}

            <div className="mt-3 space-y-2">
              <button
                type="button"
                aria-label={`打开节目收藏，共 ${favPrograms.length} 档节目`}
                className="flex w-full items-center gap-3 rounded-[var(--radius)] bg-[var(--surface)] p-3 text-left"
                onClick={() => {
                  setListNote("");
                  setCategoryView(null);
                  setSelectedPrograms(new Set());
                  setShowMovePanel(false);
                  setConfirmClear(false);
                  setView("programs");
                }}
              >
                <span className="text-[var(--accent)]">
                  <StarIcon filled />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xl font-bold">节目收藏</span>
                  <span className="block text-sm text-[var(--dim)]">
                    {libraryQuery.isPending
                      ? "正在取收藏…"
                      : `${favPrograms.length} 档节目${categories.length > 0 ? ` · ${categories.length} 个分类` : ""}，点进去看清单`}
                  </span>
                </span>
                <span className="shrink-0 text-2xl text-[var(--dim)]">›</span>
              </button>
              <button
                type="button"
                aria-label={`打开频道收藏，共 ${favChannels.length} 个频道`}
                className="flex w-full items-center gap-3 rounded-[var(--radius)] bg-[var(--surface)] p-3 text-left"
                onClick={() => {
                  setFavNote("");
                  setView("channels");
                }}
              >
                <span className="text-[var(--accent)]">
                  <StarIcon filled />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xl font-bold">频道收藏</span>
                  <span className="block text-sm text-[var(--dim)]">
                    {libraryQuery.isPending
                      ? "正在取收藏…"
                      : `${favChannels.length} 个频道，点进去看频道清单`}
                  </span>
                </span>
                <span className="shrink-0 text-2xl text-[var(--dim)]">›</span>
              </button>
              <button
                type="button"
                aria-label={`打开最近播放，共 ${recentPlayedCount} 档节目`}
                className="flex w-full items-center gap-3 rounded-[var(--radius)] bg-[var(--surface)] p-3 text-left"
                onClick={() => {
                  setListNote("");
                  setView("recent");
                }}
              >
                <span className="text-[var(--accent)]">
                  <ClockIcon size={20} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xl font-bold">最近播放</span>
                  <span className="block text-sm text-[var(--dim)]">
                    {libraryQuery.isPending
                      ? "正在取播放记录…"
                      : recentPlayedCount > 0
                        ? `${recentPlayedCount} 档节目，按最近播放时间排序，点进去看`
                        : "播放过的节目会出现在这里，点进去看"}
                  </span>
                </span>
                <span className="shrink-0 text-2xl text-[var(--dim)]">›</span>
              </button>
            </div>
          </>
        )}

        {view === "programs" && (
          <>
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="rounded-[10px] bg-[var(--surface)] px-3 py-2 text-base font-semibold"
                onClick={() => {
                  if (categoryView !== null) {
                    const parentId = currentCategory?.parentId ?? 0;
                    setCategoryView(parentId === 0 ? null : parentId);
                    setSelectedPrograms(new Set());
                    setShowMovePanel(false);
                    setConfirmClear(false);
                    setShowRenameCategory(false);
                    setConfirmDeleteCategory(false);
                    setConfirmDeleteProgramsKey("");
                    setShowNewCategory(false);
                  } else {
                    setView("input");
                  }
                }}
              >
                ‹{" "}
                {categoryView === null
                  ? "返回首页"
                  : (currentCategory?.parentId ?? 0) === 0
                    ? "返回节目收藏"
                    : "返回上一层"}
              </button>
              <span className="ml-auto text-sm text-[var(--dim)] tabular-nums">
                版本 {APP_VERSION}
              </span>
              {renderHelpButton()}
            </div>

            <div className="mt-4 flex items-center gap-3">
              <h1 className="flex min-w-0 flex-1 items-center gap-2 text-2xl font-bold break-words">
                {categoryView !== null && (
                  <span className="shrink-0 text-[var(--accent)]">
                    {isAiView ? <SparklesIcon size={26} /> : <FolderIcon size={26} />}
                  </span>
                )}
                {categoryView === null
                  ? "节目收藏"
                  : (currentCategory?.name ?? "分类")}
              </h1>
              <button
                type="button"
                aria-label={
                  categoryView === null
                    ? "新建节目分类"
                    : `在分类「${currentCategory?.name ?? ""}」里新建子分类`
                }
                aria-expanded={showNewCategory}
                className="flex shrink-0 items-center gap-1.5 rounded-[10px] bg-[var(--accent)] px-3 py-2 text-base font-bold text-[var(--on-accent)]"
                onClick={() => setShowNewCategory((v) => !v)}
              >
                <FolderIcon size={18} />
                {categoryView === null ? "新建分类" : "新建子分类"}
              </button>
            </div>
            {categoryView !== null && (
              <p className="mt-1 text-sm text-[var(--dim)]">
                节目收藏 / {categoryPath(categoryView)}
              </p>
            )}
            <p className="mt-1 text-base text-[var(--dim)]">
              {isAiView
                ? aiRecommend?.enabled
                  ? "Muse 在后台为你找的节目，每档下面写了推荐理由。点节目名进播放页，小三角在列表里播；详细说明点右上角 ?。"
                  : "AI推荐已关掉，已有的节目保留照常听。详细说明点右上角 ?。"
                : categoryView === null
                  ? "点文件夹进分类；点节目名进播放页，小三角在列表里播。勾选后可批量操作，详细说明点右上角 ?。"
                  : `共 ${subCategories.length + channelFoldersHere.length} 个子文件夹、${displayedPrograms.length} 档节目。点节目名进播放页，小三角在列表里播；勾选后可批量操作，详细说明点 ?。`}
            </p>

            {isAiView && aiRecommend?.enabled && (
              <button
                type="button"
                aria-label="现在让 Muse 在后台找新的 AI 推荐节目"
                className="mt-3 flex w-full items-center justify-center gap-2 rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)] disabled:opacity-50"
                disabled={requestAi.isPending}
                onClick={() => requestAi.mutate()}
              >
                <SparklesIcon size={20} />
                {requestAi.isPending ? "正在启动后台查找…" : "现在找一找"}
              </button>
            )}

            {categoryView !== null &&
              renderFolderActionButtons({
                renameLabel: "分类改名",
                renameOpen: showRenameCategory,
                onRename: () => {
                  setRenameCategoryName(currentCategory?.name ?? "");
                  setShowRenameCategory((v) => !v);
                  setShowMoveCategory(false);
                  setShowMovePanel(false);
                  setConfirmDeleteCategory(false);
                  setConfirmDeleteProgramsKey("");
                },
                moveOpen: showMoveCategory,
                onMove: () => {
                  setShowMoveCategory((v) => !v);
                  setShowRenameCategory(false);
                  setShowMovePanel(false);
                  setConfirmDeleteCategory(false);
                  setConfirmDeleteProgramsKey("");
                },
                deleteConfirm: confirmDeleteCategory,
                deletePending: deleteCategory.isPending,
                onDelete: () => {
                  setConfirmDeleteProgramsKey("");
                  if (!confirmDeleteCategory) {
                    setConfirmDeleteCategory(true);
                    setListNote(
                      "再点一次「确认删除」就删掉这个文件夹；里面的节目、子分类和频道文件夹不会删，会回到上一层。",
                    );
                    return;
                  }
                  deleteCategory.mutate(categoryView);
                },
                moveProgramsOpen: showMovePanel,
                onMovePrograms: () => {
                  if (selectedList.length === 0) {
                    setListNote(
                      "先勾选要移动的节目（每行前面的小方框），再点「移动节目」选要移到哪个分类。",
                    );
                    return;
                  }
                  setShowRenameCategory(false);
                  setShowMoveCategory(false);
                  setConfirmDeleteCategory(false);
                  setConfirmDeleteProgramsKey("");
                  setShowMovePanel((v) => {
                    if (!v) {
                      window.setTimeout(() => {
                        document
                          .getElementById("move-programs-panel")
                          ?.scrollIntoView({ behavior: "smooth", block: "center" });
                      }, 60);
                    }
                    return !v;
                  });
                },
                deletePrograms: {
                  confirm:
                    selectedList.length > 0 &&
                    confirmDeleteProgramsKey ===
                      selectedList.map((p) => p.videoId).join(","),
                  pending: deletePrograms.isPending,
                  onDelete: () => {
                    if (selectedList.length === 0) {
                      setConfirmDeleteProgramsKey("");
                      setListNote(
                        "先勾选要删除的节目（每行前面的小方框），再点「删除节目」。",
                      );
                      return;
                    }
                    const key = selectedList
                      .map((p) => p.videoId)
                      .join(",");
                    if (confirmDeleteProgramsKey !== key) {
                      setConfirmDeleteProgramsKey(key);
                      setConfirmDeleteCategory(false);
                      setShowRenameCategory(false);
                      setShowMoveCategory(false);
                      setShowMovePanel(false);
                      const titles = selectedList
                        .slice(0, 3)
                        .map((p) => `「${p.title}」`)
                        .join("、");
                      setListNote(
                        `再点一次「确认删除」就删除选中的 ${selectedList.length} 档节目：${titles}${selectedList.length > 3 ? " 等" : ""}。节目收藏、最近播放和服务端整档/片段一起删掉，删了不能恢复；已下载到手机的那份不受影响。不想删就不要再点，或者改一下勾选。`,
                      );
                      return;
                    }
                    deletePrograms.mutate(
                      selectedList.map((p) => p.videoId),
                    );
                  },
                },
                folderLocked: isAiView && Boolean(aiRecommend?.enabled),
              })}
            {categoryView !== null && isAiView && aiRecommend?.enabled && (
              <p className="mt-2 text-sm text-[var(--dim)]">
                「AI推荐」文件夹在 AI推荐开启时不能改名、移动或删除文件夹；想改先在首页右上角齿轮的设置里关掉「允许
                AI 推荐」。「移动节目」「删除节目」照常能用。
              </p>
            )}

            {showNewCategory && (
              <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-4">
                <label htmlFor="new-category" className="text-base font-semibold">
                  {categoryView === null
                    ? "分类名称（文件夹名字）"
                    : `在「${currentCategory?.name ?? ""}」里新建子分类，名称是`}
                </label>
                <input
                  {...FIELDS.createCategory.name}
                  id="new-category"
                  aria-label="新分类名称"
                  className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-3 py-3 text-base"
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  placeholder="比如：学英语、旅游节目"
                />
                <button
                  type="button"
                  className="mt-3 w-full rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)] disabled:opacity-50"
                  disabled={createCategory.isPending || !newCategoryName.trim()}
                  onClick={() =>
                    createCategory.mutate({
                      name: newCategoryName.trim(),
                      parentId: categoryView ?? 0,
                    })
                  }
                >
                  {createCategory.isPending ? "正在新建…" : "建好这个分类"}
                </button>
              </div>
            )}

            {showRenameCategory && categoryView !== null && (
              <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-4">
                <label htmlFor="rename-category" className="text-base font-semibold">
                  新的分类名称
                </label>
                <input
                  {...FIELDS.renameCategory.name}
                  id="rename-category"
                  aria-label="新的分类名称"
                  className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-3 py-3 text-base"
                  value={renameCategoryName}
                  onChange={(e) => setRenameCategoryName(e.target.value)}
                />
                <button
                  type="button"
                  className="mt-3 w-full rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)] disabled:opacity-50"
                  disabled={renameCategory.isPending || !renameCategoryName.trim()}
                  onClick={() =>
                    renameCategory.mutate({
                      id: categoryView,
                      name: renameCategoryName.trim(),
                    })
                  }
                >
                  {renameCategory.isPending ? "正在保存…" : "保存新名称"}
                </button>
              </div>
            )}

            {showMoveCategory && categoryView !== null && currentCategory && (
              <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-4">
                <p className="text-base font-semibold">
                  把「{currentCategory.name}」连同里面的节目移到：
                </p>
                <div className="mt-2 flex flex-col gap-2">
                  {currentCategory.parentId !== 0 && (
                    <button
                      type="button"
                      aria-label={`把分类「${currentCategory.name}」移到节目收藏最外层`}
                      className="rounded-[10px] bg-[var(--accent)] px-3 py-2.5 text-left text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
                      disabled={moveCategory.isPending}
                      onClick={() =>
                        moveCategory.mutate({ id: categoryView, parentId: 0 })
                      }
                    >
                      节目收藏最外层
                    </button>
                  )}
                  {categories
                    .filter((c) => {
                      if (c.id === categoryView) return false;
                      if (c.id === currentCategory.parentId) return false;
                      // AI推荐开启时不能把分类移进「AI推荐」文件夹
                      if (c.isAi && aiRecommend?.enabled) return false;
                      // 不能移进自己的子分类下面
                      let cursor: number | undefined = c.parentId;
                      const seen = new Set<number>();
                      while (cursor && !seen.has(cursor)) {
                        if (cursor === categoryView) return false;
                        seen.add(cursor);
                        cursor = categories.find(
                          (x) => x.id === cursor,
                        )?.parentId;
                      }
                      return true;
                    })
                    .map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        aria-label={`把分类「${currentCategory.name}」移到分类「${categoryPath(c.id)}」下面`}
                        className="rounded-[10px] bg-[var(--bg)] px-3 py-2.5 text-left text-base font-semibold disabled:opacity-50"
                        disabled={moveCategory.isPending}
                        onClick={() =>
                          moveCategory.mutate({
                            id: categoryView,
                            parentId: c.id,
                          })
                        }
                      >
                        {categoryPath(c.id)} 下面
                      </button>
                    ))}
                </div>
              </div>
            )}

            {listNote && (
              <p role="status" className="mt-3 text-base leading-relaxed">
                {listNote}
              </p>
            )}

            {error && (
              <p
                role="alert"
                className="mt-2 text-base leading-relaxed text-[var(--bad)]"
              >
                {error}
              </p>
            )}
            {status && (
              <p
                role="status"
                className="mt-2 text-base leading-relaxed text-[var(--dim)]"
              >
                {status}
              </p>
            )}

            {libraryQuery.isPending ? (
              <p className="mt-6 text-lg text-[var(--dim)]">正在取收藏…</p>
            ) : categoryView === null &&
              favPrograms.length === 0 &&
              categories.length === 0 ? (
              <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-5">
                <p className="text-lg leading-relaxed">
                  还没有收藏的节目。回首页把节目链接粘贴进去点「加入收藏」，在播放界面点「收藏节目」，或者从频道节目里勾选加入，节目就会出现在这里，一行一档。也可以语音跟
                  Muse 说，让它帮你添加，还可以让它把节目放进某个分类。想先归类，点上面的「新建分类」建文件夹，比如「学英语」「旅游节目」。
                </p>
              </div>
            ) : (
              <>
                {(subCategories.length > 0 || channelFoldersHere.length > 0) && (
                  <>
                    <h2 className="mt-4 text-base font-bold text-[var(--dim)]">
                      {categoryView === null ? "节目分类" : "子分类"}
                    </h2>
                    <ul className="mt-2 space-y-2">
                      {subCategories.map((category) => (
                        <li key={category.id}>
                          <button
                            type="button"
                            aria-label={`打开分类：${category.name}，共 ${category.count} 档节目${category.isAi && aiRecommend && aiRecommend.unseenCount > 0 ? `，${aiRecommend.unseenCount} 档新推荐还没看` : ""}`}
                            className="flex w-full items-center gap-3 rounded-[var(--radius)] bg-[var(--surface)] p-4 text-left"
                            onClick={() => openCategory(category)}
                          >
                            <span className="shrink-0 text-[var(--accent)]">
                              {category.isAi ? (
                                <SparklesIcon size={26} />
                              ) : (
                                <FolderIcon size={26} />
                              )}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-xl font-bold">
                                {category.name}
                              </span>
                              <span className="block text-sm text-[var(--dim)]">
                                {category.count} 档节目
                                {category.isAi
                                  ? " · Muse 在后台为你找的"
                                  : categories.some(
                                        (c) => c.parentId === category.id,
                                      )
                                    ? " · 里面还有子分类"
                                    : ""}
                              </span>
                            </span>
                            {category.isAi &&
                              aiRecommend &&
                              aiRecommend.unseenCount > 0 && (
                                <span className="shrink-0 rounded-full bg-[var(--accent)] px-2 py-0.5 text-sm font-bold text-[var(--on-accent)] tabular-nums">
                                  {aiRecommend.unseenCount} 档新推荐
                                </span>
                              )}
                            <span className="shrink-0 text-2xl text-[var(--dim)]">
                              ›
                            </span>
                          </button>
                        </li>
                      ))}
                      {channelFoldersHere.map((channel) => (
                        <li key={channel.channelId}>
                          <button
                            type="button"
                            aria-label={`打开频道文件夹：${channel.name}，点进去看这个频道的节目`}
                            className="flex w-full items-center gap-3 rounded-[var(--radius)] bg-[var(--surface)] p-4 text-left"
                            onClick={() => openChannel(channel, "programs")}
                          >
                            {channel.avatarUrl ? (
                              <img
                                src={channel.avatarUrl}
                                alt=""
                                className="h-11 w-11 shrink-0 rounded-full object-cover"
                                loading="lazy"
                              />
                            ) : (
                              <span className="shrink-0 text-[var(--accent)]">
                                <FolderIcon size={26} />
                              </span>
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-xl font-bold">
                                {channel.name}
                              </span>
                              <span className="block text-sm text-[var(--dim)]">
                                频道文件夹 · 点进去看这个频道的节目
                                {channel.trueName !== channel.name
                                  ? ` · 油管频道名：${channel.trueName}`
                                  : ""}
                              </span>
                            </span>
                            <span className="shrink-0 text-2xl text-[var(--dim)]">
                              ›
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                <h2 className="mt-4 text-base font-bold text-[var(--dim)]">
                  {categoryView === null
                    ? subCategories.length > 0
                      ? "未分类节目"
                      : "节目清单"
                    : "这一层的节目"}
                </h2>
                {displayedPrograms.length === 0 ? (
                  <p className="mt-2 text-base leading-relaxed text-[var(--dim)]">
                    {isAiView
                      ? aiRecommend?.enabled
                        ? "还没有推荐节目。Muse 每天会在后台为你找一次，找到的节目会出现在这里，主界面信息行也会提醒你；也可以点上面的「现在找一找」，马上让它找一次。"
                        : "这里还没有节目，AI推荐也已经关掉。想重新开启，在首页右上角齿轮的设置里勾上「允许 AI 推荐」。"
                      : categoryView === null
                        ? "未分类的节目都移进分类了。点上面的分类文件夹看里面的节目。"
                        : channelFoldersHere.length > 0
                          ? "这一层还没有直接放节目，点上面的频道文件夹看频道节目；也可以回到上一层勾选节目点「移到分类」放进来。"
                          : "这一层还没有直接放节目。回到上一层勾选节目点「移到分类」放进来，或在频道节目里勾选加入时选这个分类；也可以点「新建子分类」继续往里分。"}
                  </p>
                ) : null}
                {displayedPrograms.length === 0 && favPrograms.length > 0
                  ? renderTopBatchButtons()
                  : null}
                {displayedPrograms.length > 0 ? (
                  <>
                    {renderTopBatchButtons()}
                    {renderProgramToolbar(displayedPrograms)}
                    <ul className="mt-2 space-y-2">
                      {displayedPrograms.map((fav) => renderProgramRow(fav))}
                    </ul>
                  </>
                ) : null}
              </>
            )}
          </>
        )}

        {view === "recent" && (
          <>
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="rounded-[10px] bg-[var(--surface)] px-3 py-2 text-base font-semibold"
                onClick={() => setView("input")}
              >
                ‹ 返回首页
              </button>
              <span className="ml-auto text-sm text-[var(--dim)] tabular-nums">
                版本 {APP_VERSION}
              </span>
              {renderHelpButton()}
            </div>
            <h1 className="mt-4 flex items-center gap-2 text-2xl font-bold">
              <span className="text-[var(--accent)]">
                <ClockIcon size={26} />
              </span>
              最近播放
            </h1>
            <p className="mt-1 text-base text-[var(--dim)]">
              播放过的节目按最近播放时间排，同一档只留一条。点节目名进播放页，小三角在这里播；详细说明点 ?。
            </p>
            {listNote && (
              <p role="status" className="mt-3 text-base leading-relaxed">
                {listNote}
              </p>
            )}
            {error && (
              <p
                role="alert"
                className="mt-2 text-base leading-relaxed text-[var(--bad)]"
              >
                {error}
              </p>
            )}
            {status && (
              <p
                role="status"
                className="mt-2 text-base leading-relaxed text-[var(--dim)]"
              >
                {status}
              </p>
            )}
            {renderDownloadingPanel()}
            {recentPlayedQuery.isPending ? (
              <p className="mt-6 text-lg text-[var(--dim)]">正在取播放记录…</p>
            ) : recentPlayedQuery.isError ? (
              <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-5">
                <p role="alert" className="text-lg leading-relaxed text-[var(--bad)]">
                  最近播放这次没取到，过一会儿再点进来试试。
                </p>
                <button
                  type="button"
                  className="mt-4 w-full rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)]"
                  onClick={() => void recentPlayedQuery.refetch()}
                >
                  再取一次
                </button>
              </div>
            ) : recentPrograms.length === 0 ? (
              <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-5">
                <p className="text-lg leading-relaxed">
                  还没有播放记录。播放一档节目后，它就会出现在这里，按播放时间从新到旧排：回首页粘贴节目链接点「确定」，或者在节目收藏、频道节目列表里点小三角播放，都算。只预下载、没播放的节目不会出现在这里。
                </p>
              </div>
            ) : (
              <ul className="mt-3 space-y-2">
                {recentPrograms.map((prog) => renderProgramRow(prog, "recent"))}
              </ul>
            )}
          </>
        )}

        {view === "audioFiles" && (
          <>
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="rounded-[10px] bg-[var(--surface)] px-3 py-2 text-base font-semibold"
                onClick={() => setView("input")}
              >
                ‹ 返回首页
              </button>
              <span className="ml-auto text-sm text-[var(--dim)] tabular-nums">
                版本 {APP_VERSION}
              </span>
            </div>
            <h1 className="mt-4 text-2xl font-bold">音频文件空间管理</h1>
            <p className="mt-1 text-base leading-relaxed text-[var(--dim)]">
              这里管理服务端保存的音频文件：拼接成整档后只删除片段，整档一直保留在服务端（下载到手机用的封装 .m4a 缓存也存在服务端、算在这里的大小里，删除时和整档一起删）；下载到手机或发到聊天都不会删除服务端整档。你可以勾选节目，删除服务端的整档/片段；这里不会删你用「下载到手机」存到「文件」的那份。播放时整档会备一份到手机内存，退出空间就释放；封面小图单独存手机本地，息屏不取云端封面。
            </p>
            {audioNote && (
              <p role="status" className="mt-3 text-base leading-relaxed">
                {audioNote}
              </p>
            )}
            {renderDownloadingPanel()}

            <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-3">
              <p className="text-base leading-relaxed">
                服务端音频总占用{" "}
                <strong className="tabular-nums">
                  {fmtBytes(cloudAudioBytes)}
                </strong>
                （{cloudAudioItems.length} 档节目）
                {cacheLimitMbView > 0
                  ? `，服务端音频总存储上限 ${cacheLimitMbView} MB，还剩约 ${fmtBytes(Math.max(0, cacheLimitMbView * 1024 * 1024 - cloudAudioBytes))}`
                  : "，服务端音频总存储不限制"}
                {programLimitView > 0
                  ? `；服务端保存节目上限 ${programLimitView} 档`
                  : "；服务端保存节目数不限制"}
                。
              </p>
              {cacheLimitMbView > 0 && (
                <div
                  className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--surface2)]"
                  role="progressbar"
                  aria-label="服务端音频占用进度"
                  aria-valuemin={0}
                  aria-valuemax={cacheLimitMbView * 1024 * 1024}
                  aria-valuenow={Math.min(
                    cloudAudioBytes,
                    cacheLimitMbView * 1024 * 1024,
                  )}
                >
                  <div
                    className="h-full bg-[var(--accent)] transition-all"
                    style={{
                      width: `${Math.min(100, Math.round((cloudAudioBytes / (cacheLimitMbView * 1024 * 1024)) * 100))}%`,
                    }}
                  />
                </div>
              )}
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                服务端音频总存储或节目数任意一个超过上限，按最早下载的整档先删服务端音频（正在听的不清，节目收藏、频道收藏保留）。上限在首页右上角小齿轮设置里改（服务端音频总存储上限默认
                3072MB，即 3GB；服务端保存节目上限默认 300 档）。
              </p>
              <button
                type="button"
                className="mt-2 rounded-[10px] bg-[var(--surface2)] px-3 py-2 text-sm font-semibold"
                onClick={() => setShowSettings(true)}
              >
                打开设置改服务端上限
              </button>
            </div>

            {audioFilesQuery.isPending ? (
              <p className="mt-3 text-base text-[var(--dim)]">
                正在统计服务端音频文件…
              </p>
            ) : audioFilesQuery.isError ? (
              <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-4">
                <p role="alert" className="text-base text-[var(--bad)]">
                  服务端音频文件清单这次没取到。
                </p>
                <button
                  type="button"
                  className="mt-3 rounded-[10px] bg-[var(--accent)] px-4 py-2.5 font-bold text-[var(--on-accent)]"
                  onClick={() => void audioFilesQuery.refetch()}
                >
                  再取一次
                </button>
              </div>
            ) : cloudAudioItems.length === 0 ? (
              <p className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-4 text-base">
                服务端还没有音频文件。点播放或预下载一档节目，服务端下载片段、拼成整档后会出现在这里。
              </p>
            ) : (
              <>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <span className="text-sm text-[var(--dim)] tabular-nums">
                    已选 {selectedAudioItems.length} 档
                    {selectedAudioItems.length > 0
                      ? `，共 ${fmtBytes(selectedAudioBytes)}`
                      : ""}
                  </span>
                  <button
                    type="button"
                    aria-label={
                      confirmClearAudio
                        ? "确认删除选中节目的服务端整档和片段"
                        : "删除选中节目的服务端整档和片段"
                    }
                    className="ml-auto flex shrink-0 items-center gap-1.5 rounded-[10px] px-3 py-2.5 text-base font-bold disabled:opacity-40"
                    style={{
                      background: confirmClearAudio
                        ? "var(--bad)"
                        : "var(--surface2)",
                      color: confirmClearAudio ? "#fff" : "var(--text)",
                    }}
                    disabled={
                      selectedAudioItems.length === 0 ||
                      clearAudioFiles.isPending
                    }
                    onClick={() => {
                      if (!confirmClearAudio) {
                        setConfirmClearAudio(true);
                        setAudioNote(
                          `再点一次「确认删除服务端整档/片段」，就把选中的 ${selectedAudioItems.length} 档服务端整档/片段删掉；节目收藏保留，下次播放重新下载；已下载到手机的那份不受影响。`,
                        );
                        return;
                      }
                      clearAudioFiles.mutate(
                        selectedAudioItems.map((item) => item.videoId),
                      );
                    }}
                  >
                    <TrashIcon size={18} />
                    {clearAudioFiles.isPending
                      ? "正在删除…"
                      : confirmClearAudio
                        ? "确认删除服务端整档/片段"
                        : "删除服务端整档/片段"}
                  </button>
                </div>
                <ul className="mt-2 space-y-2">
                  {cloudAudioItems.map((item) => (
                    <li
                      key={item.videoId}
                      className="flex items-center gap-2 rounded-[var(--radius)] bg-[var(--surface)] p-3"
                    >
                      <input
                        type="checkbox"
                        aria-label={`选择服务端音频文件：${item.title}`}
                        className="h-6 w-6 shrink-0"
                        style={{ accentColor: "var(--accent)" }}
                        checked={selectedAudioFiles.has(item.videoId)}
                        onChange={(e) => {
                          setConfirmClearAudio(false);
                          setSelectedAudioFiles((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(item.videoId);
                            else next.delete(item.videoId);
                            return next;
                          });
                        }}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 text-base leading-snug font-semibold">
                          {item.title}
                        </span>
                        <span className="mt-0.5 block text-sm text-[var(--dim)]">
                          {[
                            item.hasMerged
                              ? "服务端整档已拼好并保留，点播放直接播完整文件"
                              : item.totalSegments > 0
                                ? `服务端已下载 ${item.cachedSegments}/${item.totalSegments} 段（${item.percent}%）`
                                : "服务端已有片段",
                            item.author,
                            item.durationSec ? fmt(item.durationSec) : "",
                            item.isDownloading ? "正在后台下载中" : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </span>
                      <span className="shrink-0 text-right">
                        <span className="block text-lg font-bold tabular-nums">
                          {fmtBytes(item.cloudBytes ?? item.audioBytes)}
                        </span>
                        <span className="block text-sm text-[var(--dim)] tabular-nums">
                          {item.hasMerged ? "服务端整档" : `${item.percent}%`}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}

        {view === "channels" && (
          <>
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="rounded-[10px] bg-[var(--surface)] px-3 py-2 text-base font-semibold"
                onClick={() => setView("input")}
              >
                ‹ 返回首页
              </button>
              <span className="ml-auto text-sm text-[var(--dim)] tabular-nums">
                版本 {APP_VERSION}
              </span>
              {renderHelpButton()}
            </div>
            <h1 className="mt-4 text-2xl font-bold">频道收藏</h1>
            <p className="mt-1 text-base text-[var(--dim)]">
              点频道看它的节目，列表和分类一样；星星取消收藏。详细点 ?。
            </p>
            {favNote && (
              <p role="status" className="mt-3 text-base leading-relaxed">
                {favNote}
              </p>
            )}
            {libraryQuery.isPending ? (
              <p className="mt-6 text-lg text-[var(--dim)]">正在取收藏…</p>
            ) : favChannels.length === 0 ? (
              <div className="mt-4 rounded-[var(--radius)] bg-[var(--surface)] p-5">
                <p className="text-lg leading-relaxed">
                  还没有收藏的频道。回首页把频道链接粘贴进去点「加入收藏」，在播放界面点「收藏频道」，或者在下面查找频道收藏，频道就会出现在这里，一行一个。也可以语音跟
                  Muse 说，让它帮你添加。
                </p>
              </div>
            ) : (
              <ul className="mt-3 space-y-2">
                {favChannels.map((channel) => (
                  <li
                    key={channel.channelId}
                    className="flex items-stretch gap-1 rounded-[var(--radius)] bg-[var(--surface)] p-2 pl-3"
                  >
                    <button
                      type="button"
                      aria-label={`打开频道：${channel.name}`}
                      className="flex min-w-0 flex-1 items-center gap-3 py-1 text-left"
                      onClick={() => openChannel(channel)}
                    >
                      {channel.avatarUrl ? (
                        <img
                          src={channel.avatarUrl}
                          alt=""
                          className="h-12 w-12 shrink-0 rounded-full object-cover"
                        />
                      ) : (
                        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--surface2)] text-xl font-bold">
                          {channel.name.slice(0, 1)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xl font-semibold">
                          {channel.name}
                        </span>
                        {(channel.trueName !== channel.name ||
                          channel.parentCategoryId > 0) && (
                          <span className="block truncate text-sm text-[var(--dim)]">
                            {[
                              channel.trueName !== channel.name
                                ? `油管频道名：${channel.trueName}`
                                : "",
                              channel.parentCategoryId > 0
                                ? `在节目收藏「${categoryPath(channel.parentCategoryId)}」下面`
                                : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 text-xl text-[var(--dim)]">›</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`取消收藏频道：${channel.name}`}
                      className="flex w-12 shrink-0 items-center justify-center rounded-[10px] text-[var(--accent)] disabled:opacity-50"
                      disabled={toggleFavChannel.isPending}
                      onClick={() =>
                        toggleFavChannel.mutate({
                          channelId: channel.channelId,
                          name: channel.name,
                        })
                      }
                    >
                      <StarIcon filled />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="mt-6 rounded-[var(--radius)] bg-[var(--surface)] p-4">
              <label htmlFor="channel-search" className="text-base font-semibold">
                查找频道收藏
              </label>
              <input
                {...FIELDS.searchChannels.query}
                id="channel-search"
                aria-label="频道链接、频道 ID 或频道名称"
                className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-3 py-3 text-base"
                value={channelSearchText}
                onChange={(e) => setChannelSearchText(e.target.value)}
                placeholder="粘贴频道链接，或输入频道名称"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <button
                type="button"
                className="mt-3 w-full rounded-[12px] bg-[var(--accent)] py-3 text-xl font-bold text-[var(--on-accent)] disabled:opacity-50"
                disabled={searchChannels.isPending || !channelSearchText.trim()}
                onClick={() => searchChannels.mutate(channelSearchText.trim())}
              >
                {searchChannels.isPending ? "正在查找…" : "查找频道"}
              </button>
              {channelCandidates.length > 0 && (
                <ul className="mt-3 space-y-2">
                  {channelCandidates.map((candidate) => (
                    <li
                      key={candidate.channelId}
                      className="flex items-center gap-2 rounded-[10px] bg-[var(--bg)] p-3"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-lg font-semibold">
                          {candidate.name}
                        </span>
                        {fmtSubCount(candidate.subCount) && (
                          <span className="block text-sm text-[var(--dim)]">
                            {fmtSubCount(candidate.subCount)}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        aria-label={
                          candidate.alreadyFavorite
                            ? `取消收藏频道：${candidate.name}`
                            : `收藏频道：${candidate.name}`
                        }
                        className="flex shrink-0 items-center gap-1 rounded-[10px] px-3 py-2 text-base font-semibold disabled:opacity-50"
                        style={{
                          background: candidate.alreadyFavorite
                            ? "var(--accent)"
                            : "var(--surface2)",
                          color: candidate.alreadyFavorite
                            ? "var(--on-accent)"
                            : "var(--text)",
                        }}
                        disabled={toggleFavChannel.isPending}
                        onClick={() =>
                          toggleFavChannel.mutate({
                            channelId: candidate.channelId,
                            name: candidate.name,
                          })
                        }
                      >
                        <StarIcon filled={candidate.alreadyFavorite} />
                        {candidate.alreadyFavorite ? "已收藏" : "收藏"}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}

        {view === "player" && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="rounded-[10px] bg-[var(--surface)] px-3 py-2 text-base font-semibold"
                onClick={goBackFromPlayer}
              >
                ‹{" "}
                {playerReturn === "channel"
                  ? "返回频道节目"
                  : playerReturn === "programs"
                    ? "返回节目收藏"
                    : playerReturn === "recent"
                      ? "返回最近播放"
                      : "返回首页"}
              </button>
              <span className="ml-auto text-sm text-[var(--dim)] tabular-nums">
                版本 {APP_VERSION}
              </span>
            </div>

            <div className="relative mt-3 min-h-0 flex-1 overflow-hidden rounded-[var(--radius)] bg-[var(--surface2)]">
              {coverSrc ? (
                // 只放一张封面图：以前还有一层同图放大模糊做背景，
                // 大图模糊层在播放界面反复重绘很吃内存/图形资源，
                // 是页面被系统回收重载的嫌疑之一，v3.7 去掉。
                // v4.0：object-cover 铺满容器（居中裁上下），所有节目
                // 的封面和截取画面都不再左右留白、不拉伸变形。
                <img
                  src={coverSrc}
                  alt={captured ? "截取的当前画面" : "节目封面"}
                  decoding="async"
                  className="relative h-full w-full object-cover object-center"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center p-6 text-center">
                  <p className="text-lg leading-relaxed text-[var(--dim)]">
                    {program
                      ? program.title
                      : resolve.isPending
                        ? "正在解析节目、取封面…"
                        : "封面还没取到"}
                  </p>
                </div>
              )}
            </div>

            {captured && (
              <div className="mt-2 flex items-center gap-3">
                <p className="min-w-0 flex-1 truncate text-sm text-[var(--dim)]">
                  已截取 {fmt(captured.frameTimeSec)} 附近的画面
                </p>
                <button
                  type="button"
                  className="shrink-0 text-sm font-semibold text-[var(--accent)] underline"
                  onClick={() => setCaptured(null)}
                >
                  恢复原封面
                </button>
              </div>
            )}
            {captureNote && (
              <p role="alert" className="mt-2 text-sm leading-snug text-[var(--bad)]">
                {captureNote}
              </p>
            )}

            {program && (
              <>
                <h2 className="mt-3 line-clamp-4 text-base leading-snug font-bold">
                  {program.title}
                </h2>
                <p className="text-sm leading-snug text-[var(--dim)]">
                  {program.author && `${program.author} · `}
                  {fmt(duration)} · 约 {program.bitrateKbps} kbps
                  {mergedPlayingLocal
                    ? " · 正在播放手机内存里的完整文件，息屏不靠网络"
                    : mergedMode
                      ? " · 正在播放云端完整文件，后台把整档备到手机内存"
                      : currentDownloadJob
                        ? ` · 边播边下，云端下载拼接中（${currentDownloadJob.doneSegments}/${currentDownloadJob.totalSegments} 段）`
                        : program.mergedUrl
                          ? " · 整档已拼好，点播放先播云端整档、后台备到手机内存"
                          : " · 点播放边播边下，云端下齐拼成整档后切完整文件"}
                  {queueInfo
                    ? ` · 连续播放第 ${queueInfo.index + 1}/${queueInfo.total} 档`
                    : ""}
                </p>
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    aria-label={
                      program.isFavoriteProgram
                        ? "取消收藏这档节目"
                        : "收藏这档节目"
                    }
                    className="flex h-[40px] flex-1 items-center justify-center gap-1.5 rounded-[10px] text-sm font-semibold disabled:opacity-50"
                    style={{
                      background: program.isFavoriteProgram
                        ? "var(--accent)"
                        : "var(--surface)",
                      color: program.isFavoriteProgram
                        ? "var(--on-accent)"
                        : "var(--text)",
                    }}
                    disabled={toggleFavProgram.isPending}
                    onClick={() =>
                      toggleFavProgram.mutate({ videoId: program.videoId })
                    }
                  >
                    <StarIcon filled={program.isFavoriteProgram} />
                    {program.isFavoriteProgram ? "已收藏节目" : "收藏节目"}
                  </button>
                  {program.authorId && (
                    <button
                      type="button"
                      aria-label={
                        program.isFavoriteChannel
                          ? `取消收藏频道 ${program.author}`
                          : `收藏频道 ${program.author}`
                      }
                      className="flex h-[40px] flex-1 items-center justify-center gap-1.5 rounded-[10px] text-sm font-semibold disabled:opacity-50"
                      style={{
                        background: program.isFavoriteChannel
                          ? "var(--accent)"
                          : "var(--surface)",
                        color: program.isFavoriteChannel
                          ? "var(--on-accent)"
                          : "var(--text)",
                      }}
                      disabled={toggleFavChannel.isPending}
                      onClick={() =>
                        toggleFavChannel.mutate({
                          channelId: program.authorId,
                          name: program.author,
                        })
                      }
                    >
                      <StarIcon filled={program.isFavoriteChannel} />
                      {program.isFavoriteChannel ? "已收藏频道" : "收藏频道"}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={
                      program.mergedUrl
                        ? `云端整档已拼好，点它确认源节目有没有变化：${program.title}`
                        : `预下载到云端缓存：${program.title}`
                    }
                    className="flex h-[40px] flex-1 items-center justify-center gap-1.5 rounded-[10px] text-sm font-bold disabled:opacity-60"
                    style={{
                      background: program.mergedUrl
                        ? "var(--surface)"
                        : "var(--accent)",
                      color: program.mergedUrl
                        ? "var(--ok)"
                        : "var(--on-accent)",
                    }}
                    disabled={Boolean(downloading)}
                    onClick={() =>
                      void downloadPrograms([
                        {
                          videoId: program.videoId,
                          title: program.title,
                          totalSegments: segments.length,
                          cachedSegments: readyCount,
                          author: program.author,
                          authorId: program.authorId,
                          durationSec: program.durationSec,
                          folderPath: (() => {
                            const fav = favPrograms.find(
                              (f) => f.videoId === program.videoId,
                            );
                            return fav && fav.categoryId > 0
                              ? categoryPath(fav.categoryId)
                              : program.author;
                          })(),
                        },
                      ])
                    }
                  >
                    <FileDownIcon size={18} />
                    {program.mergedUrl ? "云端整档已拼好" : "预下载到云端"}
                  </button>
                </div>
                {favNote && (
                  <p role="status" className="mt-1.5 text-sm text-[var(--dim)]">
                    {favNote}
                  </p>
                )}
              </>
            )}

            {error ? (
              <p
                role="alert"
                className="mt-2 rounded-[10px] bg-[var(--surface)] px-3 py-2 text-base leading-snug text-[var(--bad)]"
              >
                {error}
              </p>
            ) : status ? (
              <p role="status" className="mt-2 text-sm leading-snug text-[var(--dim)]">
                {status}
              </p>
            ) : null}

            {program && (
              <>
                <div className="mt-2 flex items-baseline justify-between tabular-nums">
                  <span className="text-2xl font-bold">{fmt(shownPosition)}</span>
                  <span className="text-sm text-[var(--dim)]">
                    {mergedPlayingLocal
                      ? "手机内存完整文件"
                      : mergedMode
                        ? "云端完整文件"
                        : assembledInfo
                          ? "手机内存拼接声音"
                          : `第 ${currentSeg + 1}/${segments.length} 段`}
                  </span>
                  <span className="text-lg text-[var(--dim)]">{fmt(duration)}</span>
                </div>
                <input
                  type="range"
                  className="seek"
                  aria-label="播放进度"
                  min={0}
                  max={Math.max(1, duration)}
                  step={1}
                  value={Math.min(shownPosition, duration)}
                  onChange={(e) => setDragValue(Number(e.target.value))}
                  onPointerUp={() => {
                    if (dragValue !== null) seekTo(dragValue);
                    setDragValue(null);
                  }}
                  onKeyUp={() => {
                    if (dragValue !== null) seekTo(dragValue);
                    setDragValue(null);
                  }}
                  onBlur={() => setDragValue(null)}
                />

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label={playingOrWaiting ? "暂停" : "播放"}
                    className="flex h-[52px] w-[84px] shrink-0 items-center justify-center rounded-2xl bg-[var(--accent)] text-[var(--on-accent)] disabled:opacity-50"
                    disabled={!program && resolve.isPending}
                    onClick={() => void togglePlay()}
                  >
                    {playingOrWaiting ? <PauseIcon /> : <PlayIcon />}
                  </button>
                  <button
                    type="button"
                    aria-label="后退 15 秒"
                    className="h-[44px] flex-1 rounded-[12px] bg-[var(--surface)] text-base font-semibold"
                    onClick={() => seekTo(position - 15)}
                  >
                    −15 秒
                  </button>
                  <button
                    type="button"
                    aria-label="快进 15 秒"
                    className="h-[44px] flex-1 rounded-[12px] bg-[var(--surface)] text-base font-semibold"
                    onClick={() => seekTo(position + 15)}
                  >
                    +15 秒
                  </button>
                  <button
                    type="button"
                    aria-label="截取当前画面"
                    className="flex h-[44px] shrink-0 items-center gap-1.5 rounded-[12px] bg-[var(--surface)] px-3 text-sm font-semibold disabled:opacity-50"
                    disabled={!program || capturing}
                    onClick={() => void captureCurrentFrame()}
                  >
                    <CameraIcon />
                    {capturing ? "截取中…" : "截取画面"}
                  </button>
                </div>

                <button
                  type="button"
                  aria-label={
                    chatAudioBusyId === program.videoId
                      ? `正在把这档节目交给 Muse 发到聊天：${program.title}`
                      : `发聊天息屏听：点一下自动把指令文字拷贝到剪贴板并在后台备好整档文件，退出听油管回 Muse 聊天室粘贴发送，Muse 把节目名和附件发到当前聊天，点附件息屏不断：${program.title}`
                  }
                  className="mt-2 flex h-[48px] w-full items-center justify-center rounded-[12px] bg-[var(--accent)] text-base font-bold text-[var(--on-accent)] disabled:opacity-60"
                  disabled={chatAudioBusyId === program.videoId}
                  onClick={() =>
                    void requestChatAudio({
                      videoId: program.videoId,
                      title: program.title,
                    })
                  }
                >
                  {chatAudioBusyId === program.videoId
                    ? "正在交给 Muse…"
                    : program.mergedUrl
                      ? "发聊天息屏听（点一下自动拷贝指令并备文件，回聊天室粘贴发出，点附件息屏不断）"
                      : "发聊天息屏听（点一下自动拷贝指令，云端先拼整档备文件，回聊天室粘贴发出）"}
                </button>

                <button
                  type="button"
                  aria-label={
                    phoneDownloadBusy
                      ? `正在准备下载到手机：${phoneDownloadBusy}`
                      : `下载到手机，把整档音频存到手机文件，建议存到下载下面的听油管文件夹按分类层级放：${program.title}`
                  }
                  className="mt-2 flex h-[48px] w-full items-center justify-center gap-1.5 rounded-[12px] bg-[var(--surface)] text-base font-bold disabled:opacity-60"
                  disabled={Boolean(phoneDownloadBusy)}
                  onClick={() =>
                    void downloadOneToPhone({
                      videoId: program.videoId,
                      title: program.title,
                      mergedUrl: program.mergedUrl,
                      author: program.author,
                      durationSec: program.durationSec,
                    })
                  }
                >
                  <FileDownIcon size={20} />
                  {phoneDownloadBusy
                    ? "正在准备下载到手机…"
                    : program.mergedUrl
                      ? "下载到手机（整档存到「文件」，建议：下载 > 听油管）"
                      : "下载到手机（先拼整档，再存到「文件」）"}
                </button>

                <button
                  type="button"
                  aria-label={
                    shareBusyId === program.videoId
                      ? `正在把这档节目交给 Muse 做分享链接：${program.title}`
                      : `做分享链接给亲友：点一下自动把指令文字拷贝到剪贴板并在后台备好整档文件，分享链接还没有生成，退出听油管回 Muse 聊天室粘贴发送，Muse 把备好的音频做成分享链接发回聊天，你再转给亲友点开听或下载：${program.title}`
                  }
                  className="mt-2 flex h-[48px] w-full items-center justify-center rounded-[12px] bg-[var(--surface)] px-3 text-base font-bold disabled:opacity-60"
                  disabled={shareBusyId === program.videoId}
                  onClick={() =>
                    void requestShareLink({
                      videoId: program.videoId,
                      title: program.title,
                    })
                  }
                >
                  {shareBusyId === program.videoId
                    ? "正在交给 Muse…"
                    : program.mergedUrl
                      ? "做分享链接（点一下自动拷贝指令并备文件，回聊天室粘贴，Muse 生成链接发回聊天）"
                      : "做分享链接（点一下自动拷贝指令，云端先拼整档备文件，回聊天室粘贴生成链接）"}
                </button>

                <p className="mt-3 pb-1 text-sm font-semibold text-[var(--ok)]">
                  {mergedPlayingLocal
                    ? "完整文件已备到手机内存，正在播内存文件，息屏不靠网络；退出空间释放，下次重新从云端取。"
                    : mergedLocalState?.videoId === program.videoId &&
                        mergedLocalState.phase === "fetching"
                      ? `正在把完整文件备到手机内存${mergedLocalState.percent !== null ? ` ${mergedLocalState.percent}%` : ""}，备好切内存文件接着播。`
                      : mergedMode
                        ? "正在播云端完整文件，后台把整档备到手机内存，备好切内存文件接着播。"
                        : program.mergedUrl
                          ? "整档已拼好：点播放先播云端整档出声，后台把整档备到手机内存。"
                          : "边播边下：先播当前段，云端把全部段下齐拼成整档后，当前段播完切完整文件。"}
                  {lastStartMs !== null && playing && (
                    <span className="ml-2 font-normal text-[var(--dim)]">
                      点播到出声约 {lastStartMs} 毫秒
                    </span>
                  )}
                </p>
              </>
            )}
          </div>
        )}

        {view === "channel" && selectedChannel && (
          <>
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="rounded-[10px] bg-[var(--surface)] px-3 py-2 text-base font-semibold"
                onClick={() => {
                  setShowRenameChannel(false);
                  setShowMoveChannel(false);
                  setConfirmDeleteChannel(false);
                  setShowAddChooser(false);
                  setView(
                    selectedChannel.origin === "programs"
                      ? "programs"
                      : "channels",
                  );
                }}
              >
                ‹{" "}
                {selectedChannel.origin === "programs"
                  ? "返回上一层"
                  : "返回频道收藏"}
              </button>
              <span className="ml-auto text-sm text-[var(--dim)] tabular-nums">
                版本 {APP_VERSION}
              </span>
              {renderHelpButton()}
            </div>
            <div className="mt-4 flex items-center gap-3">
              {(() => {
                const avatarUrl = favChannels.find(
                  (ch) => ch.channelId === selectedChannel.channelId,
                )?.avatarUrl;
                return avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt=""
                    className="h-12 w-12 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <span className="shrink-0 text-[var(--accent)]">
                    <FolderIcon size={26} />
                  </span>
                );
              })()}
              <h1 className="min-w-0 flex-1 text-2xl font-bold break-words">
                {selectedChannel.name}
              </h1>
            </div>
            {(selectedChannel.trueName &&
              selectedChannel.trueName !== selectedChannel.name) ||
            (selectedChannel.parentCategoryId ?? 0) > 0 ? (
              <p className="mt-1 text-sm text-[var(--dim)]">
                {[
                  selectedChannel.trueName &&
                  selectedChannel.trueName !== selectedChannel.name
                    ? `油管频道名：${selectedChannel.trueName}`
                    : "",
                  (selectedChannel.parentCategoryId ?? 0) > 0
                    ? `在节目收藏「${categoryPath(selectedChannel.parentCategoryId ?? 0)}」下面`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            ) : null}
            <p className="mt-1 text-base text-[var(--dim)]">
              和分类一样的列表；点节目名进播放页，小三角在列表里播。详细点 ?。
            </p>

            {renderFolderActionButtons({
              renameLabel: "频道改名",
              renameOpen: showRenameChannel,
              onRename: () => {
                setRenameChannelName(selectedChannel.name);
                setShowRenameChannel((v) => !v);
                setShowMoveChannel(false);
                setShowAddChooser(false);
                setConfirmDeleteChannel(false);
              },
              moveOpen: showMoveChannel,
              onMove: () => {
                setShowMoveChannel((v) => !v);
                setShowRenameChannel(false);
                setShowAddChooser(false);
                setConfirmDeleteChannel(false);
              },
              deleteConfirm: confirmDeleteChannel,
              deletePending: deleteChannel.isPending,
              onDelete: () => {
                if (!confirmDeleteChannel) {
                  setConfirmDeleteChannel(true);
                  setListNote(
                    `再点一次「确认删除」就删掉频道文件夹「${selectedChannel.name}」，等于取消收藏这个频道；已经收藏的节目、分类和已下载的音频都保留。`,
                  );
                  return;
                }
                deleteChannel.mutate(selectedChannel.channelId);
              },
              moveProgramsOpen: showAddChooser,
              onMovePrograms: () => {
                if (channelSelectedList.length === 0) {
                  setListNote(
                    "先勾选要移动的节目（每行前面的小方框），再点「移动节目」选要移到哪个分类。",
                  );
                  return;
                }
                setShowRenameChannel(false);
                setShowMoveChannel(false);
                setConfirmDeleteChannel(false);
                setShowAddChooser((v) => {
                  if (!v) {
                    window.setTimeout(() => {
                      document
                        .getElementById("move-programs-panel")
                        ?.scrollIntoView({ behavior: "smooth", block: "center" });
                    }, 60);
                  }
                  return !v;
                });
              },
            })}

            {showRenameChannel && (
              <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-4">
                <label htmlFor="rename-channel" className="text-base font-semibold">
                  频道显示名称
                </label>
                <p className="mt-1 text-sm text-[var(--dim)]">
                  只改听油管里显示的名字，油管上的频道真名
                  {selectedChannel.trueName
                    ? `「${selectedChannel.trueName}」`
                    : ""}
                  不变。填回真名就恢复用真名显示。
                </p>
                <input
                  {...FIELDS.renameFavoriteChannel.name}
                  id="rename-channel"
                  aria-label="频道显示名称"
                  className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-3 py-3 text-base"
                  value={renameChannelName}
                  onChange={(e) => setRenameChannelName(e.target.value)}
                />
                <button
                  type="button"
                  className="mt-3 w-full rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)] disabled:opacity-50"
                  disabled={renameChannel.isPending || !renameChannelName.trim()}
                  onClick={() =>
                    renameChannel.mutate({
                      channelId: selectedChannel.channelId,
                      name: renameChannelName.trim(),
                    })
                  }
                >
                  {renameChannel.isPending ? "正在保存…" : "保存显示名称"}
                </button>
              </div>
            )}

            {showMoveChannel && (
              <div className="mt-3 rounded-[var(--radius)] bg-[var(--surface)] p-4">
                <p className="text-base font-semibold">
                  把频道文件夹「{selectedChannel.name}」移到：
                </p>
                <p className="mt-1 text-sm text-[var(--dim)]">
                  移到某个分类下面后，在那个分类里能看到这个频道文件夹；频道收藏里也保留入口。
                </p>
                <div className="mt-2 flex flex-col gap-2">
                  {(selectedChannel.parentCategoryId ?? 0) !== 0 && (
                    <button
                      type="button"
                      aria-label={`把频道文件夹「${selectedChannel.name}」移回频道收藏顶层`}
                      className="rounded-[10px] bg-[var(--accent)] px-3 py-2.5 text-left text-base font-bold text-[var(--on-accent)] disabled:opacity-50"
                      disabled={moveChannel.isPending}
                      onClick={() =>
                        moveChannel.mutate({
                          channelId: selectedChannel.channelId,
                          parentCategoryId: 0,
                        })
                      }
                    >
                      频道收藏顶层（不放在任何分类下面）
                    </button>
                  )}
                  {categories
                    .filter((c) => {
                      if (c.id === (selectedChannel.parentCategoryId ?? 0))
                        return false;
                      // AI推荐开启时不能把频道文件夹移进「AI推荐」
                      if (c.isAi && aiRecommend?.enabled) return false;
                      return true;
                    })
                    .map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        aria-label={`把频道文件夹「${selectedChannel.name}」移到分类「${categoryPath(c.id)}」下面`}
                        className="rounded-[10px] bg-[var(--bg)] px-3 py-2.5 text-left text-base font-semibold disabled:opacity-50"
                        disabled={moveChannel.isPending}
                        onClick={() =>
                          moveChannel.mutate({
                            channelId: selectedChannel.channelId,
                            parentCategoryId: c.id,
                          })
                        }
                      >
                        {categoryPath(c.id)} 下面
                      </button>
                    ))}
                  {categories.length === 0 && (
                    <p className="text-base text-[var(--dim)]">
                      还没有节目分类。先到节目收藏点「新建分类」建一个文件夹，再把频道移过去。
                    </p>
                  )}
                </div>
              </div>
            )}

            <div
              className="mt-3 grid grid-cols-2 gap-2"
              role="group"
              aria-label="节目排序"
            >
              <button
                type="button"
                aria-pressed={channelSort === "newest"}
                className="rounded-[10px] py-2.5 text-base font-semibold"
                style={{
                  background:
                    channelSort === "newest"
                      ? "var(--accent)"
                      : "var(--surface)",
                  color:
                    channelSort === "newest"
                      ? "var(--on-accent)"
                      : "var(--text)",
                }}
                onClick={() => {
                  setChannelSort("newest");
                  setSelectedChannelPrograms(new Set());
                  setConfirmClear(false);
                }}
              >
                按时间：新 → 旧
              </button>
              <button
                type="button"
                aria-pressed={channelSort === "oldest"}
                className="rounded-[10px] py-2.5 text-base font-semibold"
                style={{
                  background:
                    channelSort === "oldest"
                      ? "var(--accent)"
                      : "var(--surface)",
                  color:
                    channelSort === "oldest"
                      ? "var(--on-accent)"
                      : "var(--text)",
                }}
                onClick={() => {
                  setChannelSort("oldest");
                  setSelectedChannelPrograms(new Set());
                  setConfirmClear(false);
                }}
              >
                按时间：旧 → 新
              </button>
            </div>
            {favNote && (
              <p role="status" className="mt-2 text-base leading-relaxed">
                {favNote}
              </p>
            )}
            {listNote && listNote !== favNote && (
              <p role="status" className="mt-2 text-base leading-relaxed">
                {listNote}
              </p>
            )}
            {error && (
              <p
                role="alert"
                className="mt-2 text-base leading-relaxed text-[var(--bad)]"
              >
                {error}
              </p>
            )}
            {status && (
              <p
                role="status"
                className="mt-2 text-base leading-relaxed text-[var(--dim)]"
              >
                {status}
              </p>
            )}
            {channelProgramsQuery.isPending ? (
              <p className="mt-6 text-lg text-[var(--dim)]">
                正在取这个频道的节目…
              </p>
            ) : channelProgramsQuery.isError ||
              !channelProgramsQuery.data?.ok ? (
              <div className="mt-6 rounded-[var(--radius)] bg-[var(--surface)] p-5">
                <p role="alert" className="text-lg leading-relaxed text-[var(--bad)]">
                  {channelProgramsQuery.data?.message ||
                    "这个频道的节目这次没取到，过一会儿再试。"}
                </p>
                <button
                  type="button"
                  className="mt-4 w-full rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)]"
                  onClick={() => void channelProgramsQuery.refetch()}
                >
                  再取一次
                </button>
              </div>
            ) : (
              <>
                <p className="mt-3 text-sm text-[var(--dim)]">
                  {channelSort === "newest"
                    ? `最近 ${channelListPrograms.length} 档，按发布时间从新到旧`
                    : `最早 ${channelListPrograms.length} 档，按发布时间从旧到新`}
                </p>
                {renderTopBatchButtons({
                  selected: channelSelectedList,
                  wholeTargets: channelListPrograms,
                  wholeLabel: `整个「${selectedChannel.name}」频道`,
                  wholeZipBase: selectedChannel.name,
                  confirmKey: `channel:${selectedChannel.channelId}:${channelListPrograms.length}`,
                  includeCategoryIds: [],
                })}
                {renderProgramToolbar(channelListPrograms, {
                  selectedSet: selectedChannelPrograms,
                  setSelectedSet: setSelectedChannelPrograms,
                  selected: channelSelectedList,
                  returnView: "channel",
                  movePanelOpen: showAddChooser,
                  onToggleMovePanel: () => setShowAddChooser((v) => !v),
                  movePanel: renderChannelMoveProgramsPanel(),
                  selectAllId: "select-all-channel-programs",
                  selectAllLabel: "全选这个频道的节目",
                })}
                <ul className="mt-2 space-y-2">
                  {channelListPrograms.map((prog) =>
                    renderProgramRow(prog, "channel"),
                  )}
                </ul>
              </>
            )}
          </>
        )}
      </main>

      {renderPhoneSavePanel()}

      {showNowPlaying && program && (
        <div className="fixed inset-x-0 bottom-0 z-40">
          <div className="mx-auto w-full max-w-2xl px-4 pb-safe">
            <div className="mb-2 flex items-center gap-2 rounded-[var(--radius)] bg-[var(--surface)] p-2 pl-4 shadow-lg outline outline-1 outline-[var(--border)]">
              <button
                type="button"
                aria-label={`打开播放界面：${program.title}`}
                className="min-w-0 flex-1 py-1 text-left"
                onClick={() => {
                  setPlayerReturn(
                    view === "programs"
                      ? "programs"
                      : view === "channel"
                        ? "channel"
                        : view === "recent"
                          ? "recent"
                          : "input",
                  );
                  setView("player");
                }}
              >
                <span className="block truncate text-base font-semibold">
                  {program.title}
                </span>
                <span className="block text-sm text-[var(--dim)] tabular-nums">
                  {playbackStateText} {fmt(position)} / {fmt(duration)}
                  {queueInfo
                    ? ` · 连续播放第 ${queueInfo.index + 1}/${queueInfo.total} 档`
                    : ""}
                  {" · 点这里进播放界面"}
                </span>
              </button>
              <button
                type="button"
                aria-label={playingOrWaiting ? "暂停" : "播放"}
                className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)]"
                onClick={() => void togglePlay()}
              >
                {playingOrWaiting ? <PauseIcon size={22} /> : <PlayIcon size={22} />}
              </button>
            </div>
          </div>
        </div>
      )}

      {copyNotice && (
        <div
          role={copyNotice.kind === "ok" ? "status" : "alert"}
          className={`fixed inset-x-3 top-3 z-[60] mx-auto flex max-w-2xl items-start gap-2 rounded-[14px] px-4 py-3 shadow-2xl outline outline-1 outline-black/10 ${
            copyNotice.kind === "ok"
              ? "bg-[var(--ok)] text-white"
              : "bg-[var(--bad)] text-white"
          }`}
        >
          <p className="min-w-0 flex-1 text-base leading-relaxed font-semibold">
            {copyNotice.text}
          </p>
          <button
            type="button"
            aria-label="知道了，关闭拷贝提示"
            className="shrink-0 rounded-full bg-white/20 px-3 py-1.5 text-base font-bold text-white"
            onClick={() => setCopyNotice(null)}
          >
            知道了
          </button>
        </div>
      )}

      {!chatOpen && (
        <button
          type="button"
          aria-label={
            chatUnread > 0
              ? `打开和 Muse 的聊天小窗口，有 ${chatUnread} 条新回复。可以拖动这个气泡换位置`
              : "打开和 Muse 的聊天小窗口。可以拖动这个气泡换位置"
          }
          className={`fixed z-[45] flex h-14 w-14 touch-none items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)] shadow-lg outline outline-1 outline-black/10 select-none ${
            bubblePos
              ? ""
              : showNowPlaying
                ? "bottom-safe-offset-28"
                : "bottom-safe-offset-4"
          }`}
          style={
            bubblePos ? { left: bubblePos.x, top: bubblePos.y } : { right: 16 }
          }
          onPointerDown={onBubblePointerDown}
          onPointerMove={onBubblePointerMove}
          onPointerUp={onBubblePointerUp}
          onPointerCancel={() => {
            bubbleDragRef.current = null;
          }}
          onClick={(e) => {
            // 键盘操作（detail 为 0）时打开；触摸轻点已在 pointerup 处理。
            if (e.detail === 0) openChat();
          }}
        >
          <ChatIcon />
          {chatUnread > 0 && (
            <span className="absolute -top-1 -right-1 flex h-6 min-w-6 items-center justify-center rounded-full bg-[var(--bad)] px-1 text-sm font-bold text-white">
              {chatUnread > 9 ? "9+" : chatUnread}
            </span>
          )}
        </button>
      )}

      {chatOpen && (
        <div
          className="fixed inset-x-0 z-[45]"
          style={{ bottom: keyboardOffset }}
          role="dialog"
          aria-label="和 Muse 聊天"
        >
          <div
            className={`mx-auto flex w-full max-w-2xl flex-col rounded-t-[18px] bg-[var(--surface)] shadow-2xl outline outline-1 outline-[var(--border)] ${
              chatClosing ? "chat-sheet-down" : "chat-sheet-up"
            }`}
            style={{
              height: `min(40dvh, calc(100dvh - ${keyboardOffset}px - 8px))`,
              minHeight: 280,
            }}
          >
            <div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-2">
              <span className="text-[var(--accent)]">
                <ChatIcon size={22} />
              </span>
              <h2 className="min-w-0 flex-1 truncate text-lg font-bold">
                和 Muse 聊天
              </h2>
              {chatMessages.length > 0 &&
                (confirmClearChat ? (
                  <button
                    type="button"
                    aria-label="确认清空聊天记录"
                    className="rounded-full bg-[var(--bad)] px-3 py-2 text-base font-semibold text-white disabled:opacity-50"
                    disabled={clearChat.isPending}
                    onClick={() => clearChat.mutate()}
                  >
                    确认清空
                  </button>
                ) : (
                  <button
                    type="button"
                    aria-label="清空聊天记录"
                    className="rounded-full bg-[var(--surface2)] px-3 py-2 text-base font-semibold"
                    onClick={() => setConfirmClearChat(true)}
                  >
                    清空
                  </button>
                ))}
              <button
                type="button"
                aria-label="收起聊天小窗口，变回小气泡"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--surface2)]"
                onClick={closeChat}
              >
                <ChevronDownIcon />
              </button>
            </div>

            <div
              ref={chatListRef}
              className="min-h-0 flex-1 overflow-y-auto px-4 py-2"
              aria-live="polite"
            >
              {chatMessages.length === 0 ? (
                <p className="py-2 text-base leading-relaxed text-[var(--dim)]">
                  在这里跟 Muse
                  说话就行：打字，或者点键盘上的麦克风语音输入。可以让它增删频道、收藏节目、建分类、改设置，也可以问它问题。你说的话和
                  Muse
                  的回复都按先后显示在这一条时间线里。打字聊天不影响节目播放，可以边听边说。
                </p>
              ) : (
                <div className="space-y-2">
                  {chatMessages.map((m) =>
                    m.role === "system" ? (
                      <p
                        key={m.id}
                        className="px-2 py-1 text-center text-sm leading-relaxed text-[var(--dim)]"
                      >
                        {m.content}
                      </p>
                    ) : (
                      <div
                        key={m.id}
                        className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
                      >
                        <div className="flex max-w-[85%] flex-col items-stretch gap-1.5">
                          <div
                            className={`rounded-[14px] px-3 py-2 text-base leading-relaxed break-words whitespace-pre-wrap ${
                              m.role === "user"
                                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                                : "bg-[var(--surface2)] text-[var(--text)]"
                            }`}
                          >
                            {m.content}
                          </div>
                          {m.role === "muse" && m.copyText && (
                            <>
                              <button
                                type="button"
                                aria-label={
                                  copiedMessageId === m.id
                                    ? "已拷贝指令文字，退出听油管回 Muse 聊天室粘贴发送。再点一次可以重新拷贝"
                                    : m.copyText.startsWith(
                                          "把听油管备好的节目做成分享链接",
                                        )
                                      ? "一键拷贝指令文字：点一下拷到剪贴板，退出听油管回 Muse 聊天室粘贴发送，Muse 把备好的音频做成分享链接发回聊天，分享链接还没有生成"
                                      : "一键拷贝指令文字：点一下拷到剪贴板，退出听油管回 Muse 聊天室粘贴发送，Muse 逐档发节目名和音频附件"
                                }
                                className={`flex min-h-12 items-center justify-center gap-2 rounded-[12px] px-4 py-2.5 text-base font-bold ${
                                  copiedMessageId === m.id
                                    ? "bg-[var(--ok)] text-white"
                                    : "bg-[var(--accent)] text-[var(--on-accent)]"
                                }`}
                                onClick={() =>
                                  void copyChatInstruction(m.id, m.copyText)
                                }
                              >
                                <CopyIcon size={19} />
                                {copiedMessageId === m.id
                                  ? "✓ 已拷贝！回聊天室粘贴发送"
                                  : "一键拷贝指令（回聊天室粘贴发送）"}
                              </button>
                              {copiedMessageId === m.id && (
                                <p
                                  role="status"
                                  className="px-1 text-base leading-relaxed font-semibold text-[var(--ok)]"
                                >
                                  {m.copyText.startsWith(
                                    "把听油管备好的节目做成分享链接",
                                  )
                                    ? "拷贝成功：指令已复制到剪贴板，分享链接还没有生成。退出听油管，回到 Muse 聊天室长按输入框粘贴并发送，Muse 就会把分享链接发回聊天。"
                                    : "拷贝成功：指令已复制到剪贴板，还没有发到聊天。退出听油管，回到 Muse 聊天室长按输入框粘贴并发送，Muse 就会逐档发节目名和附件。"}
                                </p>
                              )}
                              {copyFallbackId === m.id && (
                                <>
                                  <p
                                    role="alert"
                                    className="px-1 text-base leading-relaxed font-semibold text-[var(--bad)]"
                                  >
                                    自动拷贝没成功：长按下面文字、全选、拷贝，再回
                                    Muse 聊天室粘贴发送。
                                  </p>
                                  <textarea
                                    aria-label="指令文字，自动拷贝失败时长按全选手动拷贝"
                                    className="min-h-28 w-full resize-y rounded-[12px] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-base leading-relaxed"
                                    readOnly
                                    value={m.copyText}
                                    onFocus={(e) =>
                                      e.currentTarget.select()
                                    }
                                  />
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              )}
              {chatPending && (
                <p className="animate-pulse px-1 py-2 text-base text-[var(--dim)]">
                  Muse
                  正在后台备文件…（还没有发到聊天；空间后台发不了聊天附件，先把整档备成文件，已拼好的先备，没拼好的云端拼好后备，备好清单写在这里；指令文字点按钮时已自动拷贝（没拷成清单下面还有「一键拷贝」按钮补救），回 Muse 聊天室粘贴发送让 Muse 发出）
                </p>
              )}
              {chatQuery.data?.staleChatAudio && (
                <p role="alert" className="px-1 py-2 text-base leading-relaxed text-[var(--bad)]">
                  上次「发聊天息屏听」请求超过 2
                  小时还没收到结果，后台任务可能中断了，文件不一定备好。再点一次「发聊天息屏听」重新备，或用「下载到本地」直接存到手机听。
                </p>
              )}
            </div>

            <div
              className={`shrink-0 px-4 pt-2 ${keyboardOffset > 0 ? "pb-2" : "pb-safe"}`}
            >
              {chatError && (
                <p role="alert" className="pb-1 text-base text-[var(--bad)]">
                  {chatError}
                </p>
              )}
              <div className="flex items-end gap-2">
                <textarea
                  {...FIELDS.sendChatMessage.text}
                  aria-label="给 Muse 的话，可以打字，也可以用键盘上的麦克风语音输入"
                  className="max-h-28 min-h-11 flex-1 resize-none rounded-[12px] border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-lg leading-relaxed"
                  rows={1}
                  placeholder="跟 Muse 说句话…"
                  value={chatDraft}
                  onChange={(e) => setChatDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      submitChat();
                    }
                  }}
                />
                <button
                  type="button"
                  aria-label="发送给 Muse"
                  className="flex h-11 shrink-0 items-center gap-1.5 rounded-[12px] bg-[var(--accent)] px-4 text-lg font-bold text-[var(--on-accent)] disabled:opacity-50"
                  disabled={sendChat.isPending}
                  onClick={submitChat}
                >
                  <SendIcon size={18} />
                  {sendChat.isPending ? "发送中" : "发送"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showHelp && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label="说明"
          onClick={() => setShowHelp(false)}
        >
          <div
            className="max-h-[86dvh] w-full max-w-2xl overflow-y-auto rounded-t-[18px] bg-[var(--surface)] p-5 pb-safe text-[var(--text)] sm:rounded-[18px]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-bold">说明</h2>
              <button
                type="button"
                aria-label="关闭说明"
                className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface2)] text-xl font-bold"
                onClick={() => setShowHelp(false)}
              >
                ×
              </button>
            </div>
            <div className="mt-3 space-y-4 text-base leading-relaxed">
              <p>
                <strong>输入链接：</strong>
                在首页输入框粘贴油管节目链接（watch / youtu.be / shorts
                都行，也可以只输入 11
                位视频 ID，会自动补全成标准链接；输入框会给出最近听过的节目建议，点一条直接播放）。
              </p>
              <p>
                <strong>确定 / 加入收藏 / 音频文件空间管理：</strong>
                粘贴节目链接点「确定」就解析播放，点「加入收藏」收进节目收藏；粘贴频道链接点「加入收藏」就收进频道收藏，再从频道收藏打开看它的节目，粘贴的是频道链接时「确定」是灰的、不能点。已经收藏过的会说明，不会取消。这一行最右边是「音频文件空间管理」，点它进去看服务端音频占了多少、哪些节目已拼好整档，可以勾选删除服务端整档/片段（收藏保留，见下面「音频文件空间管理」）。
              </p>
              <p>
                <strong>节目收藏 / 频道收藏 / 最近播放：</strong>
                首页下面三个入口，点哪个进哪个界面，列表不在首页摊开。
              </p>
              <p>
                <strong>节目清单：</strong>
                节目收藏里一行一档节目。点节目名称进播放界面播放；点名称右边的小三角，就在清单界面里直接播放，不切换界面，也不用先勾选这一行（勾选是给批量操作用的），播放中三角变成两条竖线，点它暂停；再右边灰色按钮写着「预下载」，按钮上显示云端已下载百分比（100% 变绿、行里写「整档已拼好」），点它预下载到云端缓存：云端下载全部片段拼成整档保留；再右边「发聊天息屏听」点一下自动把指令文字拷贝到剪贴板、同时在后台把整档备成文件，退出听油管回 Muse 聊天室粘贴发送，让 Muse 发出节目名和附件、点附件息屏听（见下面「两种播放方式」）；每一行后面还有「下载到本地」按钮，一键把这一档整档存到手机「文件」（见下面「下载到手机存到哪里」）；再后面还有「做分享链接」按钮，把这一档做成分享链接给亲友点开听/下载（见下面「做分享链接给亲友」）；星星取消收藏。播放时整档只备一份到手机内存、退出空间释放，下载到手机存的是你自己选位置的那一份文件。正在播的节目那一行会框起来，显示播放进度，页面底部也有一条正在播放栏，点它进播放界面。
              </p>
              <p>
                <strong>最近播放：</strong>
                首页「节目收藏」「频道收藏」下面是「最近播放」，里面是真实播放过的节目，按最近一次播放时间从新到旧排，同一档只留一条，再播一次就排到最前面，每行写了上次播放的时间。行里的功能和节目收藏清单一样：点节目名称进播放界面，点小三角就在这个列表里直接播放，灰色「预下载」按钮显示云端已下载百分比（100% 整档已拼好），「发聊天息屏听」「下载到本地」和节目收藏清单一样；星星按真实收藏状态显示（实心橙色是已收藏、空心灰色是没收藏，点它收藏或取消）。只预下载、没播放过的节目不会出现在这里；清除音频文件也不会删掉最近播放记录。
              </p>
              <p>
                <strong>多选和批量操作：</strong>
                每行最前面有勾选框，勾上就选中；清单上面的工具栏有「全选」，还有四个批量按钮：连续播放（选中的节目按清单顺序一档接一档播）、预下载（选中的全部预下载到云端缓存，能看到进度，也能中途停止，云端已下载的段保留）、清已下载（把选中节目的云端整档/片段清掉释放空间，收藏还在，再听时重新下载；要点两次确认）、移到分类（把选中的节目放进某个分类文件夹）。批量工具栏上方有整行「统一下载到手机」：勾选后点它，把勾选的节目统一下载到你指定的手机本地路径（只勾选一档直接存 .m4a 音频文件，勾选多档打包 zip）；没勾选时这个按钮是「打包下载到手机」，打包整个当前分类（含子分类），在节目收藏最外层没勾选则打包全部收藏，整包要点两次确认。批量工具栏上方还有「统一发聊天息屏听」：勾选（单选/多选/全选）后点它，请求点这一下就自动发给 Muse，不用再打开小气泡点发送；点这一下同时自动把写清所选节目名的指令文字拷贝到剪贴板（界面顶部明明白白提示拷贝成功/失败），Muse 在后台把选中的节目按顺序备成 .m4a 文件（空间后台发不了聊天附件，见下面「两种播放方式」），备好清单写在小窗口里；你退出听油管、回 Muse 聊天室粘贴发送，它就逐档先发节目名、再发附件，不拼大文件。自动拷贝没成功时，备好清单下面还有「一键拷贝」按钮手动补救。没拼好的先云端下载拼接，拼好一档备一档。
              </p>
              <p>
                <strong>点播放先出声（边播边下、整档备到内存）：</strong>
                点播放不等整档下到手机才出声：云端已拼好整档的，先播云端整档，同时后台把整档备到手机内存，备好切内存文件接着播（息屏正在播不打断，停住或亮屏时切），之后息屏播放不靠网络；还没拼好的，从当前段边播边下，云端把全部段下齐拼成整档后，当前段播完再一次切完整文件。也可以先预下载（单档或勾选批量），终点是云端缓存：拼好整档保留在云端，100% 就是整档已拼好。关掉空间时云端继续下载拼接，重开看百分比。点「停止预下载」会停掉云端后台任务，已下载好的段保留，再点接着下。下载靠云端解析服务和音频源，暂时抽风时后台持续换实例/格式重试，不会停在失败状态。
              </p>
              <p>
                <strong>下载到手机存到哪里（先分清单档和多选）：</strong>
                单档下载（每档节目行后面的「下载到本地」、播放页的「下载到手机」）存下来直接是一个标准 .m4a 音频文件（真封装的 M4A 容器，不是把裸音频改个名字），点开就能播，不用解压；多选打包 zip 里面的每个 .m4a 也都是标准 .m4a。多选后点「统一下载到手机」（或打包整个分类/全部收藏）存下来是一个 zip 压缩包，<strong>zip 不能直接播放：</strong>要先在「文件」里点这个 zip 解压，解压出「听油管」文件夹后，点里面的 .m4a 节目播。下载一堆 zip 又播不了，就是还没解压。单档点一下就准备整档（还没拼好的先在云端预下载拼接），大文件分块取到手机、进度一块一块往前走（见下面统一下载的大文件说明），备好弹出系统保存面板，文件名就是节目名。默认建议存到：<strong>文件 &gt; 下载（或你在面板里选的位置）&gt; 听油管 &gt; 这档节目所在的分类层级</strong>，比如节目在「学英语 / 听力」分类里，就存到「下载 / 听油管 / 学英语 / 听力」下面；未分类的节目直接放「下载 / 听油管」下面；还没收藏的节目（频道列表、最近播放）按频道名放一层，如「下载 / 听油管 / 频道名」。界面上点下载时也会把这档的建议路径写出来。这个文件夹位置只是建议、方便以后找：你可以按建议建「听油管」和分类文件夹，也可以随便放——全部放同一个位置、放别的文件夹、改文件夹名字都行，不影响播放；打包下载的 zip 解压出来的目录也可以整个移到你喜欢的位置。<br /><strong>下载下来的音频用什么播：</strong>存到手机的是标准 .m4a 音频文件（7.0 起下载前先无损封装成真正的 M4A 容器；以前下载的若在 foobar2000 里报不支持格式/文件损坏，那是旧版把裸音频改名 .m4a 了，重新下载一次就是好的），系统「文件」自带播放可以直接点开听；也可以用 foobar2000、VLC、Infuse、nPlayer 这类播放器打开播（foobar2000 把存好的文件夹加进媒体库扫描就能认出节目）（在「文件」里长按节目文件，选共享，再选 VLC / Infuse / nPlayer；或者在播放器里从「文件」导入这个文件/文件夹），这些原生播放器息屏也能一直播。打包 zip 解压后整个「听油管」文件夹也可以导入 VLC / Infuse / nPlayer，按分类文件夹找节目听。如果「文件」自带播放打不开某一档，换 foobar2000 或 VLC 打开一般就能播。<br />要说明 iPhone 的限制：网页不能直接写进手机文件夹、不能自动建目录，iPhone 也没有安卓那种默认下载目录，所以最后存到哪个位置要在系统保存面板里由你选（选「存储到文件」，再选「下载」或你想要的位置；「听油管」和分类文件夹不存在的话，先在「文件」里建好，或者用下面的打包下载一次得到整套目录）。准备花的时间长时面板可能弹不出来，文件会留在界面底部，点「选保存位置保存到手机」再选一次就行，不用重新准备。<br /><strong>统一下载到手机 / 打包下载到手机（整套分类目录）：</strong>节目清单批量工具栏上方有整行按钮：勾选（单选/多选/全选）后它叫「统一下载到手机」，点一下把勾选的节目音频统一打包下载到你在保存面板指定的手机本地路径；没勾选、在某个分类里点，就打包整个分类（含子分类）；在节目收藏最外层没勾选点，就打包全部收藏。打出来是一个 zip，zip 里面已经按听油管分类层级建好文件夹：听油管 / 分类 / 子分类 / 节目.m4a（空分类也建文件夹，未分类节目直接在「听油管」下面）。建议把 zip 存到「文件 &gt; 下载」，存好后在「文件」里点这个 zip 解压，就得到一整套「听油管」目录，里面的节目可以用系统「文件」自带播放点开听，也可以用 VLC、Infuse、nPlayer 打开播（在「文件」里长按节目文件选共享再选播放器，或在播放器里从「文件」导入这个文件夹），息屏也能播。下载时两条线同时跑：已经拼好整档的节目先开始取到手机，同时还没拼好的节目开始云端预下载拼接，哪档拼好就接着取哪档，不等全部拼完才开始；最后仍打成一个 zip 保存。<strong>大文件取到手机的进度（7.1）：</strong>整档比较大（比如几十 MB 的长节目）时，取到手机这一步改成分块取：每块约 2 MB 逐块取，进度面板的已取字节和百分比会一块一块往前走，总进度先到 70% 表示云端整档已拼好、后面 30% 是取到手机的过程。某一块没取到只重试这一块（面板会写明正在重试第几块），已取到的不用从头来；某种取法挂住超时会自动换下一种取法，不会长时间停在已取 0 B 不动。实在取不到会如实报错，云端整档还在，过一会儿再点一次就行。界面底部有进度面板，明明白白显示：正在取哪一档到手机、同时云端正在预下载拼接哪一档、各档百分比和段数、已取到手机多少档/多少字节、总进度百分之多少，也能取消。全部取完会打 zip 并弹出系统保存面板：你在面板里选位置点保存，这一步系统不给网页进度，面板会写明状态；点完保存、面板返回后，进度面板会提示保存完成（网页看不到你选的位置，请到「文件」里确认），然后记得点 zip 解压再播里面的节目。<br />平时播放的音频还是存在服务端，拼接成整档后只删除片段、整档一直保留在服务端；播放时只把当前一档的完整文件备到手机内存，换节目、听完或退出空间就释放。「下载到手机」只是把整档复制一份到你选的位置，不会删除服务端整档；存到手机的那份也不受服务端上限清理影响。封面小图单独存手机本地：封面只在亮屏取一次，播放界面和锁屏只用本地封面，息屏不向云端取封面；截取画面也只在亮屏点按钮时取。
              </p>
              <p>
                <strong>服务端整档保留、占用和上限：</strong>
                拼接成整档后只删除片段，整档一直保留在服务端；下载到手机用的封装 .m4a 缓存也存在服务端、计入服务端音频总占用，删除整档时一起删。下载到手机或发到聊天都不会删除服务端整档。「音频文件空间管理」顶部写明服务端音频总占用和档数，你可以勾选节目手动删除服务端整档/片段（收藏和已下载到手机的那份保留）。首页右上角小齿轮设置里有「服务端音频总存储上限」（默认 3072MB，即 3GB）和「服务端保存节目上限」（默认 300 档），都可以改，填 0 表示不限制。任一超过上限，就按最早下载的整档先删服务端音频（正在听的不清，收藏保留，下次播放重新下载）。
              </p>
              <p>
                <strong>整档拼好后与源节目变化：</strong>
                分段全部下齐拼成完整文件后，只删除片段、整档一直保留在服务端；下载到手机或发到聊天也不会删除服务端整档，只有你在「音频文件空间管理」手动删除、在分类里点「删除节目」连节目一起删、超过服务端上限自动清理，或源节目内容变化需要重下时才会删。下次播放先播服务端整档、后台备到手机内存。作者后来修改了源节目（比如剪掉或加了内容、时长变了）时，下次播放或预下载重新解析时会比对时长和分段结构，发现对不上，就删除旧整档与残余片段、百分比重置，把这档当没下载过的新节目从零重新下载拼接，跟源节目保持同步。要说明的边界：没法实时感知作者修改，只能在重新解析时发现；如果作者换成时长和分段结构都一样的内容，元数据看不出来，就发现不了。重新解析时解析服务没返回的话，先保留整档照常听，下次再确认。
              </p>
              <p>
                <strong>节目分类（文件夹）：</strong>
                像文件夹一样管理，比如「学英语」「旅游节目」。节目收藏外层能看到未分类的节目和各个分类文件夹，点文件夹进去看里面的节目；列表顶部只留一两行说明，详细说明都在这个小问号里。每一层都能点「新建分类」建文件夹，分类里面还能再建子分类，同一层也可以直接放节目。点进一个分类，上面一排五个按钮，从左到右是「分类改名」「移动分类」「移动节目」「删除分类」「删除节目」：「移动分类」把当前文件夹连同里面的节目、子分类和频道文件夹整体移到节目收藏最外层，或移到任意别的分类下面（不能移到它自己或它下面的子分类里）；「移动节目」针对已勾选的节目，先勾选再点它，选要移到哪个分类（工具栏的「移到分类」是同一个功能）；「删除分类」删掉这个文件夹，里面的节目、子分类和频道文件夹不会删，会回到上一层；「删除节目」删除当前勾选的节目（没勾选会提示先勾选），删除前要再点一次确认，节目收藏、最近播放和服务端那边的内容包括整档、片段、封面一起删掉，删了不能恢复，已下载到手机的那份不受影响，以后再收藏或再播放这档会重新下载。节目收藏最外层没有这一排按钮。只有一个例外：「AI推荐」文件夹在 AI推荐开启时不能改名、移动或删除文件夹，也不能把别的分类或频道文件夹移进去，因为它是 Muse 后台放推荐节目的地方；关掉 AI推荐后就可以改，「移动节目」「删除节目」一直能用，删掉的推荐节目不会被后台又推荐回来。
              </p>
              <p>
                <strong>频道当分类文件夹（频道收藏和频道节目）：</strong>
                频道就当一个分类/文件夹处理。频道收藏页一行一个频道，点一行直接进节目收藏分类那套节目列表界面，不再是单独界面：一样的界面、一样的功能；点行右边的星星取消收藏这个频道（已经收藏的节目和已下载的音频都保留）。一行一档节目（显示最近取到的若干档，可切换按时间新→旧、旧→新）：点节目名称进播放界面，点小三角就在列表里直接播放（不用先勾选，播放中变成两条竖线点它暂停），灰色「预下载」按钮显示云端已下载百分比（100% 整档已拼好变绿），点它预下载到云端缓存，每行后面有「发聊天息屏听」和「下载到本地」，星星单独收藏或取消；勾选（单选/多选/全选）后，上方「统一下载到手机」「统一发聊天息屏听」和工具栏的连续播放、预下载、清已下载、移到分类都和分类里一样能用（只勾选一档统一下载存 .m4a，多档打包 zip，zip 里放在频道名称文件夹下面）。<br />点进频道，上面一排四个按钮，从左到右是「频道改名」「移动分类」「移动节目」「删除分类」：「频道改名」只改听油管里显示的名字，油管上的频道真名不变，填回真名就恢复真名显示；「移动分类」把这个频道文件夹移到某个节目分类下面，移过去后在那个分类里能看到这个频道文件夹、点进去还是这套节目列表，频道收藏里也保留入口并注明它在哪个分类下面，移回「频道收藏顶层」就不放在任何分类下面；「移动节目」针对已勾选的节目，先勾选再点它，选要移到哪个分类——还没收藏的会同时加入节目收藏，已经收藏的移过去，也可以选「以频道名称新建文件夹」或不分类放节目收藏外层；「删除分类」等于取消收藏这个频道，已经收藏的节目、分类和已下载的音频都保留。频道下面没有「删除节目」：频道节目是每次刷出来的、不是记录在服务器上的内容，没什么可删的；分类和频道这两块不是一个完全通用的模块。想删一档已收藏的节目，到节目收藏的分类里勾选它点「删除节目」。<br />在这个频道列表里播放过的节目（点小三角在列表里播，或点节目名称进播放界面播，都算），会自动放进节目收藏「临时分类」下面与频道显示名同名的子分类：临时分类不存在会先建，同名子分类没有就新建一个，已有就用已有的，不重复建。两边看到的是同一档节目，指向同一份云端缓存，所以频道列表和同名子分类里显示的预下载状态一致。这档节目原来如果收藏在别的分类（包括未分类），播放后会移到这个同名子分类，不会留两份；已经在同名子分类里就不再重复加。只浏览列表、勾选没播放、或者只点预下载，都不会自动放进去——播放之后才放。取消收藏后，下次再从这个频道列表里播放，还会自动放回同名子分类。
              </p>
              <p>
                <strong>播放 / 暂停：</strong>
                播放界面点橙色圆角按钮。播放中按钮是两条竖线（暂停图形），暂停时是三角形（播放图形）。从播放界面返回清单或首页不会暂停，声音继续播，在清单行里或底部正在播放栏里可以暂停。当前节目和播放位置会记在手机上：页面万一被系统回收重新加载，会自动回到播放界面和上次位置并尝试续播；如果没自动出声，点一次播放就从那里继续，位置不会丢。
              </p>
              <p>
                <strong>突然跳回首页 / 页面重载后回原位置：</strong>
                你在哪个界面（节目收藏哪个分类、哪个频道文件夹、最近播放、播放页）会单独记在手机上，每次切换都更新，和播放位置分开记。页面万一被系统回收重新加载、或空间重挂载，会等收藏数据取回来后自动回到原来的分类/频道/列表，不会无缘无故跳回首页；如果那个分类或频道已经被删掉，就回到上一层（节目收藏或频道收藏顶层）。你自己点「返回首页」回到首页后，下次打开就停在首页，不会又跳回旧位置。万一还是跳了，首页右上角齿轮设置里的「播放诊断」能看到最近页面错误和异常重载标记，能对上是页面出错还是被系统回收。
              </p>
              <p>
                <strong>没声音怎么办：</strong>
                先结束和 Muse 的语音聊天，再点播放——通话占着声音通道时，网页声音会被压住没声，页面也不能自动挂断通话。
              </p>
              <p>
                <strong>进度：</strong>
                拖动进度条可以跳到任意位置；「−15 秒 / +15 秒」是后退、快进 15 秒。锁屏和耳机上的播放、暂停、快进、后退也能用。
              </p>
              <p>
                <strong>截取画面：</strong>
                播放界面点「截取画面」，封面会换成当前播放位置附近的画面。这是 storyboard 帧（160×90，每约 10 秒一帧），可能和当前声音差几秒，不是逐帧精确截图。截取后可以点「恢复原封面」换回来。
              </p>
              <p>
                <strong>播放方式：</strong>
                声音在云端分段取（第一段 30 秒、第二段 3 分钟、之后每段 5 分钟）。已拼整档点播放先播云端整档出声，后台把整档备到手机内存、备好切内存文件；未拼好边播边下，手机内存里逐段拼接连续声音，云端拼好整档后当前段播完再切完整文件，尽量让息屏时播的是单个连续文件、不靠 JS 切段。万一播放中被系统误判结束、加载出错或位置停住，会自动从停下的位置续播（优先内存文件），位置不会跳回 0；只有真正播到节目结尾才显示听完了。首页右上角齿轮设置里有「播放诊断」，停住时能看停在哪一步、播的是云端流还是内存文件。
              </p>
              <p>
                <strong>两种播放方式（亮屏 / 息屏）：</strong>
                亮屏听就用空间里原来的播放（小三角或播放界面的橙色按钮），边播边下、整档备到手机内存都在空间里完成。息屏想一直不断，有两条真能走通的路。一是「下载到本地」：一键把整档存到手机「文件」，点开用系统播放器（或 VLC、Infuse、nPlayer）播，息屏不断，这是最直接的替代办法，不用回聊天室。二是「发聊天息屏听」。先说清一个容易误会的地方：点这个按钮不是已经发到聊天了，点完只是自动拷贝指令文字、后台备文件，还必须回聊天窗口粘贴发送，Muse 才会发节目名和附件。完整流程是：①点节目行的「发聊天息屏听」（多档先勾选再点「统一发聊天息屏听」），点这一下请求自动发给 Muse 后台备文件（不用再打开小气泡点发送），同时自动把一段指令文字拷贝到剪贴板，文字里写清了所选节目名，界面顶部会明明白白提示拷贝成功还是失败；②退出听油管，回到 Muse 聊天室；③长按输入框粘贴并发送；④当前聊天的 Muse 收到后核对备好的 .m4a 文件（还没备好会等/自己备），逐档先发节目名、再发音频附件到当前聊天，你点附件用 Muse 原生播放器息屏听。不用自己打字说明。要如实说明平台限制：空间后台没有往聊天室发文件附件的工具、也拿不到你当前聊天编号，所以附件没法由空间直接自动发到当前聊天窗口（2026-12-24 实测确认），只有当前聊天里的 Muse 能在对话里发附件，这才需要「拷贝指令→回聊天室粘贴」这一步。iPhone 有时限制网页写剪贴板，自动拷贝可能失败，界面会如实提示：这时等后台备好后打开小气泡，备好清单那条回复下面有「一键拷贝」按钮作补救，点一下手动拷（再失败就长按展开的文字全选拷贝），再回聊天室粘贴发送；也可以改用「下载到本地」。整档已拼好的立即备文件；还没拼好的先云端下载拼接，拼好一档备一档，进度写在小气泡里，Muse 收到短指令后会核对备齐再发（规则见下面「拷贝的指令文字为什么这么短」），所以点完就可以先回聊天室粘贴。以前试过的跳 VLC 等外部播放器播，实测走不通，已经去掉。<br /><strong>拷贝的指令文字为什么这么短：</strong>粘贴到聊天室的那段文字只保留最必要的四样——「把听油管备好的节目发到这个聊天」、文件位置（~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/）、节目清单（节目名+视频 ID）、逐档先发节目名再发附件；详细说明都在这个小问号里，不塞进粘贴内容。Muse 收到这段短指令后按这里的规则办：先核对 chat-audio/ 里每个文件存在且非空（文件名一般是节目名加 .m4a）；还没备好的等一等再核对（云端下载拼接可能要几分钟），或从听油管空间的整档自己备（blobs 里 download/&lt;视频ID&gt;.aac 无损转 .m4a 放到 chat-audio/，不要删除服务端整档）；备齐后按清单顺序逐档发：每档先单独发一条节目名（只发节目名本身），紧接着发该档的 .m4a 音频附件（附件那条不加文字），一档发完再发下一档；不要拼成一个大文件、不要打包、不要额外发总结；哪档备不出来如实告诉你，不假报已发。小气泡备好清单下面的「一键拷贝」补救按钮拷的也是同样的短指令（文件位置只写一次目录，清单是节目名，文件名和节目名对不上时才在那一档后面补文件名）。
              </p>
              <p>
                <strong>做分享链接给亲友：</strong>
                想把一档节目的音频发给亲友、让他们在电脑或手机上点开就能听/下载，点节目行的「做分享链接」（播放页也有同名按钮）。先说清一个容易误会的地方：空间本身生成不了公开
                https
                链接（空间里的文件地址是 Muse
                内部协议，拿到空间外面打不开），所以点这个按钮不是链接已经生成了，点完只是自动拷贝一段指令文字、后台把整档备成
                .m4a
                文件，还必须回聊天窗口粘贴发送，Muse
                才会把链接发回聊天。完整流程是：①点「做分享链接」，点这一下请求自动发给
                Muse
                后台备文件，同时自动把一段指令文字拷贝到剪贴板，文字里写清了节目名，界面顶部会明明白白提示拷贝成功还是失败；②退出听油管，回到
                Muse
                聊天室；③长按输入框粘贴并发送；④当前聊天的 Muse
                收到后核对备好的 .m4a
                文件（还没备好会等/自己备），把音频传到 Muse
                文件存储生成分享链接，把链接和节目名一起发回当前聊天，并说明链接的规矩；⑤你把链接转给亲友（微信、短信都行），亲友在电脑/手机点开就能听、也能下载。链接的规矩要知道：谁拿到链接谁能打开（不用登录、不用装
                Muse），所以只发给信得过的人；链接会过期，过期后点开就失效了，需要的话再点一次「做分享链接」重新生成一条新的。整档还没拼好的，云端先下载拼接、拼好再备文件，所以点完就可以先回聊天室粘贴，Muse
                会核对备齐再做链接。自动拷贝没成功时，界面会如实提示：等后台备好后打开小气泡，备好清单那条回复下面有「一键拷贝」按钮作补救，点一下手动拷（再失败就长按展开的文字全选拷贝），再回聊天室粘贴发送。做分享链接不会删除服务端整档，节目照常留在收藏里听。
                <br />
                <strong>拷贝的分享指令为什么这么短：</strong>
                和发聊天一样，粘贴到聊天室的那段文字只保留最必要的几样——「把听油管备好的节目做成分享链接发给我」、文件位置（~/workspace/ts-spaces/you-guan-yin-pin-ce-shi/chat-audio/）、上传到
                Muse
                文件存储生成分享链接并说明谁拿到谁能打开、会过期、节目清单（节目名+视频
                ID）；详细说明都在这个小问号里，不塞进粘贴内容。Muse
                收到这段短指令后按这里的规则办：先核对 chat-audio/
                里文件存在且非空（文件名一般是节目名加 .m4a）；还没备好的等一等再核对（云端下载拼接可能要几分钟），或从听油管空间的整档自己备（blobs
                里 download/&lt;视频ID&gt;.aac 无损转 .m4a
                放到 chat-audio/，不要删除服务端整档）；备齐后把
                .m4a
                传到 Muse
                文件存储生成分享链接，把节目名和链接一起发到当前聊天，并说明谁拿到链接谁能打开、链接会过期（过期时间以生成时
                Muse
                说的为准）；备不出来或链接生成不了，如实告诉你，不假报已生成。
              </p>
              <p>
                <strong>网络不稳时：</strong>
                取段偶尔碰上网络或解析服务抽风，不用你管：云端后台持续换实例/格式重试，界面显示进度；整档已备到手机内存后，息屏播放不靠网络。也可以先批量预下载到云端缓存再听。
              </p>
              <p>
                <strong>播放界面的收藏按钮：</strong>
                点「收藏节目」把这档节目放进节目收藏，点「收藏频道」把这个频道放进频道收藏；再点一次取消。
              </p>
              <p>
                <strong>AI推荐：</strong>
                首页右上角齿轮的设置里有「允许 AI
                推荐」，默认勾选。勾选下面有一个输入框「想让 AI
                推荐什么样的节目？」，你可以把要求写在里面，比如慢速英语、时事谈话，或者某个频道更新了新节目时优先推给你；保存后，每天推荐时
                Muse
                先看这个框、按你写的条件搜索油管。框空着不写，就根据你收藏的节目和频道、你的收听习惯推荐。找到的节目放进节目收藏最外层的「AI推荐」文件夹，每档节目下面写了推荐理由；主界面上面有一行滚动的信息行，告诉你最近（比如昨天）为你添加了什么节目、还有几档没看，点信息行就打开这个文件夹。想马上找一次，进「AI推荐」文件夹点「现在找一找」。不喜欢的节目点星星取消收藏，以后不会再推荐同一档。不想用了，在设置里取消勾选「允许
                AI 推荐」并保存，后台就不再添加，已推荐的节目保留不动。
                <br />
                这个推荐是空间自带的，默认开启：空间建好时每天运行的任务就装好了，不用你再说话启用，第一次打开就已经在为你找节目。取消勾选「允许
                AI 推荐」即停止。如果发现它一直没有自动推荐，可以让你的 Muse
                按项目 README 的说明检查一下每天的任务装好没有。
              </p>
              <p>
                <strong>服务端上限与设置：</strong>
                首页右上角的齿轮是设置：「服务端音频总存储上限」默认 3072MB（3GB）、「服务端保存节目上限」默认 300 档，都可以改，填 0 表示不限制；只算服务端音频文件。超过任一上限按最早下载的整档先删服务端音频，收藏不受影响。保存设置后立刻按新上限清理并写明删了多少档。
              </p>
              <p>
                <strong>音频文件空间管理：</strong>
                首页输入框下面一行最右边的按钮点进去，管理服务端整档/片段：顶部写明服务端音频总占用、档数和上限；下面列出服务端已有音频文件的节目（整档或片段，按大小从大到小，每行写状态和大小）。勾选多档后可以「删除服务端整档/片段」（两步确认，收藏保留，已下载到手机的那份不受影响）。手机内存里的播放副本不在这里管，退出空间自动释放。
              </p>
              <div>
                <p>
                  <strong>跟 Muse 聊天能办什么（聊天气泡）：</strong>
                  每个界面上都有一个橙色小气泡，按住可以拖到顺手的位置，位置会记住。点气泡，聊天小窗口从屏幕底部刷出来，占屏幕约五分之二高，虚拟键盘弹出来时小窗口会整体往上顶到键盘上方。在里面打字，或者点虚拟键盘上的小话筒语音输入，就能跟
                  Muse 说话，让它替你操作听油管。回到 Muse
                  聊天界面直接语音或打字跟它说，办的也是同样的事，区别只是入口。边听节目边在小窗口里说，不影响播放；你说的话（包括语音识别出来的文字）和
                  Muse
                  的回复按先后顺序显示在同一条时间线里。小窗口开着就一直开着，不会自己收回去；没发出去的话也会留着。聊完点右上角的向下箭头收回去变回气泡，Muse
                  有新回复时气泡上会显示数字。具体能让它办这些事：
                </p>
                <ul className="mt-2 list-disc space-y-2 pl-5">
                  <li>
                    <strong>查现在有什么：</strong>
                    「我收藏了哪些频道？」「节目收藏里有几档，都在哪些分类？」「我最近听了什么？」「AI推荐最近给我加了什么？」「哪些节目占的音频空间最大？」
                  </li>
                  <li>
                    <strong>收藏节目：</strong>
                    把节目链接发给 Muse，说「把这档收藏了」；也可以只说想听什么，让
                    Muse
                    上网找真实节目、核实后再收藏，比如「帮我找一档适合散步听的慢速英语节目，收藏起来」。还能指定放哪：「收藏到『学英语』分类里」，分类还没有的话会新建。
                  </li>
                  <li>
                    <strong>收藏或取消频道、节目：</strong>
                    「把『某某』频道加到频道收藏」——给频道链接、@名字或准确的频道名都行；同名的频道分不清时，Muse
                    会先问你确认，不会乱加。取消也一样：「把『某某』频道从频道收藏里去掉」「把刚才那档节目取消收藏」。
                  </li>
                  <li>
                    <strong>整理分类：</strong>
                    新建、改名、删除分类和子分类，把节目批量移动，比如「建一个『旅游节目』分类，把未分类里讲旅行的节目都移进去」「把『学英语』改名叫『英语听力』」。
                  </li>
                  <li>
                    <strong>批量收频道节目：</strong>
                    「看看我收藏的频道最近更新了什么，把最新的三档收藏起来」「把『某某』频道最近的节目都收进一个以频道名命名的文件夹」。
                  </li>
                  <li>
                    <strong>AI推荐：</strong>
                    开关和条件都能说，不用自己去设置里填：「以后多给我推荐时事谈话，少推音乐」（Muse
                    会把这句话写进推荐条件框）；「清空推荐条件」；「现在就给我找几档新节目」；「关掉
                    AI 推荐」或「打开 AI 推荐」。
                  </li>
                  <li>
                    <strong>设置和云端缓存：</strong>
                    「把服务端音频总存储上限改成 5GB」「服务端最多留 500 档」「把占空间最大的那档服务端整档删掉，收藏保留」。改上限后会按新上限按最早下载的整档先删服务端音频。
                  </li>
                  <li>
                    <strong>改这个空间本身：</strong>
                    想加功能、改界面、哪里不好用，都可以直接说，比如「节目清单的字再大一点」。这类要改版，Muse
                    会先跟你确认再改，做好后版本号加
                    0.1，不是说完立刻就变。
                  </li>
                </ul>
                <p className="mt-2">
                  <strong>怎么说最省事：</strong>
                  一句话说清三件事——做什么、哪档节目或哪个频道（有链接最准，没链接就说准确名称）、放到哪里。说不清也没关系，Muse
                  会问你确认再办；办完回复里会写明加了什么、放进了哪个分类，没办成也会说明原因。
                </p>
                <p className="mt-2">
                  <strong>聊天替不了你点的：</strong>
                  播放 / 暂停、拖进度、快进后退、截取画面，这些直接点界面上的按钮；预下载在节目清单或频道节目列表里点灰色「预下载」按钮，节目清单里还能勾选后批量「预下载」，终点都是云端缓存；行后面的「下载到本地」、播放页的「下载到手机」、批量工具栏上方的「统一下载到手机」都在界面上点，存到手机「文件」的位置要在系统保存面板里你自己选，聊天替不了这一步。空间里也不能直接打开
                  Muse
                  语音聊天，想语音聊要回聊天界面点语音图标；小窗口里用键盘小话筒语音输入，同样能让它办事。
                </p>
              </div>
              <p>
                <strong>换节目：</strong>
                回首页粘贴新的油管链接点「确定」；或者在节目清单、频道节目列表、最近播放里点一档。
              </p>
            </div>
            <button
              type="button"
              className="mt-5 w-full rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)]"
              onClick={() => setShowHelp(false)}
            >
              知道了
            </button>
          </div>
        </div>
      )}
      {showSettings && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label="设置"
          onClick={() => setShowSettings(false)}
        >
          <div
            className="max-h-[86dvh] w-full max-w-2xl overflow-y-auto rounded-t-[18px] bg-[var(--surface)] p-5 pb-safe text-[var(--text)] sm:rounded-[18px]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-bold">设置</h2>
              <button
                type="button"
                aria-label="关闭设置"
                className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface2)] text-xl font-bold"
                onClick={() => setShowSettings(false)}
              >
                ×
              </button>
            </div>
            <p className="mt-3 text-base leading-relaxed text-[var(--dim)]">
              节目音频存在服务端：拼接成整档后只删除片段，整档一直保留在服务端；下载到手机或发到聊天都不会删除服务端整档。点播放先播服务端整档出声，后台把整档备到手机内存、备好切内存文件接着播，退出空间释放；用「下载到手机」存到「文件」的那份不受这里上限影响。下面两个上限只算服务端音频，任意一个超过就按最早下载的整档先删服务端音频；收藏不受影响，再听时重新下载。填
              0 表示不限制。
            </p>
            <div className="mt-4 rounded-[10px] bg-[var(--bg)] px-3 py-3">
              <label
                htmlFor="ai-recommend-enabled"
                className="flex cursor-pointer items-start gap-3"
              >
                <input
                  id="ai-recommend-enabled"
                  type="checkbox"
                  aria-label="允许 AI 推荐"
                  className="mt-1 h-6 w-6 shrink-0"
                  style={{ accentColor: "var(--accent)" }}
                  checked={aiRecommendChecked}
                  onChange={(e) => setAiRecommendChecked(e.target.checked)}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-lg font-bold">
                    <span className="text-[var(--accent)]">
                      <SparklesIcon size={20} />
                    </span>
                    允许 AI 推荐
                  </span>
                  <span className="mt-0.5 block text-base leading-relaxed text-[var(--dim)]">
                    默认勾选，空间自带每天一次的后台任务，不用再说话启用。勾上后，Muse
                    每天在后台为你搜索油管节目，放进节目收藏最外层的「AI推荐」文件夹；主界面有一行信息行提醒你新添加了什么。取消勾选并保存后，后台不再添加，已推荐的节目保留不动。
                  </span>
                </span>
              </label>
              <label
                htmlFor="ai-recommend-criteria"
                className="mt-4 block text-base font-semibold"
              >
                想让 AI 推荐什么样的节目？
              </label>
              <textarea
                {...FIELDS.updateSettings.aiRecommendCriteria}
                id="ai-recommend-criteria"
                aria-label="AI 推荐条件，描述想让 AI 推荐什么样的节目或频道"
                className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3 py-3 text-lg leading-relaxed"
                rows={3}
                placeholder="比如：慢速英语听力、时事谈话节目；我收藏的频道更新了新节目时，优先推给我。不要太长的。"
                value={aiCriteriaText}
                onChange={(e) => {
                  aiCriteriaDirtyRef.current = true;
                  setAiCriteriaText(e.target.value);
                }}
              />
              <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                在这里写下你的要求，保存后，每天推荐时 Muse
                先看这个框、按你写的条件找节目。框空着不写，就按你收藏的节目、频道和收听习惯推荐。想改随时回来改，清空就是取消条件。
              </p>
            </div>
            {settingsQuery.isPending ? (
              <p className="mt-4 text-lg text-[var(--dim)]">正在取当前设置…</p>
            ) : settingsQuery.isError || !settingsQuery.data ? (
              <p role="alert" className="mt-4 text-lg text-[var(--bad)]">
                当前设置这次没取到，关掉再打开试试。
              </p>
            ) : (
              <>
                <p className="mt-4 rounded-[10px] bg-[var(--bg)] px-3 py-2 text-base leading-relaxed">
                  服务端现在存了 {settingsQuery.data.cachedProgramCount}{" "}
                  档节目的音频，共 {fmtBytes(settingsQuery.data.cachedBytes)}
                  。播放时整档只备一份到手机内存，退出空间释放；封面小图存手机本地，息屏不取云端封面。
                </p>
                <label
                  htmlFor="cache-limit"
                  className="mt-5 block text-base font-semibold"
                >
                  服务端音频总存储上限（MB）
                </label>
                <input
                  {...FIELDS.updateSettings.cacheLimitMb}
                  id="cache-limit"
                  aria-label="服务端音频总存储上限，单位 MB，0 表示不限制"
                  className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-3 py-3 text-lg tabular-nums"
                  value={cacheLimitText}
                  onChange={(e) => setCacheLimitText(e.target.value)}
                  inputMode="numeric"
                />
                <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                  只算服务端音频文件（整档+片段）。默认{" "}
                  {settingsQuery.data.defaultCacheLimitMb} MB（3GB）。音频约
                  50kbps，一小时节目约 22 MB。填 0 表示不限制。
                </p>
                <label
                  htmlFor="program-limit"
                  className="mt-5 block text-base font-semibold"
                >
                  服务端保存节目上限（档）
                </label>
                <input
                  {...FIELDS.updateSettings.programLimit}
                  id="program-limit"
                  aria-label="服务端保存节目上限，单位档，0 表示不限制"
                  className="mt-2 w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-3 py-3 text-lg tabular-nums"
                  value={programLimitText}
                  onChange={(e) => setProgramLimitText(e.target.value)}
                  inputMode="numeric"
                />
                <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                  默认 {settingsQuery.data.defaultProgramLimit}{" "}
                  档。服务端音频总存储或节目数任意一个超过上限，就按最早下载的整档先删服务端音频（正在听的不清，收藏保留，下次播放重新下载）。也可以在「音频文件空间管理」里手动勾选删除服务端整档/片段。
                </p>
                {settingsError && (
                  <p role="alert" className="mt-3 text-base text-[var(--bad)]">
                    {settingsError}
                  </p>
                )}
                {settingsNote && (
                  <p role="status" className="mt-3 text-base">
                    {settingsNote}
                  </p>
                )}
                <button
                  type="button"
                  className="mt-5 w-full rounded-[12px] bg-[var(--accent)] py-3 text-lg font-bold text-[var(--on-accent)] disabled:opacity-50"
                  disabled={updateSettings.isPending}
                  onClick={saveSettings}
                >
                  {updateSettings.isPending ? "正在保存…" : "保存设置"}
                </button>
              </>
            )}
            <div className="mt-6 rounded-[10px] bg-[var(--bg)] px-3 py-3">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-lg font-bold">播放诊断</h3>
                {(stallEventsView.length > 0 ||
                  lastErrorView ||
                  abnormalReloadView) && (
                  <button
                    type="button"
                    aria-label="清空播放诊断记录"
                    className="rounded-full bg-[var(--surface2)] px-3 py-1.5 text-sm font-semibold"
                    onClick={() => {
                      try {
                        localStorage.removeItem("yg-stall-events-v1");
                        localStorage.removeItem("youguan-last-error");
                        localStorage.removeItem(ABNORMAL_RELOAD_KEY);
                      } catch {
                        // 忽略
                      }
                      setStallEventsView([]);
                      setLastErrorView(null);
                      setAbnormalReloadView(null);
                    }}
                  >
                    清空记录
                  </button>
                )}
              </div>
              <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                息屏停住、自动恢复、切到手机内存文件等关键一步都记在这里（只记时间和位置，不记声音）。复测时如果又停了，打开这里看最近几条：息屏时播的是云端文件还是手机内存文件、缓冲备到哪一秒、停住是哪一种、亮屏后怎么续的。
              </p>
              <div className="mt-2 space-y-2">
                <div className="rounded-[8px] bg-[var(--surface)] px-3 py-2 text-sm leading-relaxed">
                  <span className="font-semibold">最近页面错误</span>
                  {lastErrorView ? (
                    <span className="block text-[var(--dim)]">
                      {lastErrorView.at
                        ? new Date(lastErrorView.at).toLocaleString("zh-CN", {
                            month: "numeric",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                            second: "2-digit",
                          })
                        : ""}
                      {lastErrorView.view
                        ? ` · 当时在${viewLabel(lastErrorView.view as View)}`
                        : ""}
                      {lastErrorView.positionSec > 0
                        ? ` · 播放位置 ${fmt(lastErrorView.positionSec)}`
                        : ""}
                      <span className="block break-words text-[var(--bad)]">
                        {lastErrorView.message}
                      </span>
                    </span>
                  ) : (
                    <span className="block text-[var(--dim)]">无记录。</span>
                  )}
                </div>
                <div className="rounded-[8px] bg-[var(--surface)] px-3 py-2 text-sm leading-relaxed">
                  <span className="font-semibold">异常重载标记</span>
                  {abnormalReloadView ? (
                    <span className="block text-[var(--dim)]">
                      {new Date(abnormalReloadView.at).toLocaleString("zh-CN", {
                        month: "numeric",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                        second: "2-digit",
                      })}
                      {abnormalReloadView.fromView
                        ? ` · 重载前在${viewLabel(abnormalReloadView.fromView as View)}`
                        : ""}
                      {abnormalReloadView.detail
                        ? ` · ${abnormalReloadView.detail}`
                        : ""}
                    </span>
                  ) : (
                    <span className="block text-[var(--dim)]">
                      无记录。页面被系统回收重载、或没正常退出就重开时，这里会记一条。
                    </span>
                  )}
                </div>
              </div>
              {stallEventsView.length === 0 ? (
                <p className="mt-2 text-base text-[var(--dim)]">
                  还没有记录。播一档节目、息屏听一会儿再回来打开设置，这里就会有记录。
                </p>
              ) : (
                <ul className="mt-2 space-y-2">
                  {stallEventsView.map((ev, i) => (
                    <li
                      key={`${ev.at ?? ""}-${i}`}
                      className="rounded-[8px] bg-[var(--surface)] px-3 py-2 text-sm leading-relaxed"
                    >
                      <span className="font-semibold">
                        {ev.kind
                          ? (STALL_KIND_LABELS[ev.kind] ?? ev.kind)
                          : "事件"}
                      </span>
                      <span className="text-[var(--dim)]">
                        {" · "}
                        {ev.at
                          ? new Date(ev.at).toLocaleString("zh-CN", {
                              month: "numeric",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })
                          : ""}
                        {ev.version ? ` · 版本 ${ev.version}` : ""}
                        {ev.visibility === "hidden"
                          ? " · 息屏时"
                          : ev.visibility === "visible"
                            ? " · 亮屏时"
                            : ""}
                      </span>
                      <span className="block text-[var(--dim)]">
                        {ev.title ? `${ev.title} · ` : ""}
                        位置{" "}
                        {fmt(ev.positionSec ?? ev.currentTime ?? 0)}
                        {ev.merged
                          ? ev.mergedLocal
                            ? " · 手机内存完整文件"
                            : " · 云端完整文件（边播边拉流）"
                          : " · 分段播放"}
                        {ev.bufferedEndSec != null
                          ? ` · 缓冲备到 ${fmt(ev.bufferedEndSec)}`
                          : ""}
                        {ev.paused != null
                          ? ev.paused
                            ? " · 播放器已暂停"
                            : " · 播放器在播"
                          : ""}
                        {ev.detail ? ` · ${ev.detail}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
