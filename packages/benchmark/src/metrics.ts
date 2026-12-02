import { clamp01, round4 } from '@jittest-ts/core';
import type { BenchmarkCase, BenchmarkSplit, ConstructionMethod } from './manifest.js';

export interface WilsonInterval {
  estimate: number;
  lower: number;
  upper: number;
  successes: number;
  total: number;
}

export interface ConfusionMatrix {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
}

export interface ScoredCaseOutcome {
  caseId: string;
  label: BenchmarkCase['label'];
  constructionMethod: ConstructionMethod;
  repoId: string;
  split: BenchmarkSplit;
  predictedPositive: boolean;
  /** Top surviving candidate score in [0, 1] (0 when no candidate survived). */
  topScore: number;
  /** Duration of the captured (full) run; offline arms cannot re-measure latency. */
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  /** True when tokens were attributed to the arm's roles; false = full-run totals (pre-1.2). */
  tokensAttributed?: boolean;
  funnel: {
    generated: number;
    repairedOnBase: number;
    verifiedWeakCatches: number;
    survivedRubFake: number;
    assessed: number;
    surfaced: number;
  };
}

export interface ModelPricePerMillion {
  inputUsd: number;
  outputUsd: number;
}

export interface CoreClassificationMetrics {
  totalCases: number;
  positives: number;
  negatives: number;
  confusion: ConfusionMatrix;
  precision: WilsonInterval;
  recall: WilsonInterval;
  falsePositiveRate: WilsonInterval;
  specificity: number;
  f1: number;
  prAuc: number;
  brierScore: number;
  ece: number;
}

export interface ArmEvaluationMetrics extends CoreClassificationMetrics {
  funnel: {
    generated: number;
    repairedOnBase: number;
    verifiedWeakCatches: number;
    survivedRubFake: number;
    assessed: number;
    surfaced: number;
  };
  latency: {
    medianMs: number;
    p95Ms: number;
  };
  tokens: {
    /** Cases whose tokens were attributed per role (the rest use full-run totals). */
    attributedCases: number;
    totalInput: number;
    totalOutput: number;
    meanInputPerCase: number;
    meanOutputPerCase: number;
    estimatedCostUsd?: number;
  };
  byMethod: Partial<Record<ConstructionMethod, CoreClassificationMetrics>>;
  byRepo: Record<string, CoreClassificationMetrics>;
  bySplit: Partial<Record<BenchmarkSplit, CoreClassificationMetrics>>;
}

const Z_95 = 1.959963984540054;

/**
 * Computes the Wilson score confidence interval (default 95%) for a binomial proportion.
 */
export function wilsonInterval(successes: number, total: number, z = Z_95): WilsonInterval {
  if (total <= 0) {
    return { estimate: 0, lower: 0, upper: 0, successes: 0, total: 0 };
  }
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    estimate: round4(p),
    lower: round4(clamp01(center - margin)),
    upper: round4(clamp01(center + margin)),
    successes,
    total,
  };
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) {
    sum += Math.log(i);
  }
  return sum;
}

/**
 * Exact two-sided McNemar test p-value from discordant paired counts (b, c):
 * b = baseline correct & arm wrong, c = baseline wrong & arm correct.
 */
export function exactMcNemarPValue(b: number, c: number): number {
  const n = b + c;
  if (n <= 0) return 1;
  const k = Math.min(b, c);
  const logNFac = logFactorial(n);
  const logHalfN = -n * Math.LN2;

  let oneSided = 0;
  for (let i = 0; i <= k; i += 1) {
    const logProb = logNFac - logFactorial(i) - logFactorial(n - i) + logHalfN;
    oneSided += Math.exp(logProb);
  }
  return round4(Math.min(1, 2 * oneSided));
}

export interface PairedMcNemarResult {
  bBaselineOnlyCorrect: number;
  cArmOnlyCorrect: number;
  pValue: number;
  /** Holm-Bonferroni adjusted p-value across all arms compared in one ablation suite. */
  pValueHolm?: number;
}

/**
 * Holm-Bonferroni step-down adjustment: returns adjusted p-values in the input order, each
 * monotone and capped at 1 (V5).
 */
export function holmAdjust(pValues: readonly number[]): number[] {
  const m = pValues.length;
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(m);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * p));
    adjusted[i] = round4(running);
  });
  return adjusted;
}

export function comparePairedOutcomesMcNemar(
  baseline: readonly ScoredCaseOutcome[],
  arm: readonly ScoredCaseOutcome[],
): PairedMcNemarResult {
  const baseById = new Map(baseline.map((o) => [o.caseId, o]));
  let b = 0;
  let c = 0;
  for (const item of arm) {
    const base = baseById.get(item.caseId);
    if (!base) continue;
    const truth = item.label === 'bug_introducing';
    const baseOk = base.predictedPositive === truth;
    const armOk = item.predictedPositive === truth;
    if (baseOk && !armOk) b += 1;
    else if (!baseOk && armOk) c += 1;
  }
  return {
    bBaselineOnlyCorrect: b,
    cArmOnlyCorrect: c,
    pValue: exactMcNemarPValue(b, c),
  };
}

/**
 * Computes step-function Average Precision (PR-AUC) across scored cases.
 * Ties in score are grouped conservatively so ordering cannot inflate precision.
 */
export function computeAveragePrecision(outcomes: readonly ScoredCaseOutcome[]): number {
  const totalPos = outcomes.filter((o) => o.label === 'bug_introducing').length;
  if (totalPos === 0) return 0;

  // Sort score desc; within equal scores place negatives first (conservative tie handling).
  const sorted = [...outcomes].sort(
    (a, b) =>
      b.topScore - a.topScore ||
      Number(a.label === 'bug_introducing') - Number(b.label === 'bug_introducing') ||
      a.caseId.localeCompare(b.caseId),
  );

  let tp = 0;
  let precisionSum = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i]!.label === 'bug_introducing') {
      tp += 1;
      precisionSum += tp / (i + 1);
    }
  }
  return round4(precisionSum / totalPos);
}

export function computeBrierScore(outcomes: readonly ScoredCaseOutcome[]): number {
  if (outcomes.length === 0) return 0;
  let sum = 0;
  for (const o of outcomes) {
    const y = o.label === 'bug_introducing' ? 1 : 0;
    const diff = clamp01(o.topScore) - y;
    sum += diff * diff;
  }
  return round4(sum / outcomes.length);
}

/**
 * Computes equal-width Expected Calibration Error (ECE) over `numBins` bins in [0, 1].
 */
export function computeExpectedCalibrationError(
  outcomes: readonly ScoredCaseOutcome[],
  numBins = 10,
): number {
  if (outcomes.length === 0 || numBins <= 0) return 0;
  const bins = Array.from({ length: numBins }, () => ({ count: 0, sumScore: 0, sumPos: 0 }));
  for (const o of outcomes) {
    const p = clamp01(o.topScore);
    const idx = Math.min(numBins - 1, Math.floor(p * numBins));
    const bin = bins[idx]!;
    bin.count += 1;
    bin.sumScore += p;
    bin.sumPos += o.label === 'bug_introducing' ? 1 : 0;
  }

  let ece = 0;
  for (const bin of bins) {
    if (bin.count === 0) continue;
    const avgConf = bin.sumScore / bin.count;
    const avgAcc = bin.sumPos / bin.count;
    ece += (bin.count / outcomes.length) * Math.abs(avgAcc - avgConf);
  }
  return round4(ece);
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return sortedAsc[idx]!;
}

export function computeCoreClassificationMetrics(
  outcomes: readonly ScoredCaseOutcome[],
): CoreClassificationMetrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  for (const o of outcomes) {
    const isPos = o.label === 'bug_introducing';
    if (isPos && o.predictedPositive) tp += 1;
    else if (isPos && !o.predictedPositive) fn += 1;
    else if (!isPos && o.predictedPositive) fp += 1;
    else tn += 1;
  }

  const positives = tp + fn;
  const negatives = tn + fp;
  const precision = wilsonInterval(tp, tp + fp);
  const recall = wilsonInterval(tp, positives);
  const falsePositiveRate = wilsonInterval(fp, negatives);
  const specificity = negatives > 0 ? round4(tn / negatives) : 0;
  const f1 =
    precision.estimate + recall.estimate > 0
      ? round4((2 * precision.estimate * recall.estimate) / (precision.estimate + recall.estimate))
      : 0;

  return {
    totalCases: outcomes.length,
    positives,
    negatives,
    confusion: { tp, fp, tn, fn },
    precision,
    recall,
    falsePositiveRate,
    specificity,
    f1,
    prAuc: computeAveragePrecision(outcomes),
    brierScore: computeBrierScore(outcomes),
    ece: computeExpectedCalibrationError(outcomes),
  };
}

export function evaluateArmOutcomes(
  outcomes: readonly ScoredCaseOutcome[],
  price?: ModelPricePerMillion,
): ArmEvaluationMetrics {
  const core = computeCoreClassificationMetrics(outcomes);
  const funnel = {
    generated: 0,
    repairedOnBase: 0,
    verifiedWeakCatches: 0,
    survivedRubFake: 0,
    assessed: 0,
    surfaced: 0,
  };
  let totalInput = 0;
  let totalOutput = 0;

  const byMethodMap = new Map<ConstructionMethod, ScoredCaseOutcome[]>();
  const byRepoMap = new Map<string, ScoredCaseOutcome[]>();
  const bySplitMap = new Map<BenchmarkSplit, ScoredCaseOutcome[]>();

  for (const o of outcomes) {
    funnel.generated += o.funnel.generated;
    funnel.repairedOnBase += o.funnel.repairedOnBase;
    funnel.verifiedWeakCatches += o.funnel.verifiedWeakCatches;
    funnel.survivedRubFake += o.funnel.survivedRubFake;
    funnel.assessed += o.funnel.assessed;
    funnel.surfaced += o.funnel.surfaced;
    totalInput += o.inputTokens;
    totalOutput += o.outputTokens;

    const mList = byMethodMap.get(o.constructionMethod) ?? [];
    mList.push(o);
    byMethodMap.set(o.constructionMethod, mList);

    const rList = byRepoMap.get(o.repoId) ?? [];
    rList.push(o);
    byRepoMap.set(o.repoId, rList);

    const sList = bySplitMap.get(o.split) ?? [];
    sList.push(o);
    bySplitMap.set(o.split, sList);
  }

  const durations = outcomes.map((o) => o.durationMs).sort((a, b) => a - b);
  const n = outcomes.length;

  const byMethod: Partial<Record<ConstructionMethod, CoreClassificationMetrics>> = {};
  for (const [m, list] of byMethodMap.entries()) {
    byMethod[m] = computeCoreClassificationMetrics(list);
  }

  const byRepo: Record<string, CoreClassificationMetrics> = {};
  for (const [r, list] of [...byRepoMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byRepo[r] = computeCoreClassificationMetrics(list);
  }

  const bySplit: Partial<Record<BenchmarkSplit, CoreClassificationMetrics>> = {};
  for (const [s, list] of bySplitMap.entries()) {
    bySplit[s] = computeCoreClassificationMetrics(list);
  }

  const estimatedCostUsd = price
    ? round4(
        (totalInput / 1_000_000) * price.inputUsd + (totalOutput / 1_000_000) * price.outputUsd,
      )
    : undefined;

  return {
    ...core,
    funnel,
    latency: {
      medianMs: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
    },
    tokens: {
      attributedCases: outcomes.filter((o) => o.tokensAttributed === true).length,
      totalInput,
      totalOutput,
      meanInputPerCase: n > 0 ? Math.round(totalInput / n) : 0,
      meanOutputPerCase: n > 0 ? Math.round(totalOutput / n) : 0,
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    },
    byMethod,
    byRepo,
    bySplit,
  };
}
