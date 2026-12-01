import { z } from 'zod';
import { LIMITS } from '../util/text.js';
import { SchemaVersionSchema } from './common.js';
import { DiffContextBundleSchema } from './diff-context.js';
import { CandidateVerificationReceiptSchema } from './receipt.js';
import { RubFakeActionSchema, RubFakeRuleIdSchema, RubFakeVerdictSchema } from './rubfake.js';

export const GenerationStrategySchema = z.enum(['dodgy-diff', 'intent-aware']);
export type GenerationStrategy = z.infer<typeof GenerationStrategySchema>;

export const GeneratedCandidateSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  candidateId: z.string().min(1),
  strategy: GenerationStrategySchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  title: z.string().min(1),
  targetSymbol: z.string().min(1).optional(),
  hypothesis: z.string().min(1),
  code: z.string().min(1),
  repairAttempts: z.number().int().min(0),
  generatedAt: z.string().datetime(),
});
export type GeneratedCandidate = z.infer<typeof GeneratedCandidateSchema>;

export const JudgeLabelSchema = z.enum([
  'TRUE_REGRESSION',
  'INTENTIONAL_CHANGE',
  'BRITTLE_OR_FAKE_TEST',
  'UNCERTAIN',
]);
export type JudgeLabel = z.infer<typeof JudgeLabelSchema>;

export const JudgeSeveritySchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
export type JudgeSeverity = z.infer<typeof JudgeSeveritySchema>;

export const JudgeParseStatusSchema = z.enum(['OK', 'FALLBACK_UNCERTAIN']);
export type JudgeParseStatus = z.infer<typeof JudgeParseStatusSchema>;

export const JudgeVoteSchema = z.object({
  judgeId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  label: JudgeLabelSchema,
  regressionProbability: z.number().min(0).max(1),
  severity: JudgeSeveritySchema,
  rationale: z.string().min(1).max(LIMITS.judgeRationale),
  citedRubFakeRules: z.array(RubFakeRuleIdSchema),
  parseStatus: JudgeParseStatusSchema,
  latencyMs: z.number().min(0),
});
export type JudgeVote = z.infer<typeof JudgeVoteSchema>;

export const AssessorDecisionSchema = z.enum(['SURFACE_CATCH', 'BORDERLINE_REVIEW', 'SUPPRESS']);
export type AssessorDecision = z.infer<typeof AssessorDecisionSchema>;

export const EnsembleStatusSchema = z.enum([
  'OK',
  'PARTIAL_DEGRADED',
  'DEGRADED_RUBFAKE_ONLY',
  'SKIPPED_RUBFAKE_ONLY',
]);
export type EnsembleStatus = z.infer<typeof EnsembleStatusSchema>;

export const CandidateAssessmentSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    candidateId: z.string().min(1),
    decision: AssessorDecisionSchema,
    finalScore: z.number().min(0).max(1),
    meanJudgeProbability: z.number().min(0).max(1).optional(),
    voteSpread: z.number().min(0).max(1),
    majorityLabel: JudgeLabelSchema,
    ensembleStatus: EnsembleStatusSchema,
    rubFakeAction: RubFakeActionSchema,
    rubFakePriorScore: z.number().min(0).max(1),
    votes: z.array(JudgeVoteSchema),
    assessedAt: z.string().datetime(),
  })
  .superRefine((assessment, ctx) => {
    if (assessment.rubFakeAction === 'KILL' && assessment.decision !== 'SUPPRESS') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['decision'],
        message: 'A RubFake KILL candidate must have decision === "SUPPRESS"',
      });
    }
    if (
      assessment.decision === 'SURFACE_CATCH' &&
      assessment.ensembleStatus !== 'DEGRADED_RUBFAKE_ONLY' &&
      assessment.ensembleStatus !== 'SKIPPED_RUBFAKE_ONLY' &&
      assessment.majorityLabel !== 'TRUE_REGRESSION'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['majorityLabel'],
        message: 'SURFACE_CATCH requires majorityLabel === "TRUE_REGRESSION" when judges ran',
      });
    }
    const okVotes = assessment.votes.filter((v) => v.parseStatus === 'OK');
    if (assessment.ensembleStatus === 'OK' && okVotes.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ensembleStatus'],
        message: 'ensembleStatus === "OK" requires at least one OK judge vote',
      });
    }
  });
export type CandidateAssessment = z.infer<typeof CandidateAssessmentSchema>;

export const PipelineTelemetrySchema = z.object({
  totalDurationMs: z.number().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  funnel: z.object({
    generated: z.number().int().min(0),
    repairedOnBase: z.number().int().min(0),
    verifiedWeakCatches: z.number().int().min(0),
    survivedRubFake: z.number().int().min(0),
    assessed: z.number().int().min(0),
    surfaced: z.number().int().min(0),
  }),
});
export type PipelineTelemetry = z.infer<typeof PipelineTelemetrySchema>;

export const PrVerificationReportSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  repoRoot: z.string().min(1),
  baseSha: z.string().min(1),
  headSha: z.string().min(1),
  diffContext: DiffContextBundleSchema,
  candidates: z.array(GeneratedCandidateSchema),
  receipts: z.array(CandidateVerificationReceiptSchema),
  rubFakeVerdicts: z.array(RubFakeVerdictSchema),
  assessments: z.array(CandidateAssessmentSchema),
  surfacedCatches: z.array(CandidateAssessmentSchema),
  telemetry: PipelineTelemetrySchema,
  completedAt: z.string().datetime(),
});
export type PrVerificationReport = z.infer<typeof PrVerificationReportSchema>;
