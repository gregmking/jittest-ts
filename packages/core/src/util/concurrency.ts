/**
 * Maps `items` through `fn` with at most `limit` promises in flight, preserving input order.
 * Rejects with the first error (remaining in-flight work is allowed to settle).
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

/** Creates a FIFO semaphore allowing at most `limit` concurrent tasks (shared across callers). */
export function createLimiter(limit: number): Limiter {
  const max = Math.max(1, Math.floor(limit) || 1);
  let active = 0;
  const queue: (() => void)[] = [];

  // A released slot is handed directly to the next waiter, so no newcomer can overtake it.
  const acquire = (): Promise<void> => {
    if (active < max) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => queue.push(resolve));
  };
  const release = (): void => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };

  return async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };
}
