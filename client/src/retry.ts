/** 单次请求看门狗的默认时限：取一段音频（约 5 分钟、数 MB）服务端要
 *  云端下载+重打包+存缓存，正常几秒到十几秒；超过慢提示时限先在界面
 *  说明「还在取、稍后自动重试」，超过超时时限就判定这次请求挂住，
 *  不再无限等下去，自动退避重试续下（已下载好的段不会重下）。 */
export const REQUEST_TIMEOUT_MS = 60_000;
export const REQUEST_SLOW_NOTICE_MS = 18_000;
/** 整档本地拼接时把已缓存分段逐段拉到手机：数 MB 文件在慢网络上
 *  本来就可能要久一点，给更宽的时限，但同样不能无限挂住。 */
export const WHOLE_SEGMENT_FILE_TIMEOUT_MS = 90_000;
export const WHOLE_SEGMENT_FILE_SLOW_NOTICE_MS = 25_000;
/** 服务端拼整档（本地拼接失败时的兜底）可能要逐段取回，给最宽时限。 */
export const MERGE_TIMEOUT_MS = 120_000;
export const MERGE_SLOW_NOTICE_MS = 25_000;

export type RetryReason = "timeout" | "error" | "result";

export class RetryTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`request timed out after ${timeoutMs}ms`);
    this.name = "RetryTimeoutError";
  }
}

export class RetryCancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "RetryCancelledError";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type CallWithRetryOptions<T> = {
  delays: number[];
  shouldRetry?: (result: T) => boolean;
  isCancelled?: () => boolean;
  /** 每次重试前调用（attempt 从 1 开始），reason 说明为什么重试：
   *  timeout = 上一次请求等太久判定挂住，error = 请求出错，
   *  result = 服务端明确返回失败。界面据此显示「正在自动重试」。 */
  onRetry?: (attempt: number, reason: RetryReason) => void;
  /** 单次请求超过 slowNoticeMs 还没回来时调用一次，让界面先说明
   *  还在取、不是卡死；超过 timeoutMs 仍没回来就放弃这次请求重试。 */
  onSlow?: (attempt: number) => void;
  timeoutMs?: number;
  slowNoticeMs?: number;
};

/** 跑一次请求并套看门狗：超时判定挂住（底层请求可能还在服务端跑，
 *  它若后来成功、段会进缓存，重试时直接命中缓存，不重复下载）；
 *  用户点了停止/换了节目（isCancelled）也立刻脱身，不等请求回来。 */
function attemptWithWatchdog<T>(
  fn: (attempt: number) => Promise<T>,
  opts: CallWithRetryOptions<T>,
  attempt: number,
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const slowNoticeMs = opts.slowNoticeMs ?? REQUEST_SLOW_NOTICE_MS;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let cancelTimer: ReturnType<typeof setInterval> | null = null;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      if (cancelTimer) clearInterval(cancelTimer);
      settle();
    };
    if (slowNoticeMs > 0 && slowNoticeMs < timeoutMs) {
      timers.push(
        setTimeout(() => {
          if (!settled) opts.onSlow?.(attempt);
        }, slowNoticeMs),
      );
    }
    if (timeoutMs > 0) {
      timers.push(
        setTimeout(() => {
          finish(() => reject(new RetryTimeoutError(timeoutMs)));
        }, timeoutMs),
      );
    }
    if (opts.isCancelled) {
      cancelTimer = setInterval(() => {
        if (opts.isCancelled?.()) {
          finish(() => reject(new RetryCancelledError()));
        }
      }, 400);
    }
    Promise.resolve()
      .then(() => fn(attempt))
      .then(
        (result) => finish(() => resolve(result)),
        (err: unknown) => finish(() => reject(err)),
      );
  });
}

/** 退避重试 + 看门狗：网络偶发失败、服务端明确失败、或单次请求
 *  挂住超时，都自动再试，不一次失败/一次挂住就停在原地假死。
 *  delays 是每次重试前的等待毫秒；shouldRetry 返回 false 的结果
 *  直接返回（如服务端明确说没有这一段）；isCancelled 返回 true
 *  时立刻停止重试（如用户点了停止、换了节目）。 */
export async function callWithRetry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: {
    delays: number[];
    shouldRetry?: (result: T) => boolean;
    isCancelled?: () => boolean;
    onRetry?: (attempt: number, reason: RetryReason) => void;
    onSlow?: (attempt: number) => void;
    timeoutMs?: number;
    slowNoticeMs?: number;
  },
): Promise<T> {
  let lastError: unknown = null;
  let lastReason: RetryReason = "error";
  for (let attempt = 0; attempt <= opts.delays.length; attempt += 1) {
    if (attempt > 0) {
      opts.onRetry?.(attempt, lastReason);
      await sleep(opts.delays[attempt - 1] ?? 1000);
      if (opts.isCancelled?.()) throw new RetryCancelledError();
    }
    try {
      const result = await attemptWithWatchdog(fn, opts, attempt);
      if (attempt === opts.delays.length || !opts.shouldRetry?.(result)) {
        return result;
      }
      lastError = null;
      lastReason = "result";
    } catch (err) {
      if (err instanceof RetryCancelledError) throw err;
      lastError = err;
      lastReason = err instanceof RetryTimeoutError ? "timeout" : "error";
      if (attempt === opts.delays.length) throw err;
    }
    if (opts.isCancelled?.()) throw new RetryCancelledError();
  }
  throw lastError ?? new Error("cancelled");
}
