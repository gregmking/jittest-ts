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
  const rubFakeWeight = clamp01(config.rubFakeWeight ?? 0.25);
  const disagreementPenalty = clamp01(config.disagreementPenalty ?? 0.15);
  const disagreementThreshold = clamp01(config.disagreementThreshold ?? 0.4);
  const thresholds: Thresholds = {
    surface: clamp01(config.surfaceThreshold ?? 0.7),
    borderline: clamp01(config.borderlineThreshold ?? 0.45),
  };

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
  const thresholds: Thresholds = {
    surface: clamp01(config.surfaceThreshold ?? 0.7),
    borderline: clamp01(config.borderlineThreshold ?? 0.45),
  };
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
}

function dedupKeyForCatch(item: CandidatePipelineItem): string {
  const primaryFile = item.rubFake.metrics.matchedChangedFiles[0] ?? 'unknown-file';
  const primarySymbol =
    item.candidate.targetSymbol ??
    item.rubFake.metrics.targetedChangedSymbols[0] ??
    'unknown-symbol';
  const headOutcome = item.receipt.headRuns[0]?.outcome ?? 'NONE';
  return `${primaryFile}::${primarySymbol}::${headOutcome}`;
}

/**
 * Assesses all verified candidates (judge calls bounded by `llmConcurrency`), ranks
 * deterministically, deduplicates per `(primaryFile, targetSymbol, headOutcome)`, and enforces
 * `maxSurfacedPerPr` (ADR-007).
 */
export async function assessAndRankCandidates(
  input: AssessAndRankInput,
): Promise<AssessAndRankResult> {
  const maxSurfaced = Math.max(0, input.config?.maxSurfacedPerPr ?? 3);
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

  // Deterministic ranking: finalScore desc -> rubFakePriorScore desc -> candidateId asc
  results.sort(
    (a, b) =>
      b.assessment.finalScore - a.assessment.finalScore ||
      b.assessment.rubFakePriorScore - a.assessment.rubFakePriorScore ||
      a.assessment.candidateId.localeCompare(b.assessment.candidateId),
  );

  const surfacedCatches: CandidateAssessment[] = [];
  const seenKeys = new Set<string>();
  for (const entry of results) {
    if (surfacedCatches.length >= maxSurfaced) break;
    if (entry.assessment.decision !== 'SURFACE_CATCH') continue;
    const key = dedupKeyForCatch(entry.item);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    surfacedCatches.push(entry.assessment);
  }

  return {
    assessments: results.map((r) => r.assessment),
    surfacedCatches,
    usage: sumUsage(results.map((r) => r.usage)),
  };
}
