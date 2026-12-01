import {
  PrVerificationReportSchema,
  type CandidateVerificationReceipt,
  type GeneratedCandidate,
  type LlmClient,
  type PrVerificationReport,
  type RubFakeVerdict,
  type SandboxBackend,
} from '@jittest-ts/core';
import {
  assessAndRankCandidates,
  type AssessorConfig,
  type CandidatePipelineItem,
  type JudgeSpec,
} from '@jittest-ts/assessor';
import { extractDiffContext } from '@jittest-ts/diff-context';
import {
  generateCandidates,
  verifyCandidateWithBaseRepair,
  type GenerationStrategyMode,
} from '@jittest-ts/generators';
import { AnthropicLlmClient, GeminiLlmClient, OpenAiCompatibleLlmClient } from '@jittest-ts/llm';
import { evaluateRubFake } from '@jittest-ts/rubfake';
import { LocalWorktreeBackend, verifyCandidate } from '@jittest-ts/sandbox-runner';

export interface ResolvedModelSpec {
  judgeId: string;
  provider: string;
  model: string;
  client: LlmClient;
}

/**
 * Parses a `<provider>:<model>` CLI specification and instantiates the matching
 * zero-dependency native-fetch `LlmClient` using environment variables.
 */
export function createLlmClientFromSpec(
  spec: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { defaultTimeoutMs?: number } = {},
): ResolvedModelSpec {
  const timeoutOpt =
    options.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: options.defaultTimeoutMs } : {};
  const colonIdx = spec.indexOf(':');
  if (colonIdx === -1) {
    throw new Error(
      `Invalid model spec "${spec}". Expected "<provider>:<model>" (e.g. "openai:gpt-5", "anthropic:claude-sonnet-4-5", "gemini:gemini-2.5-pro", "ollama:qwen2.5-coder:32b").`,
    );
  }
  const provider = spec.slice(0, colonIdx).trim().toLowerCase();
  const model = spec.slice(colonIdx + 1).trim();
  if (!provider || !model) {
    throw new Error(`Invalid model spec "${spec}". Both provider and model must be non-empty.`);
  }

  if (provider === 'openai') {
    const apiKey = env.OPENAI_API_KEY;
    if (!apiKey)
      throw new Error('OPENAI_API_KEY environment variable is required for openai models.');
    return {
      judgeId: `${provider}:${model}`,
      provider,
      model,
      client: new OpenAiCompatibleLlmClient({
        apiKey,
        defaultModel: model,
        providerName: 'openai',
        ...(env.OPENAI_BASE_URL ? { baseUrl: env.OPENAI_BASE_URL } : {}),
        ...timeoutOpt,
      }),
    };
  }

  if (provider === 'openrouter') {
    const apiKey = env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error('OPENROUTER_API_KEY environment variable is required for openrouter models.');
    }
    return {
      judgeId: `${provider}:${model}`,
      provider,
      model,
      client: new OpenAiCompatibleLlmClient({
        apiKey,
        defaultModel: model,
        providerName: 'openrouter',
        baseUrl: env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
        // Many OpenRouter reasoning/open-weight models stall on strict json_object decoding
        // or exhaust output budgets on unbounded reasoning; cap reasoning and use resilient parsers.
        supportsJsonMode: false,
        extraBody: {
          reasoning: {
            max_tokens: Number.parseInt(env.OPENROUTER_REASONING_MAX_TOKENS ?? '2000', 10) || 2000,
          },
        },
        ...timeoutOpt,
      }),
    };
  }

  if (provider === 'ollama') {
    return {
      judgeId: `${provider}:${model}`,
      provider,
      model,
      client: new OpenAiCompatibleLlmClient({
        apiKey: env.OLLAMA_API_KEY ?? '',
        defaultModel: model,
        providerName: 'ollama',
        baseUrl: env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1',
        ...timeoutOpt,
      }),
    };
  }

  if (provider === 'anthropic') {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY environment variable is required for anthropic models.');
    }
    return {
      judgeId: `${provider}:${model}`,
      provider,
      model,
      client: new AnthropicLlmClient({
        apiKey,
        defaultModel: model,
        ...(env.ANTHROPIC_BASE_URL ? { baseUrl: env.ANTHROPIC_BASE_URL } : {}),
        ...timeoutOpt,
      }),
    };
  }

  if (provider === 'gemini') {
    const apiKey = env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable is required for gemini models.',
      );
    }
    return {
      judgeId: `${provider}:${model}`,
      provider,
      model,
      client: new GeminiLlmClient({
        apiKey,
        defaultModel: model,
        ...(env.GEMINI_BASE_URL ? { baseUrl: env.GEMINI_BASE_URL } : {}),
        ...timeoutOpt,
      }),
    };
  }

  throw new Error(
    `Unsupported LLM provider "${provider}". Supported providers: openai, anthropic, gemini, openrouter, ollama.`,
  );
}

export interface RunPrPipelineInput {
  repoRoot: string;
  baseRef: string;
  headRef: string;
  prTitle?: string;
  prBody?: string;
  packageRelativeDir?: string;
  strategyMode?: GenerationStrategyMode;
  maxCandidates?: number;
  maxBaseRepairAttempts?: number;
  confirmationRuns?: number;
  cleanInstall?: boolean;
  processTimeoutMs?: number;
  generatorClient: LlmClient;
  generatorModel?: string;
  judges: readonly JudgeSpec[];
  assessorConfig?: AssessorConfig;
  backend?: SandboxBackend;
}

/**
 * Executes the complete 5-stage `jittest-ts` v0.1 verification pipeline (ADR-007):
 * diff-context -> generators -> sandbox-runner (with base-only 1-shot repair) -> rubfake -> assessor.
 */
export async function runPrVerificationPipeline(
  input: RunPrPipelineInput,
): Promise<PrVerificationReport> {
  const pipelineStart = Date.now();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  // Stage 1: Diff Context Extraction
  const diffContext = await extractDiffContext({
    repoRoot: input.repoRoot,
    baseRef: input.baseRef,
    headRef: input.headRef,
    ...(input.prTitle !== undefined ? { prTitle: input.prTitle } : {}),
    ...(input.prBody !== undefined ? { prBody: input.prBody } : {}),
  });

  const pkgRelDir =
    input.packageRelativeDir ?? diffContext.owningPackages[0]?.relativeRootDir ?? '';

  const hasChangedSource = diffContext.changedFiles.some((f) => f.category === 'source');
  if (!hasChangedSource) {
    return PrVerificationReportSchema.parse({
      schemaVersion: '1.0',
      repoRoot: diffContext.repoRoot,
      baseSha: diffContext.baseSha,
      headSha: diffContext.headSha,
      diffContext,
      candidates: [],
      receipts: [],
      rubFakeVerdicts: [],
      assessments: [],
      surfacedCatches: [],
      telemetry: {
        totalDurationMs: Math.max(0, Date.now() - pipelineStart),
        inputTokens: 0,
        outputTokens: 0,
        funnel: {
          generated: 0,
          repairedOnBase: 0,
          verifiedWeakCatches: 0,
          survivedRubFake: 0,
          assessed: 0,
          surfaced: 0,
        },
      },
      completedAt: new Date().toISOString(),
    });
  }

  // Stage 2: Candidate Test Generation (Dodgy-Diff + Intent-Aware)
  const genResult = await generateCandidates({
    diffContext,
    client: input.generatorClient,
    strategyMode: input.strategyMode ?? 'both',
    maxCandidates: input.maxCandidates ?? 6,
    packageRelativeDir: pkgRelDir,
    ...(input.generatorModel !== undefined ? { model: input.generatorModel } : {}),
  });
  totalInputTokens += genResult.usage.inputTokens;
  totalOutputTokens += genResult.usage.outputTokens;

  if (genResult.candidates.length === 0) {
    return PrVerificationReportSchema.parse({
      schemaVersion: '1.0',
      repoRoot: diffContext.repoRoot,
      baseSha: diffContext.baseSha,
      headSha: diffContext.headSha,
      diffContext,
      candidates: [],
      receipts: [],
      rubFakeVerdicts: [],
      assessments: [],
      surfacedCatches: [],
      telemetry: {
        totalDurationMs: Math.max(0, Date.now() - pipelineStart),
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        funnel: {
          generated: 0,
          repairedOnBase: 0,
          verifiedWeakCatches: 0,
          survivedRubFake: 0,
          assessed: 0,
          surfaced: 0,
        },
      },
      completedAt: new Date().toISOString(),
    });
  }

  // Stage 3: Dual-Revision Execution + Base-Only 1-Shot Compile Repair
  const backend = input.backend ?? new LocalWorktreeBackend();
  const prepared = await backend.prepare({
    repoRoot: diffContext.repoRoot,
    baseSha: diffContext.baseSha,
    headSha: diffContext.headSha,
    packageRelativeDir: pkgRelDir,
    cleanInstall: input.cleanInstall ?? false,
  });

  const finalCandidates: GeneratedCandidate[] = [];
  const receipts: CandidateVerificationReceipt[] = [];
  let repairedOnBase = 0;

  try {
    for (const candidate of genResult.candidates) {
      const verified = await verifyCandidateWithBaseRepair({
        candidate,
        client: input.generatorClient,
        ...(input.generatorModel !== undefined ? { model: input.generatorModel } : {}),
        importHints: genResult.importHints,
        maxBaseRepairAttempts: input.maxBaseRepairAttempts ?? 1,
        verify: (candidateId, candidateCode) =>
          verifyCandidate({
            backend,
            prepared,
            candidateId,
            candidateCode,
            confirmationRuns: input.confirmationRuns ?? 2,
            ...(input.processTimeoutMs !== undefined
              ? { processTimeoutMs: input.processTimeoutMs }
              : {}),
          }),
      });
      if (verified.repaired) repairedOnBase += 1;
      totalInputTokens += verified.usage.inputTokens;
      totalOutputTokens += verified.usage.outputTokens;
      finalCandidates.push(verified.candidate);
      receipts.push(verified.receipt);
    }
  } finally {
    await backend.cleanup(prepared);
  }

  // Stage 4: Deterministic RubFake Filter
  const rubFakeVerdicts: RubFakeVerdict[] = [];
  const weakCatchItems: CandidatePipelineItem[] = [];
  let verifiedWeakCatches = 0;
  let survivedRubFake = 0;

  for (let i = 0; i < finalCandidates.length; i++) {
    const candidate = finalCandidates[i]!;
    const receipt = receipts[i]!;
    const verdict = evaluateRubFake({
      candidateCode: candidate.code,
      receipt,
      diffContext,
      packageRelativeDir: pkgRelDir,
    });
    rubFakeVerdicts.push(verdict);

    if (receipt.verdict === 'VERIFIED_WEAK_CATCH') {
      verifiedWeakCatches += 1;
      if (verdict.action !== 'KILL') {
        survivedRubFake += 1;
      }
      weakCatchItems.push({ candidate, receipt, rubFake: verdict });
    }
  }

  // Stage 5: Calibrated Multi-Model Assessor Ensemble & Unified Ranking
  const assessorResult = await assessAndRankCandidates({
    items: weakCatchItems,
    diffContext,
    judges: input.judges,
    ...(input.assessorConfig !== undefined ? { config: input.assessorConfig } : {}),
  });
  totalInputTokens += assessorResult.usage.inputTokens;
  totalOutputTokens += assessorResult.usage.outputTokens;

  return PrVerificationReportSchema.parse({
    schemaVersion: '1.0',
    repoRoot: diffContext.repoRoot,
    baseSha: diffContext.baseSha,
    headSha: diffContext.headSha,
    diffContext,
    candidates: finalCandidates,
    receipts,
    rubFakeVerdicts,
    assessments: assessorResult.assessments,
    surfacedCatches: assessorResult.surfacedCatches,
    telemetry: {
      totalDurationMs: Math.max(0, Date.now() - pipelineStart),
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      funnel: {
        generated: finalCandidates.length,
        repairedOnBase,
        verifiedWeakCatches,
        survivedRubFake,
        assessed: assessorResult.assessments.filter((a) => a.rubFakeAction !== 'KILL').length,
        surfaced: assessorResult.surfacedCatches.length,
      },
    },
    completedAt: new Date().toISOString(),
  });
}
