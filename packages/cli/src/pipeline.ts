import process from 'node:process';
import {
  PrVerificationReportSchema,
  REPORT_SCHEMA_VERSION,
  ZERO_USAGE,
  addUsage,
  isWithin,
  openSandboxSession,
  throwIfAborted,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type GeneratedCandidate,
  type LlmClient,
  type LlmTokenUsage,
  type PipelineTelemetry,
  type PrVerificationReport,
  type ReportProvenance,
  type RubFakeVerdict,
  type SandboxBackend,
  type SandboxIsolation,
  type TokenUsage,
  type UsageByRole,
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
  type EphemeralImportHint,
  type GenerationStrategyMode,
  type StrategyError,
} from '@jittest-ts/generators';
import { evaluateRubFake, type RubFakeConfig } from '@jittest-ts/rubfake';
import { LocalWorktreeBackend, verifyCandidate } from '@jittest-ts/sandbox-runner';

export interface PipelineProvenanceInput {
  toolVersion: string;
  /** Effective, secret-free configuration echoed into the report. */
  config: Record<string, unknown>;
  replay: boolean;
  /** Provider/model labels when clients are wrappers (record/replay) that hide them. */
  generator?: { provider: string; model: string };
  judges?: readonly { judgeId: string; provider: string; model: string }[];
}

export interface RunPrPipelineInput {
  repoRoot: string;
  baseRef: string;
  headRef: string;
  prTitle?: string;
  prBody?: string;
  /** Run every candidate in this package; when omitted, candidates are routed per owning package. */
  packageRelativeDir?: string;
  strategyMode?: GenerationStrategyMode;
  maxCandidates?: number;
  maxBaseRepairAttempts?: number;
  confirmationRuns?: number;
  cleanInstall?: boolean;
  allowInstallScripts?: boolean;
  processTimeoutMs?: number;
  isolation?: Partial<SandboxIsolation>;
  generatorClient: LlmClient;
  generatorModel?: string;
  generationMaxOutputTokens?: number;
  repairMaxOutputTokens?: number;
  judges: readonly JudgeSpec[];
  assessorConfig?: AssessorConfig;
  rubFakeConfig?: RubFakeConfig;
  backend?: SandboxBackend;
  signal?: AbortSignal;
  provenance?: PipelineProvenanceInput;
}

/** Splits a candidate budget across `n` groups (every group gets at least one). */
export function splitBudget(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const remainder = total % n;
  return Array.from({ length: n }, (_, i) => Math.max(1, base + (i < remainder ? 1 : 0)));
}

/** Owning package (longest matching root) for a repo-relative file path. */
function owningPackageOf(filePath: string, packageDirs: readonly string[]): string {
  let best: string | undefined;
  for (const dir of packageDirs) {
    if (isWithin(dir, filePath) && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best ?? packageDirs[0] ?? '';
}

function changedSourcePackageDirs(diffContext: DiffContextBundle): string[] {
  const dirs = diffContext.owningPackages.map((p) => p.relativeRootDir);
  const used = new Set(
    diffContext.changedFiles
      .filter((f) => f.category === 'source')
      .map((f) => owningPackageOf(f.path, dirs)),
  );
  return [...used].sort();
}

function buildProvenance(input: RunPrPipelineInput): ReportProvenance {
  const generator = input.provenance?.generator ?? {
    provider: input.generatorClient.provider,
    model: input.generatorModel ?? input.generatorClient.defaultModel,
  };
  const judges =
    input.provenance?.judges ??
    input.judges.map((j) => ({
      judgeId: j.judgeId,
      provider: j.client.provider,
      model: j.model ?? j.client.defaultModel,
    }));
  return {
    toolVersion: input.provenance?.toolVersion ?? 'unknown',
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    config: input.provenance?.config ?? {},
    llm: {
      generator,
      judges: [...judges],
      judgeIsGenerator: judges.some(
        (j) => j.provider === generator.provider && j.model === generator.model,
      ),
    },
    replay: input.provenance?.replay ?? false,
  };
}

interface ReportParts {
  diffContext: DiffContextBundle;
  candidates: GeneratedCandidate[];
  receipts: CandidateVerificationReceipt[];
  rubFakeVerdicts: RubFakeVerdict[];
  assessments: PrVerificationReport['assessments'];
  surfacedCatches: PrVerificationReport['surfacedCatches'];
  usage: LlmTokenUsage;
  funnel: PipelineTelemetry['funnel'];
  strategyErrors: StrategyError[];
  targetPackages: string[];
  packageErrors: { packageRelativeDir: string; message: string }[];
  repairErrors: { candidateId: string; message: string }[];
  usageByRole: UsageByRole;
}

function emptyParts(diffContext: DiffContextBundle): ReportParts {
  return {
    diffContext,
    candidates: [],
    receipts: [],
    rubFakeVerdicts: [],
    assessments: [],
    surfacedCatches: [],
    usage: { ...ZERO_USAGE },
    funnel: {
      generated: 0,
      repairedOnBase: 0,
      verifiedWeakCatches: 0,
      survivedRubFake: 0,
      assessed: 0,
      surfaced: 0,
    },
    strategyErrors: [],
    targetPackages: [],
    packageErrors: [],
    repairErrors: [],
    usageByRole: { generation: {}, repair: { ...ZERO_USAGE }, judges: {} },
  };
}

const toTokenUsage = (u: LlmTokenUsage): TokenUsage => ({
  inputTokens: u.inputTokens,
  outputTokens: u.outputTokens,
});

function buildReport(
  input: RunPrPipelineInput,
  parts: ReportParts,
  start: number,
): PrVerificationReport {
  return PrVerificationReportSchema.parse({
    schemaVersion: REPORT_SCHEMA_VERSION,
    provenance: buildProvenance(input),
    repoRoot: parts.diffContext.repoRoot,
    baseSha: parts.diffContext.baseSha,
    headSha: parts.diffContext.headSha,
    diffContext: parts.diffContext,
    candidates: parts.candidates,
    receipts: parts.receipts,
    rubFakeVerdicts: parts.rubFakeVerdicts,
    assessments: parts.assessments,
    surfacedCatches: parts.surfacedCatches,
    telemetry: {
      totalDurationMs: Math.max(0, Date.now() - start),
      inputTokens: parts.usage.inputTokens,
      outputTokens: parts.usage.outputTokens,
      funnel: parts.funnel,
      ...(parts.strategyErrors.length > 0 ? { strategyErrors: parts.strategyErrors } : {}),
      ...(parts.targetPackages.length > 0 ? { targetPackages: parts.targetPackages } : {}),
      ...(parts.packageErrors.length > 0 ? { packageErrors: parts.packageErrors } : {}),
      ...(parts.repairErrors.length > 0 ? { repairErrors: parts.repairErrors } : {}),
      usageByRole: parts.usageByRole,
    },
    completedAt: new Date().toISOString(),
  });
}

interface PackageGroup {
  packageRelativeDir: string;
  candidates: GeneratedCandidate[];
  importHints: EphemeralImportHint[];
}

interface VerifiedCandidate {
  candidate: GeneratedCandidate;
  receipt: CandidateVerificationReceipt;
  packageRelativeDir: string;
}

/**
 * Executes the complete 5-stage `jittest-ts` verification pipeline (ADR-007):
 * diff-context -> generators -> sandbox-runner (with base-only 1-shot repair) -> rubfake -> assessor.
 *
 * Multi-package diffs are routed per owning package: candidates are generated with that
 * package's import paths and executed in a sandbox session prepared for that package.
 */
export async function runPrVerificationPipeline(
  input: RunPrPipelineInput,
): Promise<PrVerificationReport> {
  const start = Date.now();
  const { signal } = input;
  const withSignal = signal !== undefined ? { signal } : {};

  // Stage 1: Diff Context Extraction
  const diffContext = await extractDiffContext({
    repoRoot: input.repoRoot,
    baseRef: input.baseRef,
    headRef: input.headRef,
    ...(input.prTitle !== undefined ? { prTitle: input.prTitle } : {}),
    ...(input.prBody !== undefined ? { prBody: input.prBody } : {}),
  });
  throwIfAborted(signal);

  const parts = emptyParts(diffContext);
  const changedPackages = changedSourcePackageDirs(diffContext);
  if (changedPackages.length === 0) return buildReport(input, parts, start);

  const targetPackages =
    input.packageRelativeDir !== undefined ? [input.packageRelativeDir] : changedPackages;
  parts.targetPackages = targetPackages;

  // Stage 2: Candidate Test Generation (Dodgy-Diff + Intent-Aware), per target package
  const budgets = splitBudget(input.maxCandidates ?? 6, targetPackages.length);
  const groups: PackageGroup[] = [];
  let firstGenerationError: unknown;
  for (const [idx, pkg] of targetPackages.entries()) {
    let gen: Awaited<ReturnType<typeof generateCandidates>>;
    try {
      gen = await generateCandidates({
        diffContext,
        client: input.generatorClient,
        strategyMode: input.strategyMode ?? 'both',
        maxCandidates: budgets[idx]!,
        packageRelativeDir: pkg,
        ...(targetPackages.length > 1 ? { idPrefix: `p${idx + 1}-` } : {}),
        ...(input.generatorModel !== undefined ? { model: input.generatorModel } : {}),
        ...(input.generationMaxOutputTokens !== undefined
          ? { maxOutputTokens: input.generationMaxOutputTokens }
          : {}),
        ...withSignal,
      });
    } catch (err) {
      // One package's failure must not discard the others; only a total failure is fatal.
      throwIfAborted(signal);
      firstGenerationError ??= err;
      parts.packageErrors.push({
        packageRelativeDir: pkg,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    parts.usage = addUsage(parts.usage, gen.usage);
    for (const [strategy, u] of Object.entries(gen.usageByStrategy)) {
      const key = strategy as keyof UsageByRole['generation'];
      parts.usageByRole.generation[key] = toTokenUsage(
        addUsage(parts.usageByRole.generation[key] ?? ZERO_USAGE, u),
      );
    }
    parts.strategyErrors.push(...gen.strategyErrors);
    if (gen.candidates.length > 0) {
      groups.push({
        packageRelativeDir: pkg,
        candidates: gen.candidates,
        importHints: gen.importHints,
      });
    }
  }
  if (parts.packageErrors.length === targetPackages.length) {
    throw firstGenerationError instanceof Error
      ? firstGenerationError
      : new Error('Candidate generation failed for every target package.');
  }
  if (groups.length === 0) return buildReport(input, parts, start);

  // Stage 3: Dual-Revision Execution + Base-Only 1-Shot Compile Repair (one session per package)
  const backend = input.backend ?? new LocalWorktreeBackend();
  const verified: VerifiedCandidate[] = [];
  for (const group of groups) {
    throwIfAborted(signal);
    const owner = diffContext.owningPackages.find(
      (p) => p.relativeRootDir === group.packageRelativeDir,
    );
    await using session = await openSandboxSession(backend, {
      repoRoot: diffContext.repoRoot,
      baseSha: diffContext.baseSha,
      headSha: diffContext.headSha,
      packageRelativeDir: group.packageRelativeDir,
      cleanInstall: input.cleanInstall ?? false,
      ...(input.allowInstallScripts !== undefined
        ? { allowInstallScripts: input.allowInstallScripts }
        : {}),
      changedPackageDirs: changedPackages,
      ...(owner?.vitestConfigPath !== undefined
        ? { vitestConfigPath: owner.vitestConfigPath }
        : {}),
      ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
      ...withSignal,
    });

    for (const candidate of group.candidates) {
      const res = await verifyCandidateWithBaseRepair({
        candidate,
        client: input.generatorClient,
        importHints: group.importHints,
        maxBaseRepairAttempts: input.maxBaseRepairAttempts ?? 1,
        ...(input.generatorModel !== undefined ? { model: input.generatorModel } : {}),
        ...(input.repairMaxOutputTokens !== undefined
          ? { maxOutputTokens: input.repairMaxOutputTokens }
          : {}),
        ...withSignal,
        verify: (candidateId, candidateCode) =>
          verifyCandidate({
            backend: session.backend,
            prepared: session.prepared,
            candidateId,
            candidateCode,
            confirmationRuns: input.confirmationRuns ?? 2,
            ...(input.processTimeoutMs !== undefined
              ? { processTimeoutMs: input.processTimeoutMs }
              : {}),
            ...withSignal,
          }),
      });
      if (res.repaired) parts.funnel.repairedOnBase += 1;
      if (res.repairError !== undefined) {
        parts.repairErrors.push({ candidateId: candidate.candidateId, message: res.repairError });
      }
      parts.usage = addUsage(parts.usage, res.usage);
      parts.usageByRole.repair = toTokenUsage(addUsage(parts.usageByRole.repair, res.usage));
      verified.push({
        // Record the execution package so offline re-scoring uses the same scope (V2).
        candidate: { ...res.candidate, packageRelativeDir: group.packageRelativeDir },
        receipt: res.receipt,
        packageRelativeDir: group.packageRelativeDir,
      });
    }
  }

  // Stage 4: Deterministic RubFake Filter
  const weakCatchItems: CandidatePipelineItem[] = [];
  for (const { candidate, receipt, packageRelativeDir } of verified) {
    const verdict = evaluateRubFake({
      candidateCode: candidate.code,
      receipt,
      diffContext,
      packageRelativeDir,
      ...(input.rubFakeConfig !== undefined ? { config: input.rubFakeConfig } : {}),
    });
    parts.candidates.push(candidate);
    parts.receipts.push(receipt);
    parts.rubFakeVerdicts.push(verdict);
    if (receipt.verdict === 'VERIFIED_WEAK_CATCH') {
      parts.funnel.verifiedWeakCatches += 1;
      if (verdict.action !== 'KILL') parts.funnel.survivedRubFake += 1;
      weakCatchItems.push({ candidate, receipt, rubFake: verdict });
    }
  }
  parts.funnel.generated = parts.candidates.length;
  throwIfAborted(signal);

  // Stage 5: Multi-Model Assessor Ensemble & Unified Ranking
  const assessed = await assessAndRankCandidates({
    items: weakCatchItems,
    diffContext,
    judges: input.judges,
    ...(input.assessorConfig !== undefined ? { config: input.assessorConfig } : {}),
    ...withSignal,
  });
  parts.usage = addUsage(parts.usage, assessed.usage);
  for (const [judgeId, u] of Object.entries(assessed.usageByJudge)) {
    parts.usageByRole.judges[judgeId] = toTokenUsage(u);
  }
  parts.assessments = assessed.assessments;
  parts.surfacedCatches = assessed.surfacedCatches;
  parts.funnel.assessed = assessed.assessments.filter((a) => a.ensembleStatus !== 'GATED').length;
  parts.funnel.surfaced = assessed.surfacedCatches.length;

  return buildReport(input, parts, start);
}
