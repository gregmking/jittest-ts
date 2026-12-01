import { LIMITS, truncate } from '@jittest-ts/core';
import type { z } from 'zod';

export type FetchLike = typeof fetch;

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
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([
  408, 409, 425, 429, 500, 502, 503, 504, 529,
]);

export class LlmHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | undefined,
  ) {
    super(message);
    this.name = 'LlmHttpError';
  }
}

/** Parses `Retry-After` (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function isAbortLike(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

function isRetryable(err: unknown): boolean {
  if (err instanceof LlmHttpError) return RETRYABLE_STATUSES.has(err.status);
  if (isAbortLike(err)) return false;
  // undici network failures surface as `TypeError: fetch failed` (ECONNRESET, ENOTFOUND, ...)
  return err instanceof TypeError;
}

function backoffDelay(
  attempt: number,
  policy: RetryPolicy,
  retryAfterMs: number | undefined,
): number {
  if (retryAfterMs !== undefined) return Math.min(policy.maxDelayMs, retryAfterMs);
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return Math.floor(Math.random() * ceiling);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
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

export interface PostJsonOptions<S extends z.ZodTypeAny> {
  provider: string;
  model: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  /** Response schema (validated instead of trusting an unchecked cast). */
  schema: S;
  fetchImpl: FetchLike;
  /** Per-attempt timeout covering headers and body. */
  timeoutMs?: number;
  signal?: AbortSignal;
  retry?: Partial<RetryPolicy>;
}

/**
 * POSTs JSON with per-attempt timeouts, cooperative cancellation, exponential backoff with full
 * jitter (honoring `Retry-After`) on transient failures, and Zod validation of the response body.
 * Errors are wrapped as `[provider:model] LLM request failed after Nms: ...`.
 */
export async function postJson<S extends z.ZodTypeAny>(
  options: PostJsonOptions<S>,
): Promise<z.infer<S>> {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  const start = Date.now();
  const path = new URL(options.url).pathname;

  /** Uniform `[provider:model]` error; cancellations keep the `AbortError` name for callers. */
  const wrap = (err: unknown): Error => {
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(
      `[${options.provider}:${options.model}] LLM request failed after ${Date.now() - start}ms: ${msg}`,
      { cause: err },
    );
    if (err instanceof Error && err.name === 'AbortError') wrapped.name = 'AbortError';
    return wrapped;
  };

  for (let attempt = 0; ; attempt++) {
    const timeoutSignal =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? AbortSignal.timeout(options.timeoutMs)
        : undefined;
    const signals = [options.signal, timeoutSignal].filter((s): s is AbortSignal => !!s);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    try {
      const res = await options.fetchImpl(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...options.headers },
        body: JSON.stringify(options.body),
        ...(signal !== undefined ? { signal } : {}),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new LlmHttpError(
          `HTTP ${res.status} from ${path}: ${truncate(errText, LIMITS.httpErrorBody)}`,
          res.status,
          parseRetryAfter(res.headers.get('retry-after')),
        );
      }
      const json: unknown = await res.json();
      const parsed = options.schema.safeParse(json);
      if (!parsed.success) {
        throw new Error(
          `Unexpected response shape from ${path}: ${truncate(parsed.error.message, LIMITS.httpErrorBody)}`,
        );
      }
      return parsed.data as z.infer<S>;
    } catch (err) {
      const canRetry = attempt < policy.maxRetries && isRetryable(err) && !options.signal?.aborted;
      if (!canRetry) throw wrap(err);
      const retryAfter = err instanceof LlmHttpError ? err.retryAfterMs : undefined;
      try {
        await sleep(backoffDelay(attempt, policy, retryAfter), options.signal);
      } catch (abortErr) {
        // Cancelled while backing off: same error shape as every other transport failure.
        throw wrap(abortErr);
      }
    }
  }
}
