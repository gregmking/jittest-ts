import {
  CandidateAssessmentSchema,
  LIMITS,
  SCHEMA_VERSION,
  ZERO_USAGE,
  addUsage,
  clamp01,
  createLimiter,
  round4,
  sumUsage,
  throwIfAborted,
  truncate,
  type AssessorDecision,
  type CandidateAssessment,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type EnsembleStatus,
  type GeneratedCandidate,
  type JudgeLabel,
  type JudgeVote,
  type Limiter,
  type LlmClient,
  type LlmTokenUsage,
  type RubFakeVerdict,
} from '@jittest-ts/core';
import { buildAssessorPrompt, parseJudgeVoteResponse } from './prompt.js';

/** Default output-token budget for a judge call (adapters clamp to model ceilings). */
export const DEFAULT_JUDGE_MAX_TOKENS = 6_000;
/** Default number of concurrent judge LLM calls across all candidates. */
export const DEFAULT_LLM_CONCURRENCY = 4;

export interface JudgeSpec {
  judgeId: string;
  client: LlmClient;
  model?: string;
  temperature?: number;
  timeoutMs?: number;
  maxOutputTokens?: number;
}

export interface AssessorConfig {
  /** Weight α given to RubFake priorScore in unified ranking (default 0.25). Set 0 to ablate RubFake. */
  rubFakeWeight?: number;
  /** Penalty β applied to inter-judge spread above disagreementThreshold (default 0.15). */
  disagreementPenalty?: number;
  /** Spread threshold above which disagreement penalty activates (default 0.40). */
  disagreementThreshold?: number;
  /** Final score threshold for SURFACE_CATCH (default 0.70). */
  surfaceThreshold?: number;
  /** Final score threshold for BORDERLINE_REVIEW (default 0.45). */
  borderlineThreshold?: number;
  /** Max surfaced catches per PR (default 3). */
  maxSurfacedPerPr?: number;
  /** Max retries when a judge returns malformed JSON (default 1). */
  maxParseRetries?: number;
  /** Max concurrent judge calls across all candidates (default 4). */
  llmConcurrency?: number;
  /**
   * When every configured judge fails (outage, bad credentials), RubFake's prior alone may not
   * surface a catch unless this is true (default false; capped at BORDERLINE_REVIEW). The explicit
   * zero-judge ablation (`judges: []`) always ranks on the prior.
   */
  allowRubFakeOnlySurfacing?: boolean;
  /**
   * Benchmark-only capture flag (ADR-010): when true, RubFake KILL candidates still output
   * `decision: 'SUPPRESS'` and `finalScore: 0` in the primary report while also recording
   * judge votes so offline `without RubFake` ablations have zero selection bias.
   */
  assessKilledCandidatesForAblation?: boolean;
}

export interface AssessCandidateInput {
  candidate: GeneratedCandidate;
  receipt: CandidateVerificationReceipt;
  rubFake: RubFakeVerdict;
  diffContext: DiffContextBundle;
  judges: readonly JudgeSpec[];
  config?: AssessorConfig;
  /** Shared limiter for judge calls (created from `config.llmConcurrency` when omitted). */
  limiter?: Limiter;
  signal?: AbortSignal;
}

export interface AssessCandidateResult {
  assessment: CandidateAssessment;
  usage: LlmTokenUsage;
  /** Usage attributed per judge (for per-role telemetry and offline arm costing). */
  usageByJudge: Record<string, LlmTokenUsage>;
}

/**
 * Precision-first conservative tie-breaking priority:
 * INTENTIONAL_CHANGE > BRITTLE_OR_FAKE_TEST > UNCERTAIN > TRUE_REGRESSION.
 */
const LABEL_TIE_PRIORITY: Record<JudgeLabel, number> = {
  INTENTIONAL_CHANGE: 0,
  BRITTLE_OR_FAKE_TEST: 1,
  UNCERTAIN: 2,
  TRUE_REGRESSION: 3,
};

export function computeConservativeMajorityLabel(votes: readonly JudgeVote[]): JudgeLabel {
  if (votes.length === 0) return 'UNCERTAIN';
  const counts = new Map<JudgeLabel, number>();
  for (const v of votes) counts.set(v.label, (counts.get(v.label) ?? 0) + 1);
  const ranked = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || LABEL_TIE_PRIORITY[a[0]] - LABEL_TIE_PRIORITY[b[0]],
  );
  return ranked[0]![0];
}

interface Thresholds {
  surface: number;
  borderline: number;
}

export const DEFAULT_RUBFAKE_WEIGHT = 0.25;
export const DEFAULT_DISAGREEMENT_PENALTY = 0.15;
export const DEFAULT_DISAGREEMENT_THRESHOLD = 0.4;
export const DEFAULT_SURFACE_THRESHOLD = 0.7;
export const DEFAULT_BORDERLINE_THRESHOLD = 0.45;
export const DEFAULT_MAX_SURFACED_PER_PR = 3;

/** Effective, clamped fusion parameters (one resolution shared online and offline, D21). */
export interface FusionConfig {
  rubFakeWeight: number;
  disagreementPenalty: number;
  disagreementThreshold: number;
  thresholds: Readonly<Thresholds>;
}

export function resolveFusionConfig(config: AssessorConfig = {}): FusionConfig {
  return {
    rubFakeWeight: clamp01(config.rubFakeWeight ?? DEFAULT_RUBFAKE_WEIGHT),
    disagreementPenalty: clamp01(config.disagreementPenalty ?? DEFAULT_DISAGREEMENT_PENALTY),
    disagreementThreshold: clamp01(config.disagreementThreshold ?? DEFAULT_DISAGREEMENT_THRESHOLD),
    thresholds: Object.freeze({
      surface: clamp01(config.surfaceThreshold ?? DEFAULT_SURFACE_THRESHOLD),
      borderline: clamp01(config.borderlineThreshold ?? DEFAULT_BORDERLINE_THRESHOLD),
    }),
  };
}

function decideFromScore(
  finalScore: number,
  thresholds: Thresholds,
  surfaceAllowed: boolean,
): AssessorDecision {
  if (finalScore >= thresholds.surface && surfaceAllowed) return 'SURFACE_CATCH';
  if (finalScore >= thresholds.borderline) return 'BORDERLINE_REVIEW';
  return 'SUPPRESS';
}

const RETRY_SUFFIX =
  '\n\nIMPORTANT: Your previous response was not valid JSON matching the required schema. Respond with STRICT JSON ONLY.';

async function runSingleJudge(
  judge: JudgeSpec,
  systemPrompt: string,
  userPrompt: string,
  maxParseRetries: number,
  limiter: Limiter,
  signal: AbortSignal | undefined,
): Promise<{ vote: JudgeVote; usage: LlmTokenUsage }> {
  const model = judge.model ?? judge.client.defaultModel;
  let usage: LlmTokenUsage = { ...ZERO_USAGE };
  let totalLatency = 0;
  let lastError = 'Judge returned malformed JSON.';

  for (let attempt = 0; attempt <= maxParseRetries; attempt++) {
    const start = Date.now();
    try {
      const res = await limiter(() =>
        judge.client.complete({
          model,
          systemPrompt,
          userPrompt: attempt === 0 ? userPrompt : `${userPrompt}${RETRY_SUFFIX}`,
          temperature: judge.temperature ?? 0.0,
          maxTokens: judge.maxOutputTokens ?? DEFAULT_JUDGE_MAX_TOKENS,
          jsonMode: true,
          ...(judge.timeoutMs !== undefined ? { timeoutMs: judge.timeoutMs } : {}),
          ...(signal !== undefined ? { signal } : {}),
        }),
      );
      totalLatency += Math.max(0, res.latencyMs || Date.now() - start);
      usage = addUsage(usage, res.usage);

      const parsed = parseJudgeVoteResponse(res.content);
      if (parsed) {
        return {
          vote: {
            judgeId: judge.judgeId,
            provider: res.provider,
            model: res.model,
            ...parsed,
            parseStatus: 'OK',
            latencyMs: totalLatency,
          },
          usage,
        };
      }
      lastError = `Malformed JSON response from judge ${judge.judgeId}.`;
    } catch (err) {
      throwIfAborted(signal);
      totalLatency += Math.max(0, Date.now() - start);
      lastError = err instanceof Error ? err.message : String(err);
      break;
    }
  }

  return {
    vote: {
      judgeId: judge.judgeId,
      provider: judge.client.provider,
      model,
      label: 'UNCERTAIN',
      regressionProbability: 0.5,
      severity: 'LOW',
      rationale: truncate(`Fallback uncertain vote: ${lastError}`, LIMITS.judgeRationale),
      citedRubFakeRules: [],
      parseStatus: 'FALLBACK_UNCERTAIN',
      latencyMs: totalLatency,
    },
    usage,
  };
}

export interface FusedVoteOutcome {
  meanJudgeProbability: number;
  voteSpread: number;
  majorityLabel: JudgeLabel;
  finalScore: number;
  decision: AssessorDecision;
}

/**
 * Pure fusion formula shared by online assessment and Phase 4 offline ablation/calibration
 * (ADR-007, ADR-010). Caller passes only `parseStatus === 'OK'` votes (non-empty).
 */
export function fuseJudgeVotes(
  okVotes: readonly JudgeVote[],
  rubFakePriorScore: number,
  config: AssessorConfig = {},
): FusedVoteOutcome {
  const { rubFakeWeight, disagreementPenalty, disagreementThreshold, thresholds } =
    resolveFusionConfig(config);

  const probs = okVotes.map((v) => v.regressionProbability);
  const meanJudgeProbability = round4(probs.reduce((a, b) => a + b, 0) / probs.length);
  const voteSpread = round4(Math.max(...probs) - Math.min(...probs));
  const majorityLabel = computeConservativeMajorityLabel(okVotes);
  const penalty = disagreementPenalty * Math.max(0, voteSpread - disagreementThreshold);
  const finalScore = clamp01(
    round4(
      (1 - rubFakeWeight) * meanJudgeProbability + rubFakeWeight * rubFakePriorScore - penalty,
    ),
  );
  const decision = decideFromScore(finalScore, thresholds, majorityLabel === 'TRUE_REGRESSION');
  return { meanJudgeProbability, voteSpread, majorityLabel, finalScore, decision };
}

/**
 * Runs the multi-model judge ensemble on a single candidate and fuses it with RubFake's
 * deterministic prior (ADR-007).
 */
export async function assessCandidate(input: AssessCandidateInput): Promise<AssessCandidateResult> {
  const { candidate, receipt, rubFake, diffContext, judges } = input;
  const config = input.config ?? {};
  const { thresholds } = resolveFusionConfig(config);
  const maxParseRetries = Math.max(0, config.maxParseRetries ?? 1);
  const limiter = input.limiter ?? createLimiter(config.llmConcurrency ?? DEFAULT_LLM_CONCURRENCY);
  const now = new Date().toISOString();

  const build = (
    fields: Pick<
      CandidateAssessment,
      'decision' | 'finalScore' | 'voteSpread' | 'majorityLabel' | 'ensembleStatus' | 'votes'
    > &
      Partial<Pick<CandidateAssessment, 'meanJudgeProbability'>>,
    usage: LlmTokenUsage,
    usageByJudge: Record<string, LlmTokenUsage> = {},
  ): AssessCandidateResult => ({
    assessment: CandidateAssessmentSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      candidateId: candidate.candidateId,
      rubFakeAction: rubFake.action,
      rubFakePriorScore: rubFake.priorScore,
      assessedAt: now,
      ...fields,
    }),
    usage,
    usageByJudge,
  });

  const isKilled = rubFake.action === 'KILL';
  const assessKilled =
    isKilled &&
    receipt.verdict === 'VERIFIED_WEAK_CATCH' &&
    config.assessKilledCandidatesForAblation === true &&
    judges.length > 0;

  // 1. Pipeline gate: non-weak-catch receipts (and RubFake KILL unless ablation capture is enabled)
  //    are suppressed immediately without LLM calls.
  if (receipt.verdict !== 'VERIFIED_WEAK_CATCH' || (isKilled && !assessKilled)) {
    return build(
      {
        decision: 'SUPPRESS',
        finalScore: 0,
        voteSpread: 0,
        majorityLabel: 'BRITTLE_OR_FAKE_TEST',
        ensembleStatus: 'GATED',
        votes: [],
      },
      { ...ZERO_USAGE },
    );
  }

  // 2. Explicit zero-judge ablation: rank on the RubFake prior alone.
  if (judges.length === 0) {
    const finalScore = round4(rubFake.priorScore);
    return build(
      {
        decision: decideFromScore(finalScore, thresholds, true),
        finalScore,
        voteSpread: 0,
        majorityLabel: 'UNCERTAIN',
        ensembleStatus: 'SKIPPED_RUBFAKE_ONLY',
        votes: [],
      },
      { ...ZERO_USAGE },
    );
  }

  // 3. Parallel multi-judge evaluation (bounded by the shared limiter)
  const { systemPrompt, userPrompt } = buildAssessorPrompt({
    candidate,
    receipt,
    rubFake,
    diffContext,
  });
  const settled = await Promise.all(
    judges.map((j) =>
      runSingleJudge(j, systemPrompt, userPrompt, maxParseRetries, limiter, input.signal),
    ),
  );
  const votes = settled.map((s) => s.vote);
  const usage = sumUsage(settled.map((s) => s.usage));
  const usageByJudge: Record<string, LlmTokenUsage> = {};
  judges.forEach((j, i) => {
    usageByJudge[j.judgeId] = addUsage(usageByJudge[j.judgeId] ?? ZERO_USAGE, settled[i]!.usage);
  });
  const okVotes = votes.filter((v) => v.parseStatus === 'OK');

  // 4. All judges failed -> degrade to RubFake prior, but never surface on the prior alone
  //    unless explicitly allowed (precision-first: an outage must not change what is surfaced).
  if (okVotes.length === 0) {
    const finalScore = isKilled ? 0 : round4(rubFake.priorScore);
    return build(
      {
        decision: isKilled
          ? 'SUPPRESS'
          : decideFromScore(finalScore, thresholds, config.allowRubFakeOnlySurfacing ?? false),
        finalScore,
        voteSpread: 0,
        majorityLabel: isKilled ? 'BRITTLE_OR_FAKE_TEST' : 'UNCERTAIN',
        ensembleStatus: 'DEGRADED_RUBFAKE_ONLY',
        votes,
      },
      usage,
      usageByJudge,
    );
  }

  const fused = fuseJudgeVotes(okVotes, rubFake.priorScore, config);
  const ensembleStatus: EnsembleStatus =
    okVotes.length === judges.length ? 'OK' : 'PARTIAL_DEGRADED';

  return build(
    {
      decision: isKilled ? 'SUPPRESS' : fused.decision,
      finalScore: isKilled ? 0 : fused.finalScore,
      meanJudgeProbability: fused.meanJudgeProbability,
      voteSpread: fused.voteSpread,
      majorityLabel: fused.majorityLabel,
      ensembleStatus,
      votes,
    },
    usage,
    usageByJudge,
  );
}

export interface CandidatePipelineItem {
  candidate: GeneratedCandidate;
  receipt: CandidateVerificationReceipt;
  rubFake: RubFakeVerdict;
}

export interface AssessAndRankInput {
  items: readonly CandidatePipelineItem[];
  diffContext: DiffContextBundle;
  judges: readonly JudgeSpec[];
  config?: AssessorConfig;
  signal?: AbortSignal;
}

export interface AssessAndRankResult {
  assessments: CandidateAssessment[];
  surfacedCatches: CandidateAssessment[];
  usage: LlmTokenUsage;
  usageByJudge: Record<string, LlmTokenUsage>;
}

/**
 * Surfacing dedup key `(primaryFile, targetSymbol, headOutcome)`: at most one catch per changed
 * file/symbol/failure mode is surfaced. Shared by the pipeline and offline ablations (D20).
 */
export function catchDedupKey(item: CandidatePipelineItem): string {
  const primaryFile = item.rubFake.metrics.matchedChangedFiles[0] ?? 'unknown-file';
  const primarySymbol =
    item.candidate.targetSymbol ??
    item.rubFake.metrics.targetedChangedSymbols[0] ??
    'unknown-symbol';
  const headOutcome = item.receipt.headRuns[0]?.outcome ?? 'NONE';
  return `${primaryFile}::${primarySymbol}::${headOutcome}`;
}

export interface RankableCatch {
  candidateId: string;
  finalScore: number;
  rubFakePriorScore: number;
  /** Whether this candidate's own decision is SURFACE_CATCH. */
  surfaceable: boolean;
  dedupKey: string;
}

/**
 * Deterministic ranking (finalScore desc, rubFakePriorScore desc, candidateId asc) followed by
 * per-key dedup and the `maxSurfaced` cap. Returns the input sorted plus the surfaced subset.
 */
export function selectSurfacedCatches<T extends RankableCatch>(
  entries: readonly T[],
  maxSurfaced: number,
): { ranked: T[]; surfaced: T[] } {
  const ranked = [...entries].sort(
    (a, b) =>
      b.finalScore - a.finalScore ||
      b.rubFakePriorScore - a.rubFakePriorScore ||
      a.candidateId.localeCompare(b.candidateId),
  );
  const surfaced: T[] = [];
  const seenKeys = new Set<string>();
  for (const entry of ranked) {
    if (surfaced.length >= Math.max(0, maxSurfaced)) break;
    if (!entry.surfaceable || seenKeys.has(entry.dedupKey)) continue;
    seenKeys.add(entry.dedupKey);
    surfaced.push(entry);
  }
  return { ranked, surfaced };
}

/**
 * Assesses all verified candidates (judge calls bounded by `llmConcurrency`), ranks
 * deterministically, deduplicates per `(primaryFile, targetSymbol, headOutcome)`, and enforces
 * `maxSurfacedPerPr` (ADR-007).
 */
export async function assessAndRankCandidates(
  input: AssessAndRankInput,
): Promise<AssessAndRankResult> {
  const maxSurfaced = Math.max(0, input.config?.maxSurfacedPerPr ?? DEFAULT_MAX_SURFACED_PER_PR);
  const limiter = createLimiter(input.config?.llmConcurrency ?? DEFAULT_LLM_CONCURRENCY);

  const results = await Promise.all(
    input.items.map(async (item) => {
      const res = await assessCandidate({
        ...item,
        diffContext: input.diffContext,
        judges: input.judges,
        limiter,
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      return { item, ...res };
    }),
  );

  const { ranked, surfaced } = selectSurfacedCatches(
    results.map((r) => ({
      candidateId: r.assessment.candidateId,
      finalScore: r.assessment.finalScore,
      rubFakePriorScore: r.assessment.rubFakePriorScore,
      surfaceable: r.assessment.decision === 'SURFACE_CATCH',
      dedupKey: catchDedupKey(r.item),
      result: r,
    })),
    maxSurfaced,
  );
  const usageByJudge: Record<string, LlmTokenUsage> = {};
  for (const r of results) {
    for (const [judgeId, u] of Object.entries(r.usageByJudge)) {
      usageByJudge[judgeId] = addUsage(usageByJudge[judgeId] ?? ZERO_USAGE, u);
    }
  }

  return {
    assessments: ranked.map((r) => r.result.assessment),
    surfacedCatches: surfaced.map((r) => r.result.assessment),
    usage: sumUsage(results.map((r) => r.usage)),
    usageByJudge,
  };
}
