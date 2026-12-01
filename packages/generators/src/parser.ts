import { z } from 'zod';
import type { GeneratedCandidate } from '@jittest-ts/core';

const RawCandidateItemSchema = z.object({
  title: z.string().min(1).optional(),
  targetSymbol: z.string().min(1).optional(),
  hypothesis: z.string().min(1).optional(),
  code: z.string().min(1),
});

const RawGenerationEnvelopeSchema = z.object({
  candidates: z.array(RawCandidateItemSchema),
});

export interface ParsedCandidateDraft {
  title: string;
  targetSymbol?: string;
  hypothesis: string;
  code: string;
}

function stripOuterJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const taggedJsonFence = /```json\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (taggedJsonFence && taggedJsonFence[1]) {
    return taggedJsonFence[1].trim();
  }
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function extractFencedCodeBlocks(raw: string): string[] {
  const blocks: string[] = [];
  const regex = /```(?:ts|tsx|typescript|js|mjs)?\s*\r?\n([\s\S]*?)\r?\n```/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const code = match[1]?.trim();
    if (code && code.length > 0 && /\b(it|test|describe|expect)\b/.test(code)) {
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
  const jsonCandidate = stripOuterJsonFence(rawContent);
  try {
    const parsedJson = JSON.parse(jsonCandidate) as unknown;
    const envelope = RawGenerationEnvelopeSchema.safeParse(parsedJson);
    if (envelope.success) {
      return envelope.data.candidates.map((item, idx) => ({
        title: item.title?.trim() || `Catching test #${idx + 1}`,
        ...(item.targetSymbol ? { targetSymbol: item.targetSymbol.trim() } : {}),
        hypothesis:
          item.hypothesis?.trim() || 'Verifies behavioral invariance between base and head.',
        code: item.code.trim(),
      }));
    }
    const single = RawCandidateItemSchema.safeParse(parsedJson);
    if (single.success) {
      return [
        {
          title: single.data.title?.trim() || 'Catching test #1',
          ...(single.data.targetSymbol ? { targetSymbol: single.data.targetSymbol.trim() } : {}),
          hypothesis:
            single.data.hypothesis?.trim() ||
            'Verifies behavioral invariance between base and head.',
          code: single.data.code.trim(),
        },
      ];
    }
  } catch {
    // Fall back to fenced code block extraction below
  }

  const blocks = extractFencedCodeBlocks(rawContent);
  return blocks.map((code, idx) => ({
    title: `Catching test #${idx + 1}`,
    hypothesis: 'Extracted from fenced TypeScript test response.',
    code,
  }));
}

const RepairEnvelopeSchema = z.object({
  code: z.string().min(1),
});

/**
 * Parses a repaired test file from JSON `{ "code": "..." }`, a fenced TS block, or raw TS source.
 */
export function parseRepairedCodeResponse(rawContent: string): string | null {
  const jsonCandidate = stripOuterJsonFence(rawContent);
  try {
    const parsed = RepairEnvelopeSchema.safeParse(JSON.parse(jsonCandidate));
    if (parsed.success) {
      return parsed.data.code.trim();
    }
  } catch {
    // Fall back to fenced code extraction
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
 * Produces a whitespace- and comment-normalized fingerprint for deduplicating
 * identical candidate tests generated across strategies.
 */
export function normalizeCodeForDedup(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function deduplicateCandidates(
  candidates: readonly GeneratedCandidate[],
): GeneratedCandidate[] {
  const seen = new Set<string>();
  const unique: GeneratedCandidate[] = [];
  for (const cand of candidates) {
    const key = normalizeCodeForDedup(cand.code);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(cand);
  }
  return unique;
}
