/**
 * Single source of truth for CLI defaults (D28). Help text, the GitHub Action docs, and every
 * command's fallback read these values, so a default can never differ between entry points.
 */
export const RUN_DEFAULTS = Object.freeze({
  strategy: 'both',
  maxCandidates: 6,
  maxBaseRepairs: 1,
  maxSurfaced: 3,
  confirm: 2,
  timeoutMs: 30_000,
  llmTimeoutMs: 180_000,
  llmConcurrency: 4,
  surfaceThreshold: 0.7,
  rubfakeWeight: 0.25,
  dockerPidsLimit: 256,
  benchmarkConcurrency: 2,
} as const);
