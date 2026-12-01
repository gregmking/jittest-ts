import fs from 'node:fs/promises';
import path from 'node:path';
import { RubFakeRuleIdSchema } from '@jittest-ts/core';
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
    rubfakeWeight: unit.optional(),
    allowRubFakeOnlySurfacing: z.boolean().optional(),
    confirm: nonNegInt.optional(),
    timeoutMs: z.number().int().min(1000).optional(),
    llmTimeoutMs: z.number().int().min(1000).optional(),
    llmConcurrency: posInt.optional(),
    generationMaxTokens: posInt.optional(),
    repairMaxTokens: posInt.optional(),
    judgeMaxTokens: posInt.optional(),
    cleanInstall: z.boolean().optional(),
    strictFs: z.boolean().optional(),
    network: z.enum(['loopback-only', 'none']).optional(),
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

async function readJson(filePath: string, what: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${what} "${filePath}": ${(err as Error).message}`, { cause: err });
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`Invalid JSON in ${what} "${filePath}": ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/**
 * Loads `explicitPath`, or `<repoRoot>/jittest.config.json` when it exists. Returns `{}` when no
 * config is present. Validation errors list every offending key.
 */
export async function loadJittestConfig(
  repoRoot: string,
  explicitPath: string | undefined,
): Promise<{ config: JittestConfig; path?: string }> {
  const candidate = explicitPath
    ? path.resolve(explicitPath)
    : path.join(repoRoot, DEFAULT_CONFIG_FILENAME);
  if (!explicitPath) {
    try {
      await fs.access(candidate);
    } catch {
      return { config: {} };
    }
  }
  const parsed = JittestConfigSchema.safeParse(await readJson(candidate, 'config file'));
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid config file "${candidate}": ${issues}`);
  }
  return { config: parsed.data, path: candidate };
}

const GitHubPullRequestEventSchema = z.object({
  pull_request: z.object({
    title: z.string().nullish(),
    body: z.string().nullish(),
    base: z.object({ sha: z.string().min(1) }),
    head: z.object({ sha: z.string().min(1) }),
  }),
});

export interface PullRequestContext {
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
  return {
    ...(pr.title ? { title: pr.title } : {}),
    ...(pr.body ? { body: pr.body } : {}),
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
  };
}
