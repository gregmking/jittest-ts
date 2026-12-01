import type { LlmTokenUsage } from '../contracts/llm.js';

export const ZERO_USAGE: Readonly<LlmTokenUsage> = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
});

/** Adds two token usage records (treating `undefined` as zero). */
export function addUsage(a: LlmTokenUsage, b: LlmTokenUsage | undefined): LlmTokenUsage {
  if (!b) return { inputTokens: a.inputTokens, outputTokens: a.outputTokens };
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** Sums any number of (possibly missing) usage records. */
export function sumUsage(items: Iterable<LlmTokenUsage | undefined>): LlmTokenUsage {
  let total: LlmTokenUsage = { ...ZERO_USAGE };
  for (const item of items) total = addUsage(total, item);
  return total;
}
