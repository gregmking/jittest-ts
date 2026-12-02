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
  /** All strategies that independently produced this deduplicated candidate (for offline strategy ablation). */
  generatedByStrategies: z.array(GenerationStrategySchema).min(1).optional(),
  /**
   * Repo-relative package directory the candidate was executed (and RubFake-scored) in, so
   * offline re-scoring uses the same package scope as the online run (V2).
   */
  packageRelativeDir: z.string().optional(),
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

/**
 * - `OK` / `PARTIAL_DEGRADED`: all / some judges returned parseable votes.
 * - `DEGRADED_RUBFAKE_ONLY`: judges were configured but every call failed.
 * - `SKIPPED_RUBFAKE_ONLY`: no judges configured (explicit RubFake-only ablation).
 * - `GATED`: never sent to judges (RubFake KILL or receipt was not a verified weak catch).
 */
export const EnsembleStatusSchema = z.enum([
  'OK',
  'PARTIAL_DEGRADED',
  'DEGRADED_RUBFAKE_ONLY',
  'SKIPPED_RUBFAKE_ONLY',
  'GATED',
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
    if (assessment.ensembleStatus === 'GATED' && assessment.decision !== 'SUPPRESS') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['decision'],
        message: 'A GATED candidate must have decision === "SUPPRESS"',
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

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const UsageByRoleSchema = z.object({
  /** Initial candidate generation, keyed by strategy. */
  generation: z.record(GenerationStrategySchema, TokenUsageSchema),
  /** Base-only compile repairs. */
  repair: TokenUsageSchema,
  /** Judge calls, keyed by `judgeId`. */
  judges: z.record(z.string(), TokenUsageSchema),
});
export type UsageByRole = z.infer<typeof UsageByRoleSchema>;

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
  /** Generation strategies that failed while others succeeded. */
  strategyErrors: z
    .array(z.object({ strategy: GenerationStrategySchema, message: z.string() }))
    .optional(),
  /** Owning packages candidates were executed in (one sandbox session each). */
  targetPackages: z.array(z.string()).optional(),
  /** Target packages whose candidate generation failed entirely while other packages still ran. */
  packageErrors: z
    .array(z.object({ packageRelativeDir: z.string(), message: z.string() }))
    .optional(),
  /** Base-only repairs abandoned because the LLM call failed (the original receipt was kept). */
  repairErrors: z.array(z.object({ candidateId: z.string(), message: z.string() })).optional(),
  /**
   * Token usage attributed per pipeline role (schema 1.2), so offline ablations can cost an
   * arm by the roles it keeps instead of copying the full run's totals (V1, F12).
   */
  usageByRole: UsageByRoleSchema.optional(),
});
export type PipelineTelemetry = z.infer<typeof PipelineTelemetrySchema>;

/**
 * Report schema version. 1.1 adds `provenance` (required) and optional telemetry fields; 1.2 adds
 * per-role usage, repair errors, per-candidate package, model request settings, and richer
 * receipt environment fields (all optional, so 1.0/1.1 reports still parse).
 */
export const REPORT_SCHEMA_VERSION = '1.2' as const;
export const SUPPORTED_REPORT_SCHEMA_VERSIONS = ['1.0', '1.1', REPORT_SCHEMA_VERSION] as const;

export const ModelRefSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  /** Behavior-changing provider request settings (e.g. OpenRouter `reasoning`). */
  requestSettings: z.record(z.unknown()).optional(),
});

export const ReportProvenanceSchema = z.object({
  toolVersion: z.string().min(1),
  nodeVersion: z.string().min(1),
  platform: z.string().min(1),
  /** Effective, secret-free run configuration (strategy, thresholds, weights, budgets, ...). */
  config: z.record(z.unknown()),
  llm: z.object({
    generator: ModelRefSchema,
    judges: z.array(ModelRefSchema.extend({ judgeId: z.string().min(1) })),
    /** True when a judge is the same provider:model as the generator (self-preference risk). */
    judgeIsGenerator: z.boolean(),
  }),
  /** True when LLM responses were served from a recording instead of live providers. */
  replay: z.boolean(),
});
export type ReportProvenance = z.infer<typeof ReportProvenanceSchema>;

export const PrVerificationReportSchema = z
  .object({
    schemaVersion: z.enum(SUPPORTED_REPORT_SCHEMA_VERSIONS),
    provenance: ReportProvenanceSchema.optional(),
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
  })
  .superRefine((report, ctx) => {
    if (report.schemaVersion !== '1.0' && report.provenance === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['provenance'],
        message: `Report schemaVersion ${report.schemaVersion} requires provenance`,
      });
    }
  });
export type PrVerificationReport = z.infer<typeof PrVerificationReportSchema>;
