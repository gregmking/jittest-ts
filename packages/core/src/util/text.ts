/**
 * Centralized size limits for excerpts persisted in receipts/reports or embedded in prompts.
 * Schema `.max()` bounds reference these so producers and validators can never drift apart.
 */
export const LIMITS = {
  /** Raw stack / failure message stored per classified error. */
  rawStack: 4000,
  /** Human-readable error message stored per classified error. */
  errorMessage: 1000,
  /** stdout/stderr excerpt stored per revision run. */
  processOutputExcerpt: 4000,
  /** HTTP error body included in LLM transport errors. */
  httpErrorBody: 400,
  /** RubFake finding evidence. */
  findingEvidence: 300,
  /** AST signal evidence (single expression). */
  signalEvidence: 200,
  /** Judge rationale stored per vote. */
  judgeRationale: 1200,
  /** BASE declaration excerpt stored per changed symbol. */
  baseSourceExcerpt: 3500,
  /** Hard schema bound on `baseSourceExcerpt` (excerpt + truncation marker). */
  baseSourceExcerptMax: 4000,
  /** Referenced type declaration snippet. */
  typeSnippet: 1200,
  /** BASE implementation embedded per symbol in generation prompts. */
  promptSymbolBody: 2500,
  /** Related test excerpt embedded in generation prompts. */
  promptRelatedTest: 1500,
  /** PR description embedded in prompts. */
  promptPrBody: 2000,
  /** BASE collection error embedded in the repair prompt. */
  repairErrorExcerpt: 3000,
} as const;

export const TRUNCATION_MARKER = '\n// ...truncated';

/** Truncates to `max` characters, appending `marker` only when truncation occurred. */
export function truncate(text: string, max: number, marker = ''): string {
  return text.length > max ? `${text.slice(0, max)}${marker}` : text;
}

/** Collapses all whitespace runs into single spaces and trims. */
export function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Whitespace-compacted, ellipsis-terminated single-line excerpt (used for evidence strings). */
export function compactExcerpt(text: string, max: number = LIMITS.signalEvidence): string {
  const compact = compactWhitespace(text);
  return compact.length > max ? `${compact.slice(0, Math.max(0, max - 3))}...` : compact;
}
