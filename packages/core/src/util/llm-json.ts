import type { z } from 'zod';

/**
 * Extracts the most likely JSON payload from an LLM completion: a ```json fenced block,
 * a whole-response fence, or the outermost `{...}` span. Returns trimmed input otherwise.
 */
export function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  const taggedJsonFence = /```json\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (taggedJsonFence?.[1]) {
    return taggedJsonFence[1].trim();
  }
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/** Parses `raw` as JSON (via {@link extractJsonPayload}) and validates it; `null` on any failure. */
export function parseLlmJson<T extends z.ZodTypeAny>(raw: string, schema: T): z.infer<T> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonPayload(raw));
  } catch {
    return null;
  }
  const result = schema.safeParse(parsed);
  return result.success ? (result.data as z.infer<T>) : null;
}

/** Parses `raw` as JSON (via {@link extractJsonPayload}); `undefined` when it is not valid JSON. */
export function tryParseLlmJson(raw: string): unknown {
  try {
    return JSON.parse(extractJsonPayload(raw)) as unknown;
  } catch {
    return undefined;
  }
}
