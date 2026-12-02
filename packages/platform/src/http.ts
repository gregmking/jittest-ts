/**
 * Transport-level retry primitives shared by every outbound HTTP client in the workspace (LLM
 * providers, the GitHub REST helper): exponential backoff with full jitter, `Retry-After`
 * parsing, cancellable sleeps, and a `fetch` wrapper with per-attempt timeouts (D29).
 */

export interface RetryPolicy {
  /** Retries after the first attempt (default 3). */
  maxRetries: number;
  /** Base delay for exponential backoff with full jitter (default 500ms). */
  baseDelayMs: number;
  /** Upper bound for any single delay, including `Retry-After` (default 20s). */
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({
  maxRetries: 3,
  baseDelayMs: 500,
  maxDelayMs: 20_000,
});

/** HTTP statuses worth retrying: timeouts, conflicts, rate limits, and transient server errors. */
export const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  408, 409, 425, 429, 500, 502, 503, 504, 529,
]);

/** Parses `Retry-After` (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function isAbortLike(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/** undici network failures surface as `TypeError: fetch failed` (ECONNRESET, ENOTFOUND, ...). */
export function isTransientNetworkError(err: unknown): boolean {
  return !isAbortLike(err) && err instanceof TypeError;
}

export function backoffDelay(
  attempt: number,
  policy: RetryPolicy,
  retryAfterMs: number | undefined,
): number {
  if (retryAfterMs !== undefined) return Math.min(policy.maxDelayMs, retryAfterMs);
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.floor(Math.random() * ceiling);
}

export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Combines an optional caller signal with an optional per-attempt timeout. */
export function attemptSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  const timeout =
    timeoutMs !== undefined && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signals = [signal, timeout].filter((s): s is AbortSignal => s !== undefined);
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

export interface FetchWithRetryOptions {
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout (headers only; callers read bodies themselves). */
  timeoutMs?: number;
  signal?: AbortSignal;
  retry?: Partial<RetryPolicy>;
}

/**
 * `fetch` with per-attempt timeouts and backoff on retryable statuses (honoring `Retry-After`)
 * and transient network errors. Non-retryable responses are returned as-is for the caller to
 * inspect; the last retryable response is returned when retries are exhausted.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: FetchWithRetryOptions = {},
): Promise<Response> {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  const fetchImpl = options.fetchImpl ?? fetch;
  for (let attempt = 0; ; attempt++) {
    const signal = attemptSignal(options.signal, options.timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, ...(signal !== undefined ? { signal } : {}) });
    } catch (err) {
      if (
        attempt >= policy.maxRetries ||
        !isTransientNetworkError(err) ||
        options.signal?.aborted
      ) {
        throw err;
      }
      await sleep(backoffDelay(attempt, policy, undefined), options.signal);
      continue;
    }
    if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt >= policy.maxRetries) return res;
    await res.body?.cancel().catch(() => undefined);
    await sleep(
      backoffDelay(attempt, policy, parseRetryAfter(res.headers.get('retry-after'))),
      options.signal,
    );
  }
}
