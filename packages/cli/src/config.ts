import fs from 'node:fs/promises';
import path from 'node:path';
import { RubFakeRuleIdSchema } from '@jittest-ts/core';
import { getFileAtRevision } from '@jittest-ts/diff-context';
import { REASONING_EFFORTS } from '@jittest-ts/llm';
import { z } from 'zod';

/** Default config file looked up in the repository root when `--config` is not given. */
export const DEFAULT_CONFIG_FILENAME = 'jittest.config.json';

const unit = z.number().min(0).max(1);
const posInt = z.number().int().min(1);
const nonNegInt = z.number().int().min(0);

/**
 * Non-interactive run configuration (precedence: built-in defaults < config file < CLI flags).
 * Secrets are never read from this file; API keys come from environment variables only.
 */
export const JittestConfigSchema = z
  .object({
    strategy: z.enum(['dodgy-diff', 'intent-aware', 'both']).optional(),
    generatorModel: z.string().min(1).optional(),
    judges: z.array(z.string().min(1)).optional(),
    maxCandidates: posInt.optional(),
    maxBaseRepairs: nonNegInt.optional(),
    maxSurfaced: nonNegInt.optional(),
    surfaceThreshold: unit.optional(),
    borderlineThreshold: unit.optional(),
    disagreementPenalty: unit.optional(),
    disagreementThreshold: unit.optional(),
    rubfakeWeight: unit.optional(),
    allowRubFakeOnlySurfacing: z.boolean().optional(),
    confirm: nonNegInt.optional(),
    timeoutMs: z.number().int().min(1000).optional(),
    llmTimeoutMs: z.number().int().min(1000).optional(),
    llmConcurrency: posInt.optional(),
    generatorEffort: z.enum(REASONING_EFFORTS).optional(),
    /** OpenRouter host pins keyed by model id, e.g. { "z-ai/glm-5.3": "siliconflow/fp8" }. */
    openrouterProviders: z.record(z.string().min(1), z.string().min(1)).optional(),
    judgeEffort: z.enum(REASONING_EFFORTS).optional(),
    generationMaxTokens: posInt.optional(),
    repairMaxTokens: posInt.optional(),
    judgeMaxTokens: posInt.optional(),
    cleanInstall: z.boolean().optional(),
    allowInstallScripts: z.boolean().optional(),
    strictFs: z.boolean().optional(),
    network: z.enum(['loopback-only', 'none']).optional(),
    sandbox: z.enum(['local', 'docker']).optional(),
    dockerImage: z.string().min(1).optional(),
    dockerMemory: z.string().min(1).optional(),
    dockerCpus: z.string().min(1).optional(),
    dockerPidsLimit: posInt.optional(),
    dockerPullPolicy: z.enum(['missing', 'never', 'always']).optional(),
    dockerCacheVolume: z.string().min(1).optional(),
    dockerReuseHostModules: z.boolean().optional(),
    dockerInstallTimeoutMs: z.number().int().min(10_000).optional(),
    rubfake: z
      .object({
        weights: z.record(RubFakeRuleIdSchema, z.number()).optional(),
        disabledRules: z.array(RubFakeRuleIdSchema).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type JittestConfig = z.infer<typeof JittestConfigSchema>;

function parseJson(raw: string, what: string, source: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`Invalid JSON in ${what} "${source}": ${(err as Error).message}`, {
      cause: err,
    });
  }
}

async function readJson(filePath: string, what: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${what} "${filePath}": ${(err as Error).message}`, { cause: err });
  }
  return parseJson(raw, what, filePath);
}

function validateConfig(value: unknown, source: string): JittestConfig {
  const parsed = JittestConfigSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid config file "${source}": ${issues}`);
  }
  return parsed.data;
}

export interface LoadedConfig {
  config: JittestConfig;
  /** Human-readable origin (`<file path>` or `<baseRef>:jittest.config.json`), if any. */
  source?: string;
}

/**
 * Loads run configuration from a trusted location:
 * - `explicitPath` (an operator-chosen file) when given, else
 * - `jittest.config.json` as committed at the **base** revision.
 *
 * The working tree is deliberately never consulted: on CI it is the PR's head checkout, and a
 * PR must not be able to relax its own verification (thresholds, isolation, RubFake rules).
 * Returns `{}` when no config exists. Validation errors list every offending key.
 */
export async function loadJittestConfig(
  repoRoot: string,
  explicitPath: string | undefined,
  baseRef: string | undefined,
): Promise<LoadedConfig> {
  if (explicitPath) {
    const file = path.resolve(explicitPath);
    return { config: validateConfig(await readJson(file, 'config file'), file), source: file };
  }
  if (!baseRef) return { config: {} };
  const source = `${baseRef}:${DEFAULT_CONFIG_FILENAME}`;
  const raw = await getFileAtRevision(repoRoot, baseRef, DEFAULT_CONFIG_FILENAME);
  if (raw === undefined) return { config: {} };
  return { config: validateConfig(parseJson(raw, 'config file', source), source), source };
}

const GitHubPullRequestEventSchema = z.object({
  number: z.number().int().min(1).optional(),
  repository: z.object({ full_name: z.string().min(1) }).optional(),
  pull_request: z.object({
    number: z.number().int().min(1).optional(),
    title: z.string().nullish(),
    body: z.string().nullish(),
    base: z.object({ sha: z.string().min(1) }),
    head: z.object({ sha: z.string().min(1) }),
  }),
});

export interface PullRequestContext {
  number?: number;
  repository?: string;
  title?: string;
  body?: string;
  baseSha: string;
  headSha: string;
}

/** Reads PR metadata from a GitHub Actions event payload (e.g. `$GITHUB_EVENT_PATH`). */
export async function readGitHubPullRequestEvent(eventPath: string): Promise<PullRequestContext> {
  const parsed = GitHubPullRequestEventSchema.safeParse(
    await readJson(path.resolve(eventPath), 'GitHub event file'),
  );
  if (!parsed.success) {
    throw new Error(
      `GitHub event file "${eventPath}" is not a pull_request event (missing pull_request.base/head.sha).`,
    );
  }
  const pr = parsed.data.pull_request;
  const prNumber = pr.number ?? parsed.data.number;
  const repoFullName = parsed.data.repository?.full_name;
  return {
    ...(prNumber !== undefined ? { number: prNumber } : {}),
    ...(repoFullName !== undefined ? { repository: repoFullName } : {}),
    ...(pr.title ? { title: pr.title } : {}),
    ...(pr.body ? { body: pr.body } : {}),
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
  };
}
