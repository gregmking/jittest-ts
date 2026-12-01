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
