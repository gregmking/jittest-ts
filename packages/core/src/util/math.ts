/** Rounds to 4 decimal places (stable, reproducible score serialization). */
export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function clamp01(n: number): number {
  return clamp(n, 0, 1);
}
