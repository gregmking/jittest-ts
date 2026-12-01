import {
  GeneratedCandidateSchema,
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

export interface GenerateStrategyInput {
  diffContext: DiffContextBundle;
  client: LlmClient;
  model?: string;
  maxCandidates: number;
  packageRelativeDir?: string;
  temperature?: number;
  idPrefix?: string;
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
        maxTokens: 24_000,
        jsonMode: true,
      });

      const drafts = parseGeneratedCandidatesResponse(response.content).slice(
        0,
        input.maxCandidates,
      );
      const now = new Date().toISOString();
      const prefix = input.idPrefix ?? strategy;

      const candidates = drafts.map((draft, idx) =>
        GeneratedCandidateSchema.parse({
          schemaVersion: '1.0',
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
        usage: response.usage ?? { inputTokens: 0, outputTokens: 0 },
        latencyMs: response.latencyMs,
      };
    },
  };
}

export const DodgyDiffGenerator: CandidateGenerator = createStrategyGenerator('dodgy-diff');
export const IntentAwareGenerator: CandidateGenerator = createStrategyGenerator('intent-aware');

export type GenerationStrategyMode = GenerationStrategy | 'both';

export interface GenerateCandidatesInput {
  diffContext: DiffContextBundle;
  client: LlmClient;
  strategyMode?: GenerationStrategyMode;
  model?: string;
  maxCandidates?: number;
  packageRelativeDir?: string;
  temperature?: number;
}

export interface GenerateCandidatesResult {
  candidates: GeneratedCandidate[];
  usage: LlmTokenUsage;
  latencyMs: number;
  importHints: EphemeralImportHint[];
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
    const intentBudget = Math.max(1, totalBudget - dodgyBudget);
    strategies.push({ generator: DodgyDiffGenerator, budget: dodgyBudget });
    strategies.push({ generator: IntentAwareGenerator, budget: intentBudget });
  } else if (mode === 'dodgy-diff') {
    strategies.push({ generator: DodgyDiffGenerator, budget: totalBudget });
  } else {
    strategies.push({ generator: IntentAwareGenerator, budget: totalBudget });
  }

  const settled = await Promise.allSettled(
    strategies.map(({ generator, budget }) =>
      generator.generate({
        diffContext: input.diffContext,
        client: input.client,
        maxCandidates: budget,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.packageRelativeDir !== undefined
          ? { packageRelativeDir: input.packageRelativeDir }
          : {}),
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      }),
    ),
  );

  const results = settled
    .filter((s): s is PromiseFulfilledResult<GenerateStrategyResult> => s.status === 'fulfilled')
    .map((s) => s.value);

  if (results.length === 0) {
    const firstErr = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    throw firstErr?.reason ?? new Error('All candidate generation strategies failed.');
  }

  const allCandidates = results.flatMap((r) => r.candidates);
  const deduped = deduplicateCandidates(allCandidates).slice(0, totalBudget);

  const usage: LlmTokenUsage = results.reduce(
    (acc, r) => ({
      inputTokens: acc.inputTokens + r.usage.inputTokens,
      outputTokens: acc.outputTokens + r.usage.outputTokens,
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
  const latencyMs = results.reduce((acc, r) => Math.max(acc, r.latencyMs), 0);

  return {
    candidates: deduped,
    usage,
    latencyMs,
    importHints,
  };
}

export interface VerifyWithBaseRepairInput {
  candidate: GeneratedCandidate;
  client: LlmClient;
  model?: string;
  importHints: readonly EphemeralImportHint[];
  /** Maximum compile/setup repair attempts on BASE only (default 1). */
  maxBaseRepairAttempts?: number;
  verify: (candidateId: string, candidateCode: string) => Promise<CandidateVerificationReceipt>;
}

export interface VerifyWithBaseRepairResult {
  candidate: GeneratedCandidate;
  receipt: CandidateVerificationReceipt;
  repaired: boolean;
  usage: LlmTokenUsage;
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
  return parts.join('\n').slice(0, 3000) || 'BASE failed collection or compilation.';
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
  let inputTokens = 0;
  let outputTokens = 0;

  while (
    currentCandidate.repairAttempts < maxAttempts &&
    receipt.baseRuns[0]?.outcome === 'COLLECTION_OR_SETUP_ERROR'
  ) {
    // Strictly extract error context from baseRuns[0] ONLY — never read headRuns.
    const baseErrorExcerpt = extractBaseErrorExcerpt(receipt);
    const prompt = buildBaseCompileRepairPrompt({
      candidateCode: currentCandidate.code,
      baseErrorExcerpt,
      importHints: input.importHints,
    });

    const repairRes = await input.client.complete({
      model: input.model ?? input.client.defaultModel,
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      temperature: 0.1,
      maxTokens: 8_000,
      jsonMode: true,
    });

    if (repairRes.usage) {
      inputTokens += repairRes.usage.inputTokens;
      outputTokens += repairRes.usage.outputTokens;
    }

    const repairedCode = parseRepairedCodeResponse(repairRes.content);
    if (!repairedCode || repairedCode === currentCandidate.code) {
      break;
    }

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
    usage: { inputTokens, outputTokens },
  };
}
