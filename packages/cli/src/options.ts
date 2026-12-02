import fs from 'node:fs/promises';
import path from 'node:path';
import { REASONING_EFFORTS, isReasoningEffort, type ReasoningEffort } from '@jittest-ts/llm';

/** A user-facing argument error (printed without a stack, exit code 1). */
export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export function parseIntOption(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new CliUsageError(`invalid --${name} "${raw}". Expected an integer >= ${min}.`);
  }
  return value;
}

/** Parses an optional positive-integer flag; `undefined` when the flag is absent. */
export function optionalInt(raw: string | undefined, name: string): number | undefined {
  return raw === undefined ? undefined : parseIntOption(name, raw, 0, 1);
}

export function parseUnitOption(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new CliUsageError(`invalid --${name} "${raw}". Expected a number in [0, 1].`);
  }
  return value;
}

/** Parses a `--*-effort` flag (low | medium | high | xhigh | max). */
export function parseEffortOption(
  name: string,
  raw: string | undefined,
): ReasoningEffort | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (!isReasoningEffort(value)) {
    throw new CliUsageError(
      `invalid --${name} "${raw}". Expected one of: ${REASONING_EFFORTS.join(', ')}.`,
    );
  }
  return value;
}

/**
 * Parses repeatable `--openrouter-provider <model>=<host>` flags into a model -> host map
 * (host is an OpenRouter provider slug or endpoint tag such as `deepinfra/fp8`).
 */
export function parseOpenRouterProviders(
  raw: readonly string[] | undefined,
): Record<string, string> | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const map: Record<string, string> = {};
  for (const entry of raw) {
    const idx = entry.lastIndexOf('=');
    const model = idx > 0 ? entry.slice(0, idx).trim() : '';
    const host = idx > 0 ? entry.slice(idx + 1).trim() : '';
    if (!model || !host) {
      throw new CliUsageError(
        `invalid --openrouter-provider "${entry}". Expected <model>=<host>, e.g. deepseek/deepseek-v4.1-flash-1017=deepinfra/fp8.`,
      );
    }
    map[model] = host;
  }
  return map;
}

export type OutputFormat = 'text' | 'json' | 'markdown' | 'html';

export function resolveFormat(
  raw: string | undefined,
  json: boolean | undefined,
  allowed: readonly OutputFormat[],
): OutputFormat {
  if (json) return 'json';
  if (raw === undefined) return 'text';
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new CliUsageError(`invalid --format "${raw}". Expected one of: ${allowed.join(', ')}.`);
  }
  return raw as OutputFormat;
}

/** Writes text to `outPath`, creating parent directories (D27). Returns the absolute path. */
export async function writeTextOutFile(outPath: string, text: string): Promise<string> {
  const abs = path.resolve(outPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, text, 'utf8');
  return abs;
}

/** Writes `payload` as pretty-printed JSON to `outPath`. */
export async function writeOutFile(outPath: string, payload: unknown): Promise<void> {
  await writeTextOutFile(outPath, `${JSON.stringify(payload, null, 2)}\n`);
}

/** Options shared by every command that writes an artifact. */
export const OUTPUT_OPTIONS = {
  out: { type: 'string' },
  json: { type: 'boolean' },
  format: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

/** Options shared by every command that compares two revisions of a repository. */
export const REVISION_OPTIONS = {
  repo: { type: 'string' },
  base: { type: 'string' },
  head: { type: 'string' },
} as const;

/** Options shared by commands that execute candidates in the sandbox. */
export const SANDBOX_OPTIONS = {
  package: { type: 'string' },
  confirm: { type: 'string' },
  'clean-install': { type: 'boolean' },
  'allow-install-scripts': { type: 'boolean' },
  'timeout-ms': { type: 'string' },
  'strict-fs': { type: 'boolean' },
  sandbox: { type: 'string' },
  'sandbox-default': { type: 'string' },
  'docker-image': { type: 'string' },
  'docker-memory': { type: 'string' },
  'docker-cpus': { type: 'string' },
  'docker-pids-limit': { type: 'string' },
  'docker-pull': { type: 'string' },
  'docker-cache-volume': { type: 'string' },
  'docker-reuse-host-modules': { type: 'boolean' },
  'docker-install-timeout-ms': { type: 'string' },
  network: { type: 'string' },
  'fail-on-catch': { type: 'boolean' },
} as const;
