import {
  GeneratedCandidateSchema,
  LIMITS,
  SCHEMA_VERSION,
  ZERO_USAGE,
  addUsage,
  sumUsage,
  throwIfAborted,
  truncate,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type GeneratedCandidate,
  type GenerationStrategy,
  type LlmClient,
  type LlmTokenUsage,
} from '@jittest-ts/core';
import {
  deduplicateCandidates,
  parseGeneratedCandidatesResponse,
  parseRepairedCodeResponse,
} from './parser.js';
import {
  buildBaseCompileRepairPrompt,
  buildGenerationPrompt,
  computeEphemeralImportHints,
  type EphemeralImportHint,
} from './prompts.js';

/** Default output-token budget for a generation call (adapters clamp to model ceilings). */
export const DEFAULT_GENERATION_MAX_TOKENS = 16_000;
/** Default output-token budget for a base-only repair call. */
export const DEFAULT_REPAIR_MAX_TOKENS = 8_000;

export interface GenerateStrategyInput {
  diffContext: DiffContextBundle;
  client: LlmClient;
  model?: string;
  maxCandidates: number;
  packageRelativeDir?: string;
  temperature?: number;
  idPrefix?: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface GenerateStrategyResult {
  candidates: GeneratedCandidate[];
  usage: LlmTokenUsage;
  latencyMs: number;
}

export interface CandidateGenerator {
  readonly strategy: GenerationStrategy;
  generate(input: GenerateStrategyInput): Promise<GenerateStrategyResult>;
}

function createStrategyGenerator(strategy: GenerationStrategy): CandidateGenerator {
  return {
    strategy,
    async generate(input: GenerateStrategyInput): Promise<GenerateStrategyResult> {
      const model = input.model ?? input.client.defaultModel;
      const built = buildGenerationPrompt({
        strategy,
        diffContext: input.diffContext,
        maxCandidates: input.maxCandidates,
        ...(input.packageRelativeDir !== undefined
          ? { packageRelativeDir: input.packageRelativeDir }
          : {}),
      });

      const response = await input.client.complete({
        model,
        systemPrompt: built.systemPrompt,
        userPrompt: built.userPrompt,
        temperature: input.temperature ?? 0.2,
        maxTokens: input.maxOutputTokens ?? DEFAULT_GENERATION_MAX_TOKENS,
        jsonMode: true,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });

      const drafts = parseGeneratedCandidatesResponse(response.content).slice(
        0,
        input.maxCandidates,
      );
      const now = new Date().toISOString();
      const prefix = input.idPrefix ?? strategy;

      const candidates = drafts.map((draft, idx) =>
        GeneratedCandidateSchema.parse({
          schemaVersion: SCHEMA_VERSION,
          candidateId: `${prefix}-${String(idx + 1).padStart(2, '0')}`,
          strategy,
          provider: response.provider,
          model: response.model,
          title: draft.title,
          ...(draft.targetSymbol !== undefined ? { targetSymbol: draft.targetSymbol } : {}),
          hypothesis: draft.hypothesis,
          code: draft.code,
          repairAttempts: 0,
          generatedAt: now,
        }),
      );

      return {
        candidates,
        usage: response.usage ?? { ...ZERO_USAGE },
        latencyMs: response.latencyMs,
      };
    },
  };
}

export const DodgyDiffGenerator: CandidateGenerator = createStrategyGenerator('dodgy-diff');
export const IntentAwareGenerator: CandidateGenerator = createStrategyGenerator('intent-aware');

export type GenerationStrategyMode = GenerationStrategy | 'both';

export function isGenerationStrategyMode(value: string): value is GenerationStrategyMode {
  return value === 'dodgy-diff' || value === 'intent-aware' || value === 'both';
}

export interface GenerateCandidatesInput {
  diffContext: DiffContextBundle;
  client: LlmClient;
  strategyMode?: GenerationStrategyMode;
  model?: string;
  maxCandidates?: number;
  packageRelativeDir?: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** Prefix for candidate ids (e.g. a package index when generating for several packages). */
  idPrefix?: string;
  signal?: AbortSignal;
}

export interface StrategyError {
  strategy: GenerationStrategy;
  message: string;
}

export interface GenerateCandidatesResult {
  candidates: GeneratedCandidate[];
  usage: LlmTokenUsage;
  latencyMs: number;
  importHints: EphemeralImportHint[];
  /** Strategies that failed while at least one other strategy succeeded. */
  strategyErrors: StrategyError[];
  /** Usage attributed per successful strategy (per-role telemetry, F12). */
  usageByStrategy: Partial<Record<GenerationStrategy, LlmTokenUsage>>;
}

/**
 * Generates catching test candidates using `dodgy-diff`, `intent-aware`, or both,
 * deduplicating identical test code across strategies.
 */
export async function generateCandidates(
  input: GenerateCandidatesInput,
): Promise<GenerateCandidatesResult> {
  const mode: GenerationStrategyMode = input.strategyMode ?? 'both';
  const totalBudget = Math.max(1, input.maxCandidates ?? 6);
  const importHints = computeEphemeralImportHints(input.diffContext, input.packageRelativeDir);

  const strategies: { generator: CandidateGenerator; budget: number }[] = [];
  if (mode === 'both') {
    const dodgyBudget = Math.ceil(totalBudget / 2);
    strategies.push({ generator: DodgyDiffGenerator, budget: dodgyBudget });
    strategies.push({
      generator: IntentAwareGenerator,
      budget: Math.max(1, totalBudget - dodgyBudget),
    });
  } else {
    strategies.push({
      generator: mode === 'dodgy-diff' ? DodgyDiffGenerator : IntentAwareGenerator,
      budget: totalBudget,
    });
  }

  const settled = await Promise.allSettled(
    strategies.map(({ generator, budget }) =>
      generator.generate({
        diffContext: input.diffContext,
        client: input.client,
        maxCandidates: budget,
        ...(input.idPrefix !== undefined
          ? { idPrefix: `${input.idPrefix}${generator.strategy}` }
          : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.packageRelativeDir !== undefined
          ? { packageRelativeDir: input.packageRelativeDir }
          : {}),
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      }),
    ),
  );

  const results: GenerateStrategyResult[] = [];
  const strategyErrors: StrategyError[] = [];
  const usageByStrategy: Partial<Record<GenerationStrategy, LlmTokenUsage>> = {};
  settled.forEach((s, idx) => {
    if (s.status === 'fulfilled') {
      results.push(s.value);
      usageByStrategy[strategies[idx]!.generator.strategy] = s.value.usage;
    } else {
      strategyErrors.push({
        strategy: strategies[idx]!.generator.strategy,
        message: s.reason instanceof Error ? s.reason.message : String(s.reason),
      });
    }
  });

  if (results.length === 0) {
    const firstErr = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    throw firstErr?.reason instanceof Error
      ? firstErr.reason
      : new Error('All candidate generation strategies failed.');
  }

  return {
    candidates: deduplicateCandidates(results.flatMap((r) => r.candidates)).slice(0, totalBudget),
    usage: sumUsage(results.map((r) => r.usage)),
    latencyMs: results.reduce((acc, r) => Math.max(acc, r.latencyMs), 0),
    importHints,
    strategyErrors,
    usageByStrategy,
  };
}

export interface VerifyWithBaseRepairInput {
  candidate: GeneratedCandidate;
  client: LlmClient;
  model?: string;
  importHints: readonly EphemeralImportHint[];
  /** Maximum compile/setup repair attempts on BASE only (default 1). */
  maxBaseRepairAttempts?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  verify: (candidateId: string, candidateCode: string) => Promise<CandidateVerificationReceipt>;
}

export interface VerifyWithBaseRepairResult {
  candidate: GeneratedCandidate;
  receipt: CandidateVerificationReceipt;
  repaired: boolean;
  usage: LlmTokenUsage;
  /** Why a repair attempt was abandoned (LLM/transport failure); the original receipt is kept. */
  repairError?: string;
}

/** Programming errors must surface; only LLM/transport failures make repair best-effort (B28). */
function isProgrammingError(err: unknown): boolean {
  return (
    err instanceof ReferenceError ||
    err instanceof SyntaxError ||
    err instanceof RangeError ||
    (err instanceof TypeError && err.cause === undefined && !/fetch failed/i.test(err.message))
  );
}

function extractBaseErrorExcerpt(receipt: CandidateVerificationReceipt): string {
  const baseRun = receipt.baseRuns[0];
  if (!baseRun) return 'Unknown BASE collection/setup failure.';
  const parts: string[] = [];
  for (const err of baseRun.errors) {
    parts.push(`${err.name}: ${err.message}`);
    if (err.rawStack) parts.push(err.rawStack);
  }
  if (parts.length === 0 && baseRun.stderrExcerpt) parts.push(baseRun.stderrExcerpt);
  if (parts.length === 0 && baseRun.stdoutExcerpt) parts.push(baseRun.stdoutExcerpt);
  return (
    truncate(parts.join('\n'), LIMITS.repairErrorExcerpt) ||
    'BASE failed collection or compilation.'
  );
}

/**
 * Executes dual-revision verification with strict `base`-only compile/setup repair (ADR-007).
 *
 * Anti-leakage guarantees:
 * 1. Triggers ONLY when `baseRuns[0].outcome === 'COLLECTION_OR_SETUP_ERROR'`.
 * 2. Never triggers on `base` `ASSERTION_FAILURE`, `SUT_RUNTIME_CRASH`, `SANDBOX_VIOLATION`, or `PASS`.
 * 3. Passes ZERO `head` runs, errors, or stacks into the repair prompt.
 */
export async function verifyCandidateWithBaseRepair(
  input: VerifyWithBaseRepairInput,
): Promise<VerifyWithBaseRepairResult> {
  const maxAttempts = Math.max(0, input.maxBaseRepairAttempts ?? 1);
  let currentCandidate = input.candidate;
  let receipt = await input.verify(currentCandidate.candidateId, currentCandidate.code);
  let usage: LlmTokenUsage = { ...ZERO_USAGE };
  let repairError: string | undefined;

  while (
    currentCandidate.repairAttempts < maxAttempts &&
    receipt.baseRuns[0]?.outcome === 'COLLECTION_OR_SETUP_ERROR'
  ) {
    // Strictly extract error context from baseRuns[0] ONLY — never read headRuns.
    const prompt = buildBaseCompileRepairPrompt({
      candidateCode: currentCandidate.code,
      baseErrorExcerpt: extractBaseErrorExcerpt(receipt),
      importHints: input.importHints,
    });

    let repairRes;
    try {
      repairRes = await input.client.complete({
        model: input.model ?? input.client.defaultModel,
        systemPrompt: prompt.systemPrompt,
        userPrompt: prompt.userPrompt,
        temperature: 0.1,
        maxTokens: input.maxOutputTokens ?? DEFAULT_REPAIR_MAX_TOKENS,
        jsonMode: true,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
    } catch (err) {
      throwIfAborted(input.signal);
      if (isProgrammingError(err)) throw err;
      // Base-only repair is a best-effort optimization; keep the original receipt on LLM errors
      // but record why, so repair rates are explainable (B28).
      repairError = err instanceof Error ? err.message : String(err);
      break;
    }
    usage = addUsage(usage, repairRes.usage);

    const repairedCode = parseRepairedCodeResponse(repairRes.content);
    if (!repairedCode || repairedCode === currentCandidate.code) break;

    currentCandidate = GeneratedCandidateSchema.parse({
      ...currentCandidate,
      code: repairedCode,
      repairAttempts: currentCandidate.repairAttempts + 1,
    });
    receipt = await input.verify(currentCandidate.candidateId, currentCandidate.code);
  }

  return {
    candidate: currentCandidate,
    receipt,
    repaired: currentCandidate.repairAttempts > input.candidate.repairAttempts,
    usage,
    ...(repairError !== undefined ? { repairError } : {}),
  };
}
