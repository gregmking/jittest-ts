import {
  CandidateAssessmentSchema,
  type AssessorDecision,
  type CandidateAssessment,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type EnsembleStatus,
  type GeneratedCandidate,
  type JudgeLabel,
  type JudgeVote,
  type LlmClient,
  type LlmTokenUsage,
  type RubFakeVerdict,
} from '@jittest-ts/core';
import { buildAssessorPrompt, parseJudgeVoteResponse } from './prompt.js';

export interface JudgeSpec {
  judgeId: string;
  client: LlmClient;
  model?: string;
  temperature?: number;
  timeoutMs?: number;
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
}

export interface AssessCandidateInput {
  candidate: GeneratedCandidate;
  receipt: CandidateVerificationReceipt;
  rubFake: RubFakeVerdict;
  diffContext: DiffContextBundle;
  judges: readonly JudgeSpec[];
  config?: AssessorConfig;
}

export interface AssessCandidateResult {
  assessment: CandidateAssessment;
  usage: LlmTokenUsage;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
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
  for (const v of votes) {
    counts.set(v.label, (counts.get(v.label) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || LABEL_TIE_PRIORITY[a[0]] - LABEL_TIE_PRIORITY[b[0]],
  );
  return ranked[0]![0];
}

function decideFromScore(
  finalScore: number,
  majorityLabel: JudgeLabel,
  judgesRan: boolean,
  surfaceThreshold: number,
  borderlineThreshold: number,
): AssessorDecision {
  if (finalScore >= surfaceThreshold && (!judgesRan || majorityLabel === 'TRUE_REGRESSION')) {
    return 'SURFACE_CATCH';
  }
  if (finalScore >= borderlineThreshold) {
    return 'BORDERLINE_REVIEW';
  }
  return 'SUPPRESS';
}

async function runSingleJudge(
  judge: JudgeSpec,
  systemPrompt: string,
  userPrompt: string,
  maxParseRetries: number,
): Promise<{ vote: JudgeVote; usage: LlmTokenUsage }> {
  const model = judge.model ?? judge.client.defaultModel;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalLatency = 0;
  let lastError = 'Judge returned malformed JSON.';

  for (let attempt = 0; attempt <= maxParseRetries; attempt++) {
    const start = Date.now();
    try {
      const res = await judge.client.complete({
        model,
        systemPrompt,
        userPrompt:
          attempt === 0
            ? userPrompt
            : `${userPrompt}\n\nIMPORTANT: Your previous response was not valid JSON matching the required schema. Respond with STRICT JSON ONLY.`,
        temperature: judge.temperature ?? 0.0,
        maxTokens: 6_000,
        jsonMode: true,
        ...(judge.timeoutMs !== undefined ? { timeoutMs: judge.timeoutMs } : {}),
      });
      totalLatency += Math.max(0, res.latencyMs || Date.now() - start);
      if (res.usage) {
        inputTokens += res.usage.inputTokens;
        outputTokens += res.usage.outputTokens;
      }

      const parsed = parseJudgeVoteResponse(res.content);
      if (parsed) {
        return {
          vote: {
            judgeId: judge.judgeId,
            provider: res.provider,
            model: res.model,
            label: parsed.label,
            regressionProbability: parsed.regressionProbability,
            severity: parsed.severity,
            rationale: parsed.rationale,
            citedRubFakeRules: parsed.citedRubFakeRules,
            parseStatus: 'OK',
            latencyMs: totalLatency,
          },
          usage: { inputTokens, outputTokens },
        };
      }
      lastError = `Malformed JSON response from judge ${judge.judgeId}.`;
    } catch (err) {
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
      rationale: `Fallback uncertain vote: ${lastError}`.slice(0, 1200),
      citedRubFakeRules: [],
      parseStatus: 'FALLBACK_UNCERTAIN',
      latencyMs: totalLatency,
    },
    usage: { inputTokens, outputTokens },
  };
}

/**
 * Runs the calibrated multi-model judge ensemble on a single candidate (ADR-007).
 */
export async function assessCandidate(input: AssessCandidateInput): Promise<AssessCandidateResult> {
  const { candidate, receipt, rubFake, diffContext, judges } = input;
  const rubFakeWeight = clamp01(input.config?.rubFakeWeight ?? 0.25);
  const disagreementPenalty = clamp01(input.config?.disagreementPenalty ?? 0.15);
  const disagreementThreshold = clamp01(input.config?.disagreementThreshold ?? 0.4);
  const surfaceThreshold = clamp01(input.config?.surfaceThreshold ?? 0.7);
  const borderlineThreshold = clamp01(input.config?.borderlineThreshold ?? 0.45);
  const maxParseRetries = Math.max(0, input.config?.maxParseRetries ?? 1);
  const now = new Date().toISOString();

  // 1. Pipeline gate: RubFake KILL or non-weak-catch receipts are suppressed immediately without LLM calls.
  if (rubFake.action === 'KILL' || receipt.verdict !== 'VERIFIED_WEAK_CATCH') {
    return {
      assessment: CandidateAssessmentSchema.parse({
        schemaVersion: '1.0',
        candidateId: candidate.candidateId,
        decision: 'SUPPRESS',
        finalScore: 0,
        voteSpread: 0,
        majorityLabel: 'BRITTLE_OR_FAKE_TEST',
        ensembleStatus: 'SKIPPED_RUBFAKE_ONLY',
        rubFakeAction: rubFake.action,
        rubFakePriorScore: rubFake.priorScore,
        votes: [],
        assessedAt: now,
      }),
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  // 2. Zero-judge ablation / RubFake-only mode
  if (judges.length === 0) {
    const finalScore = round4(rubFake.priorScore);
    return {
      assessment: CandidateAssessmentSchema.parse({
        schemaVersion: '1.0',
        candidateId: candidate.candidateId,
        decision: decideFromScore(
          finalScore,
          'UNCERTAIN',
          false,
          surfaceThreshold,
          borderlineThreshold,
        ),
        finalScore,
        voteSpread: 0,
        majorityLabel: 'UNCERTAIN',
        ensembleStatus: 'SKIPPED_RUBFAKE_ONLY',
        rubFakeAction: rubFake.action,
        rubFakePriorScore: rubFake.priorScore,
        votes: [],
        assessedAt: now,
      }),
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  // 3. Parallel multi-judge evaluation
  const { systemPrompt, userPrompt } = buildAssessorPrompt({
    candidate,
    receipt,
    rubFake,
    diffContext,
  });

  const settled = await Promise.all(
    judges.map((j) => runSingleJudge(j, systemPrompt, userPrompt, maxParseRetries)),
  );

  const votes = settled.map((s) => s.vote);
  const usage: LlmTokenUsage = settled.reduce(
    (acc, s) => ({
      inputTokens: acc.inputTokens + s.usage.inputTokens,
      outputTokens: acc.outputTokens + s.usage.outputTokens,
    }),
    { inputTokens: 0, outputTokens: 0 },
  );

  const okVotes = votes.filter((v) => v.parseStatus === 'OK');

  // 4. All judges failed -> degrade cleanly to RubFake priorScore
  if (okVotes.length === 0) {
    const finalScore = round4(rubFake.priorScore);
    return {
      assessment: CandidateAssessmentSchema.parse({
        schemaVersion: '1.0',
        candidateId: candidate.candidateId,
        decision: decideFromScore(
          finalScore,
          'UNCERTAIN',
          false,
          surfaceThreshold,
          borderlineThreshold,
        ),
        finalScore,
        voteSpread: 0,
        majorityLabel: 'UNCERTAIN',
        ensembleStatus: 'DEGRADED_RUBFAKE_ONLY',
        rubFakeAction: rubFake.action,
        rubFakePriorScore: rubFake.priorScore,
        votes,
        assessedAt: now,
      }),
      usage,
    };
  }

  const probs = okVotes.map((v) => v.regressionProbability);
  const meanJudgeProbability = round4(probs.reduce((a, b) => a + b, 0) / probs.length);
  const voteSpread = round4(Math.max(...probs) - Math.min(...probs));
  const majorityLabel = computeConservativeMajorityLabel(okVotes);
  const ensembleStatus: EnsembleStatus =
    okVotes.length === judges.length ? 'OK' : 'PARTIAL_DEGRADED';

  const penalty = disagreementPenalty * Math.max(0, voteSpread - disagreementThreshold);
  const finalScore = clamp01(
    round4(
      (1 - rubFakeWeight) * meanJudgeProbability + rubFakeWeight * rubFake.priorScore - penalty,
    ),
  );

  const decision = decideFromScore(
    finalScore,
    majorityLabel,
    true,
    surfaceThreshold,
    borderlineThreshold,
  );

  return {
    assessment: CandidateAssessmentSchema.parse({
      schemaVersion: '1.0',
      candidateId: candidate.candidateId,
      decision,
      finalScore,
      meanJudgeProbability,
      voteSpread,
      majorityLabel,
      ensembleStatus,
      rubFakeAction: rubFake.action,
      rubFakePriorScore: rubFake.priorScore,
      votes,
      assessedAt: now,
    }),
    usage,
  };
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
 * Assesses all verified candidates, ranks deterministically, deduplicates per
 * `(primaryFile, targetSymbol, headOutcome)`, and enforces `maxSurfacedPerPr` (ADR-007).
 */
export async function assessAndRankCandidates(
  input: AssessAndRankInput,
): Promise<AssessAndRankResult> {
  const maxSurfaced = Math.max(0, input.config?.maxSurfacedPerPr ?? 3);

  const results = await Promise.all(
    input.items.map(async (item) => {
      const res = await assessCandidate({
        candidate: item.candidate,
        receipt: item.receipt,
        rubFake: item.rubFake,
        diffContext: input.diffContext,
        judges: input.judges,
        ...(input.config !== undefined ? { config: input.config } : {}),
      });
      return { item, ...res };
    }),
  );

  const usage: LlmTokenUsage = results.reduce(
    (acc, r) => ({
      inputTokens: acc.inputTokens + r.usage.inputTokens,
      outputTokens: acc.outputTokens + r.usage.outputTokens,
    }),
    { inputTokens: 0, outputTokens: 0 },
  );

  // Deterministic ranking: finalScore desc -> rubFakePriorScore desc -> candidateId asc
  results.sort(
    (a, b) =>
      b.assessment.finalScore - a.assessment.finalScore ||
      b.assessment.rubFakePriorScore - a.assessment.rubFakePriorScore ||
      a.assessment.candidateId.localeCompare(b.assessment.candidateId),
  );

  const assessments = results.map((r) => r.assessment);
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
    assessments,
    surfacedCatches,
    usage,
  };
}
