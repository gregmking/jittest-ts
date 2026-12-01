import { z } from 'zod';
import { compactWhitespace, tryParseLlmJson, type GeneratedCandidate } from '@jittest-ts/core';

const RawCandidateItemSchema = z.object({
  title: z.string().min(1).optional(),
  targetSymbol: z.string().min(1).optional(),
  hypothesis: z.string().min(1).optional(),
  code: z.string().min(1),
});

const RawGenerationEnvelopeSchema = z.object({
  candidates: z.array(RawCandidateItemSchema),
});

const RepairEnvelopeSchema = z.object({
  code: z.string().min(1),
});

const DEFAULT_HYPOTHESIS = 'Verifies behavioral invariance between base and head.';

export interface ParsedCandidateDraft {
  title: string;
  targetSymbol?: string;
  hypothesis: string;
  code: string;
}

function toDraft(item: z.infer<typeof RawCandidateItemSchema>, idx: number): ParsedCandidateDraft {
  return {
    title: item.title?.trim() || `Catching test #${idx + 1}`,
    ...(item.targetSymbol ? { targetSymbol: item.targetSymbol.trim() } : {}),
    hypothesis: item.hypothesis?.trim() || DEFAULT_HYPOTHESIS,
    code: item.code.trim(),
  };
}

function extractFencedCodeBlocks(raw: string): string[] {
  const blocks: string[] = [];
  const regex = /```(?:ts|tsx|typescript|js|mjs)?\s*\r?\n([\s\S]*?)\r?\n```/gi;
  for (const match of raw.matchAll(regex)) {
    const code = match[1]?.trim();
    if (code && /\b(it|test|describe|expect)\b/.test(code)) {
      blocks.push(code);
    }
  }
  return blocks;
}

/**
 * Parses LLM candidate generation output from strict JSON, with a deterministic
 * fenced-TypeScript fallback when a model ignores `jsonMode`.
 */
export function parseGeneratedCandidatesResponse(rawContent: string): ParsedCandidateDraft[] {
  const parsedJson = tryParseLlmJson(rawContent);
  if (parsedJson !== undefined) {
    const envelope = RawGenerationEnvelopeSchema.safeParse(parsedJson);
    if (envelope.success) {
      return envelope.data.candidates.map(toDraft);
    }
    const single = RawCandidateItemSchema.safeParse(parsedJson);
    if (single.success) {
      return [toDraft(single.data, 0)];
    }
  }

  return extractFencedCodeBlocks(rawContent).map((code, idx) => ({
    title: `Catching test #${idx + 1}`,
    hypothesis: 'Extracted from fenced TypeScript test response.',
    code,
  }));
}

/**
 * Parses a repaired test file from JSON `{ "code": "..." }`, a fenced TS block, or raw TS source.
 */
export function parseRepairedCodeResponse(rawContent: string): string | null {
  const parsed = RepairEnvelopeSchema.safeParse(tryParseLlmJson(rawContent));
  if (parsed.success) {
    return parsed.data.code.trim();
  }

  const blocks = extractFencedCodeBlocks(rawContent);
  if (blocks[0]) {
    return blocks[0];
  }

  const trimmed = rawContent.trim();
  if (trimmed.length > 0 && /\b(it|test|expect)\b/.test(trimmed) && !trimmed.startsWith('{')) {
    return trimmed;
  }
  return null;
}

/**
 * Removes `//` and `/* *\/` comments while leaving string and template literal
 * contents (e.g. `'http://host'`) untouched.
 */
export function stripComments(code: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '`' | null = null;

  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      const newline = code.indexOf('\n', i);
      i = newline === -1 ? code.length : newline;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      out += ' ';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Produces a whitespace- and comment-normalized fingerprint for deduplicating
 * identical candidate tests generated across strategies.
 */
export function normalizeCodeForDedup(code: string): string {
  return compactWhitespace(stripComments(code));
}

export function deduplicateCandidates(
  candidates: readonly GeneratedCandidate[],
): GeneratedCandidate[] {
  const byKey = new Map<string, GeneratedCandidate>();
  for (const cand of candidates) {
    const key = normalizeCodeForDedup(cand.code);
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing) {
      const strategies = cand.generatedByStrategies ?? [cand.strategy];
      byKey.set(key, { ...cand, generatedByStrategies: [...new Set(strategies)] });
      continue;
    }
    const merged = new Set([
      ...(existing.generatedByStrategies ?? [existing.strategy]),
      ...(cand.generatedByStrategies ?? [cand.strategy]),
    ]);
    byKey.set(key, { ...existing, generatedByStrategies: [...merged] });
  }
  return [...byKey.values()];
}
