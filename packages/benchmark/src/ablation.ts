import {
  clamp01,
  round4,
  type GeneratedCandidate,
  type GenerationStrategy,
  type PrVerificationReport,
  type RubFakeRuleId,
  type RubFakeVerdict,
} from '@jittest-ts/core';
import {
  DEFAULT_DISAGREEMENT_PENALTY,
  DEFAULT_MAX_SURFACED_PER_PR,
  DEFAULT_RUBFAKE_WEIGHT,
  DEFAULT_SURFACE_THRESHOLD,
  catchDedupKey,
  fuseJudgeVotes,
  resolveFusionConfig,
  selectSurfacedCatches,
  type AssessorConfig,
} from '@jittest-ts/assessor';
import { evaluateRubFake, type RubFakeConfig } from '@jittest-ts/rubfake';
import {
  filterManifestCases,
  type BenchmarkCase,
  type BenchmarkManifest,
  type BenchmarkSplit,
} from './manifest.js';
import {
  comparePairedOutcomesMcNemar,
  evaluateArmOutcomes,
  holmAdjust,
  type ArmEvaluationMetrics,
  type ModelPricePerMillion,
  type PairedMcNemarResult,
  type ScoredCaseOutcome,
} from './metrics.js';

export interface OfflineRescoreOptions {
  strategyMode?: GenerationStrategy | 'both';
  /** When true, ignores RubFake KILL veto and forces rubFakeWeight = 0. */
  disableRubFakeEntirely?: boolean;
  /** Optional RubFake config override (re-runs evaluateRubFake deterministically, e.g. for LORO). */
  rubFakeConfig?: RubFakeConfig;
  /** Restrict judge votes to a subset of judgeIds. Empty array = rubfake-only (0 judges). */
  judgeIds?: readonly string[];
  assessorConfig?: AssessorConfig;
}

function candidateMatchesStrategy(
  cand: GeneratedCandidate,
  mode: GenerationStrategy | 'both',
): boolean {
  if (mode === 'both') return true;
  const strategies = cand.generatedByStrategies ?? [cand.strategy];
  return strategies.includes(mode);
}

/**
 * Tokens an arm would have spent, from the report's per-role usage (schema 1.2): generation for
 * the strategies the arm keeps, all repair usage, and only the judges the arm keeps. Older
 * reports without `usageByRole` fall back to the full run's totals (V1).
 */
function armTokens(
  report: PrVerificationReport,
  strategyMode: GenerationStrategy | 'both',
  judgeIds: readonly string[] | undefined,
): { inputTokens: number; outputTokens: number; attributed: boolean } {
  const byRole = report.telemetry.usageByRole;
  if (!byRole) {
    return {
      inputTokens: report.telemetry.inputTokens,
      outputTokens: report.telemetry.outputTokens,
      attributed: false,
    };
  }
  let inputTokens = byRole.repair.inputTokens;
  let outputTokens = byRole.repair.outputTokens;
  for (const [strategy, u] of Object.entries(byRole.generation)) {
    if (strategyMode !== 'both' && strategy !== strategyMode) continue;
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
  }
  for (const [judgeId, u] of Object.entries(byRole.judges)) {
    if (judgeIds !== undefined && !judgeIds.includes(judgeId)) continue;
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
  }
  return { inputTokens, outputTokens, attributed: true };
}

/**
 * Re-evaluates a captured `PrVerificationReport` offline under an alternative strategy,
 * RubFake config, judge subset, or fusion config with zero LLM calls (ADR-010).
 */
export function rescoreReportOffline(
  spec: BenchmarkCase,
  report: PrVerificationReport,
  options: OfflineRescoreOptions = {},
): ScoredCaseOutcome {
  const strategyMode = options.strategyMode ?? 'both';
  const disableRubFake = options.disableRubFakeEntirely ?? false;
  const assessorConfig: AssessorConfig = {
    ...options.assessorConfig,
    ...(disableRubFake ? { rubFakeWeight: 0 } : {}),
  };
  const surfaceThreshold = resolveFusionConfig(assessorConfig).thresholds.surface;
  const maxSurfaced = Math.max(0, assessorConfig.maxSurfacedPerPr ?? DEFAULT_MAX_SURFACED_PER_PR);

  const receiptById = new Map(report.receipts.map((r) => [r.candidateId, r]));
  const assessmentById = new Map(report.assessments.map((a) => [a.candidateId, a]));

  const filteredCandidates = report.candidates.filter((c) =>
    candidateMatchesStrategy(c, strategyMode),
  );

  interface ScoredEntry {
    candidateId: string;
    finalScore: number;
    rubFakePriorScore: number;
    surfaceable: boolean;
    dedupKey: string;
  }

  let repairedOnBase = 0;
  let verifiedWeakCatches = 0;
  let survivedRubFake = 0;
  let assessedCount = 0;
  const scoredEntries: ScoredEntry[] = [];

  for (const cand of filteredCandidates) {
    if (cand.repairAttempts > 0) repairedOnBase += 1;
    const receipt = receiptById.get(cand.candidateId);
    if (receipt?.verdict !== 'VERIFIED_WEAK_CATCH') continue;
    verifiedWeakCatches += 1;

    // RubFake is re-evaluated for EVERY arm (baseline included) with the package the candidate
    // actually ran in, so arm deltas isolate the change under study rather than mixing in
    // stored-vs-current code or package-scope drift (V2).
    const packageRelativeDir = cand.packageRelativeDir ?? spec.packageRelativeDir;
    const rubFake: RubFakeVerdict = evaluateRubFake({
      candidateCode: cand.code,
      receipt,
      diffContext: report.diffContext,
      ...(packageRelativeDir !== undefined ? { packageRelativeDir } : {}),
      ...(options.rubFakeConfig !== undefined ? { config: options.rubFakeConfig } : {}),
    });
    const dedupKey = catchDedupKey({ candidate: cand, receipt, rubFake });

    const isKilled = !disableRubFake && rubFake.action === 'KILL';
    if (!isKilled) survivedRubFake += 1;

    if (isKilled) {
      scoredEntries.push({
        candidateId: cand.candidateId,
        finalScore: 0,
        rubFakePriorScore: 0,
        surfaceable: false,
        dedupKey,
      });
      continue;
    }

    const effectivePrior = disableRubFake ? 0.5 : rubFake.priorScore;
    const origAssessment = assessmentById.get(cand.candidateId);

    // Zero-judge rubfake-only arm
    if (options.judgeIds?.length === 0) {
      assessedCount += 1;
      const finalScore = round4(effectivePrior);
      scoredEntries.push({
        candidateId: cand.candidateId,
        finalScore,
        rubFakePriorScore: effectivePrior,
        surfaceable: finalScore >= surfaceThreshold,
        dedupKey,
      });
      continue;
    }

    const allowedJudges = options.judgeIds ? new Set(options.judgeIds) : undefined;
    const rawVotes = origAssessment?.votes ?? [];
    const okVotes = rawVotes.filter(
      (v) =>
        v.parseStatus === 'OK' && (allowedJudges === undefined || allowedJudges.has(v.judgeId)),
    );

    if (okVotes.length === 0) {
      // No recorded judge votes available (e.g., degraded or killed without --assess-killed)
      const fallbackScore = disableRubFake ? 0 : round4(effectivePrior);
      const canSurface =
        !disableRubFake &&
        (assessorConfig.allowRubFakeOnlySurfacing ?? false) &&
        fallbackScore >= surfaceThreshold;
      scoredEntries.push({
        candidateId: cand.candidateId,
        finalScore: fallbackScore,
        rubFakePriorScore: effectivePrior,
        surfaceable: canSurface,
        dedupKey,
      });
      continue;
    }

    assessedCount += 1;
    const fused = fuseJudgeVotes(okVotes, effectivePrior, assessorConfig);
    scoredEntries.push({
      candidateId: cand.candidateId,
      finalScore: fused.finalScore,
      rubFakePriorScore: effectivePrior,
      surfaceable: fused.decision === 'SURFACE_CATCH',
      dedupKey,
    });
  }

  const { ranked, surfaced } = selectSurfacedCatches(scoredEntries, maxSurfaced);
  const surfacedCount = surfaced.length;
  const tokens = armTokens(report, strategyMode, options.judgeIds);

  return {
    caseId: spec.id,
    label: spec.label,
    constructionMethod: spec.constructionMethod,
    repoId: spec.repoId,
    split: spec.split,
    predictedPositive: surfacedCount > 0,
    topScore: ranked[0]?.finalScore ?? 0,
    durationMs: report.telemetry.totalDurationMs,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    tokensAttributed: tokens.attributed,
    funnel: {
      generated: filteredCandidates.length,
      repairedOnBase,
      verifiedWeakCatches,
      survivedRubFake,
      assessed: assessedCount,
      surfaced: surfacedCount,
    },
  };
}

export interface AblationArmResult {
  armId: string;
  description: string;
  judgeIsGenerator?: boolean;
  metrics: ArmEvaluationMetrics;
  vsBaselineMcNemar?: PairedMcNemarResult;
}

export interface LoroRuleImpact {
  ruleId: RubFakeRuleId;
  triggeredOnPositives: number;
  triggeredOnNegatives: number;
  precisionDeltaWhenDisabled: number;
  recallDeltaWhenDisabled: number;
  fprDeltaWhenDisabled: number;
}

export interface AblationSuiteResult {
  manifestName: string;
  split: BenchmarkSplit | 'all';
  evaluatedCases: number;
  missingCaseIds: string[];
  baselineArmId: string;
  arms: AblationArmResult[];
  loroRubFakeRules: LoroRuleImpact[];
}

export interface RunAblationSuiteOptions {
  split?: BenchmarkSplit | 'all';
  assessorConfig?: AssessorConfig;
  price?: ModelPricePerMillion;
}

/**
 * Runs the complete ADR-010 offline ablation matrix (strategy, RubFake, LORO, single-judge vs ensemble)
 * from captured `PrVerificationReport` artifacts with zero LLM calls.
 */
export function runAblationSuite(
  manifest: BenchmarkManifest,
  reportsByCaseId: ReadonlyMap<string, PrVerificationReport>,
  options: RunAblationSuiteOptions = {},
): AblationSuiteResult {
  const split = options.split ?? 'all';
  const targetCases = filterManifestCases(manifest, { split });

  const present: { spec: BenchmarkCase; report: PrVerificationReport }[] = [];
  const missingCaseIds: string[] = [];
  for (const spec of targetCases) {
    const report = reportsByCaseId.get(spec.id);
    if (report) present.push({ spec, report });
    else missingCaseIds.push(spec.id);
  }

  // Discover all judgeIds and self-judge provenance from reports
  const judgeIdsSet = new Set<string>();
  const selfJudgeIds = new Set<string>();
  const triggeredRulesPos = new Map<RubFakeRuleId, number>();
  const triggeredRulesNeg = new Map<RubFakeRuleId, number>();

  for (const { spec, report } of present) {
    const genRef = report.provenance?.llm.generator;
    for (const a of report.assessments) {
      for (const v of a.votes) {
        judgeIdsSet.add(v.judgeId);
        if (genRef?.provider === v.provider && genRef.model === v.model) {
          selfJudgeIds.add(v.judgeId);
        }
      }
    }
    const receiptById = new Map(report.receipts.map((r) => [r.candidateId, r]));
    for (const v of report.rubFakeVerdicts) {
      if (receiptById.get(v.candidateId)?.verdict !== 'VERIFIED_WEAK_CATCH') continue;
      for (const f of v.findings) {
        const target = spec.label === 'bug_introducing' ? triggeredRulesPos : triggeredRulesNeg;
        target.set(f.ruleId, (target.get(f.ruleId) ?? 0) + 1);
      }
    }
  }

  const evalArm = (
    armId: string,
    description: string,
    rescoreOpts: OfflineRescoreOptions,
    baselineOutcomes?: readonly ScoredCaseOutcome[],
    judgeIsGenerator?: boolean,
  ): { result: AblationArmResult; outcomes: ScoredCaseOutcome[] } => {
    const outcomes = present.map(({ spec, report }) =>
      rescoreReportOffline(spec, report, {
        ...rescoreOpts,
        assessorConfig: { ...options.assessorConfig, ...rescoreOpts.assessorConfig },
      }),
    );
    const metrics = evaluateArmOutcomes(outcomes, options.price);
    const vsBaselineMcNemar = baselineOutcomes
      ? comparePairedOutcomesMcNemar(baselineOutcomes, outcomes)
      : undefined;
    return {
      outcomes,
      result: {
        armId,
        description,
        ...(judgeIsGenerator !== undefined ? { judgeIsGenerator } : {}),
        metrics,
        ...(vsBaselineMcNemar !== undefined ? { vsBaselineMcNemar } : {}),
      },
    };
  };

  const baseline = evalArm('full', 'Full pipeline (both strategies + RubFake + full ensemble)', {
    strategyMode: 'both',
  });
  const arms: AblationArmResult[] = [baseline.result];

  // 1. Generation strategy ablations
  arms.push(
    evalArm(
      'strategy:dodgy-diff',
      'Dodgy-Diff generator only (PR metadata withheld)',
      { strategyMode: 'dodgy-diff' },
      baseline.outcomes,
    ).result,
  );
  arms.push(
    evalArm(
      'strategy:intent-aware',
      'Intent-Aware generator only (with PR metadata)',
      { strategyMode: 'intent-aware' },
      baseline.outcomes,
    ).result,
  );

  // 2. RubFake ablations
  arms.push(
    evalArm(
      'rubfake:kill-only',
      'RubFake KILL gate active, prior fusion disabled (rubFakeWeight=0)',
      { strategyMode: 'both', assessorConfig: { rubFakeWeight: 0 } },
      baseline.outcomes,
    ).result,
  );
  arms.push(
    evalArm(
      'rubfake:none',
      'RubFake completely disabled (no KILL veto, rubFakeWeight=0)',
      { strategyMode: 'both', disableRubFakeEntirely: true },
      baseline.outcomes,
    ).result,
  );

  // 3. Judge ensemble ablations
  arms.push(
    evalArm(
      'judges:rubfake-only',
      'Zero LLM judges (RubFake priorScore only)',
      {
        strategyMode: 'both',
        judgeIds: [],
        assessorConfig: { allowRubFakeOnlySurfacing: true },
      },
      baseline.outcomes,
    ).result,
  );

  for (const judgeId of [...judgeIdsSet].sort()) {
    arms.push(
      evalArm(
        `judge:${judgeId}`,
        `Single judge (${judgeId}) + RubFake fusion`,
        { strategyMode: 'both', judgeIds: [judgeId] },
        baseline.outcomes,
        selfJudgeIds.has(judgeId),
      ).result,
    );
  }

  // 4. Leave-One-Rule-Out (LORO) audit for every RubFake rule that triggered on weak catches
  const allTriggeredRules = new Set<RubFakeRuleId>([
    ...triggeredRulesPos.keys(),
    ...triggeredRulesNeg.keys(),
  ]);
  const loroRubFakeRules: LoroRuleImpact[] = [];
  for (const ruleId of [...allTriggeredRules].sort()) {
    const withoutRule = evalArm(`loro:${ruleId}`, `Without ${ruleId}`, {
      strategyMode: 'both',
      rubFakeConfig: { disabledRules: [ruleId] },
    });
    loroRubFakeRules.push({
      ruleId,
      triggeredOnPositives: triggeredRulesPos.get(ruleId) ?? 0,
      triggeredOnNegatives: triggeredRulesNeg.get(ruleId) ?? 0,
      precisionDeltaWhenDisabled: round4(
        withoutRule.result.metrics.precision.estimate - baseline.result.metrics.precision.estimate,
      ),
      recallDeltaWhenDisabled: round4(
        withoutRule.result.metrics.recall.estimate - baseline.result.metrics.recall.estimate,
      ),
      fprDeltaWhenDisabled: round4(
        withoutRule.result.metrics.falsePositiveRate.estimate -
          baseline.result.metrics.falsePositiveRate.estimate,
      ),
    });
  }

  // Holm-Bonferroni across every arm compared against the baseline (V5).
  const compared = arms.filter((a) => a.vsBaselineMcNemar !== undefined);
  const adjusted = holmAdjust(compared.map((a) => a.vsBaselineMcNemar!.pValue));
  compared.forEach((a, i) => {
    a.vsBaselineMcNemar!.pValueHolm = adjusted[i]!;
  });

  return {
    manifestName: manifest.name,
    split,
    evaluatedCases: present.length,
    missingCaseIds,
    baselineArmId: 'full',
    arms,
    loroRubFakeRules,
  };
}

export interface CalibrationGrid {
  rubFakeWeights?: readonly number[];
  surfaceThresholds?: readonly number[];
  disagreementPenalties?: readonly number[];
}

export interface CalibratedFusionParams {
  rubFakeWeight: number;
  surfaceThreshold: number;
  disagreementPenalty: number;
}

export interface CalibrationResult {
  manifestName: string;
  maxFprConstraint: number;
  gridEvaluated: number;
  constraintSatisfied: boolean;
  defaultParams: CalibratedFusionParams;
  calibratedParams: CalibratedFusionParams;
  devDefault: ArmEvaluationMetrics;
  devCalibrated: ArmEvaluationMetrics;
  evalDefault: ArmEvaluationMetrics;
  evalCalibrated: ArmEvaluationMetrics;
  evalMcNemar: PairedMcNemarResult;
  /** Drop-in `jittest.config.json` keys reproducing the calibrated fusion exactly (V3). */
  jittestConfigSnippet: {
    rubfakeWeight: number;
    surfaceThreshold: number;
    disagreementPenalty: number;
  };
}

export interface CalibrateFusionOptions {
  /** Maximum tolerated false positive rate on `dev` (default 0.10). */
  maxFpr?: number;
  grid?: CalibrationGrid;
  baseAssessorConfig?: AssessorConfig;
}

const DEFAULT_CALIBRATION_GRID: Required<CalibrationGrid> = {
  rubFakeWeights: [0, 0.1, 0.15, 0.2, 0.25, 0.35, 0.5],
  surfaceThresholds: [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85],
  disagreementPenalties: [0, 0.1, 0.15, 0.25],
};

/**
 * Grid-searches `(rubFakeWeight, surfaceThreshold, disagreementPenalty)` strictly on `split === 'dev'`
 * maximizing F1 under `falsePositiveRate <= maxFpr`, then evaluates untouched on `split === 'eval'`.
 */
export function calibrateFusion(
  manifest: BenchmarkManifest,
  reportsByCaseId: ReadonlyMap<string, PrVerificationReport>,
  options: CalibrateFusionOptions = {},
): CalibrationResult {
  const maxFpr = clamp01(options.maxFpr ?? 0.1);
  const weights = options.grid?.rubFakeWeights ?? DEFAULT_CALIBRATION_GRID.rubFakeWeights;
  const thresholds = options.grid?.surfaceThresholds ?? DEFAULT_CALIBRATION_GRID.surfaceThresholds;
  const penalties =
    options.grid?.disagreementPenalties ?? DEFAULT_CALIBRATION_GRID.disagreementPenalties;

  const devCases = filterManifestCases(manifest, { split: 'dev' }).filter((c) =>
    reportsByCaseId.has(c.id),
  );
  const evalCases = filterManifestCases(manifest, { split: 'eval' }).filter((c) =>
    reportsByCaseId.has(c.id),
  );

  if (devCases.length === 0) {
    throw new Error('Cannot calibrate fusion: no captured reports found for split === "dev".');
  }

  const defaultParams: CalibratedFusionParams = {
    rubFakeWeight: options.baseAssessorConfig?.rubFakeWeight ?? DEFAULT_RUBFAKE_WEIGHT,
    surfaceThreshold: options.baseAssessorConfig?.surfaceThreshold ?? DEFAULT_SURFACE_THRESHOLD,
    disagreementPenalty:
      options.baseAssessorConfig?.disagreementPenalty ?? DEFAULT_DISAGREEMENT_PENALTY,
  };

  const evaluateParams = (
    cases: readonly BenchmarkCase[],
    params: CalibratedFusionParams,
  ): { outcomes: ScoredCaseOutcome[]; metrics: ArmEvaluationMetrics } => {
    const outcomes = cases.map((spec) =>
      rescoreReportOffline(spec, reportsByCaseId.get(spec.id)!, {
        strategyMode: 'both',
        assessorConfig: {
          ...options.baseAssessorConfig,
          rubFakeWeight: params.rubFakeWeight,
          surfaceThreshold: params.surfaceThreshold,
          disagreementPenalty: params.disagreementPenalty,
        },
      }),
    );
    return { outcomes, metrics: evaluateArmOutcomes(outcomes) };
  };

  const paramDistFromDefault = (p: CalibratedFusionParams): number =>
    Math.abs(p.rubFakeWeight - defaultParams.rubFakeWeight) +
    Math.abs(p.surfaceThreshold - defaultParams.surfaceThreshold) +
    Math.abs(p.disagreementPenalty - defaultParams.disagreementPenalty);

  interface CandidateGridPoint {
    params: CalibratedFusionParams;
    metrics: ArmEvaluationMetrics;
    meetsConstraint: boolean;
  }

  const allPoints: CandidateGridPoint[] = [];
  for (const rubFakeWeight of weights) {
    for (const surfaceThreshold of thresholds) {
      for (const disagreementPenalty of penalties) {
        const params = { rubFakeWeight, surfaceThreshold, disagreementPenalty };
        const { metrics } = evaluateParams(devCases, params);
        allPoints.push({
          params,
          metrics,
          meetsConstraint: metrics.falsePositiveRate.estimate <= maxFpr,
        });
      }
    }
  }

  const feasible = allPoints.filter((pt) => pt.meetsConstraint);
  const pool = feasible.length > 0 ? feasible : allPoints;
  pool.sort(
    (a, b) =>
      b.metrics.f1 - a.metrics.f1 ||
      a.metrics.ece - b.metrics.ece ||
      a.metrics.falsePositiveRate.estimate - b.metrics.falsePositiveRate.estimate ||
      paramDistFromDefault(a.params) - paramDistFromDefault(b.params),
  );

  const best = pool[0]!;
  const devDefault = evaluateParams(devCases, defaultParams).metrics;
  const evalDefaultRes = evaluateParams(evalCases, defaultParams);
  const evalCalibratedRes = evaluateParams(evalCases, best.params);

  return {
    manifestName: manifest.name,
    maxFprConstraint: maxFpr,
    gridEvaluated: allPoints.length,
    constraintSatisfied: feasible.length > 0,
    defaultParams,
    calibratedParams: best.params,
    devDefault,
    devCalibrated: best.metrics,
    evalDefault: evalDefaultRes.metrics,
    evalCalibrated: evalCalibratedRes.metrics,
    evalMcNemar: comparePairedOutcomesMcNemar(evalDefaultRes.outcomes, evalCalibratedRes.outcomes),
    jittestConfigSnippet: {
      rubfakeWeight: best.params.rubFakeWeight,
      surfaceThreshold: best.params.surfaceThreshold,
      disagreementPenalty: best.params.disagreementPenalty,
    },
  };
}
