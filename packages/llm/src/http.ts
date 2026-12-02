import { LIMITS, truncate } from '@jittest-ts/core';
import {
  DEFAULT_RETRY_POLICY,
  RETRYABLE_HTTP_STATUSES,
  attemptSignal,
  backoffDelay,
  isTransientNetworkError,
  parseRetryAfter,
  sleep,
  type RetryPolicy,
} from '@jittest-ts/platform';
import type { z } from 'zod';

export type FetchLike = typeof fetch;
export type { RetryPolicy };
export { DEFAULT_RETRY_POLICY, parseRetryAfter };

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

function isRetryable(err: unknown): boolean {
  if (err instanceof LlmHttpError) return RETRYABLE_HTTP_STATUSES.has(err.status);
  return isTransientNetworkError(err);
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
    const signal = attemptSignal(options.signal, options.timeoutMs);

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
