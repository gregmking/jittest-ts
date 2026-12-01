import { z } from 'zod';
import { LIMITS } from '../util/text.js';
import { SchemaVersionSchema } from './common.js';

export const RubFakeActionSchema = z.enum(['KILL', 'DOWNRANK', 'PASS', 'BOOST']);
export type RubFakeAction = z.infer<typeof RubFakeActionSchema>;

export const RubFakeRuleSeveritySchema = z.enum(['KILL', 'DOWNRANK', 'BOOST']);
export type RubFakeRuleSeverity = z.infer<typeof RubFakeRuleSeveritySchema>;

export const RubFakeRuleIdSchema = z.enum([
  // KILL rules (hard veto)
  'RF_KILL_NON_WEAK_CATCH',
  'RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS',
  'RF_KILL_TAUTOLOGICAL_ASSERTION',
  'RF_KILL_SNAPSHOT_ASSERTION',
  'RF_KILL_SOURCE_TEXT_INSPECTION',
  'RF_KILL_MOCKS_CHANGED_SUT',
  'RF_KILL_REMOVED_SYMBOL_TARGET',
  'RF_KILL_UNSAFE_CAST_CRASH',
  'RF_KILL_TIMING_ASSERTION',
  'RF_KILL_NO_DIFF_COUPLING',
  // DOWNRANK rules (negative prior adjustment)
  'RF_DOWNRANK_SIGNATURE_CHANGED',
  'RF_DOWNRANK_EXCESSIVE_MOCKING',
  'RF_DOWNRANK_PRIVATE_MEMBER_ACCESS',
  'RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION',
  'RF_DOWNRANK_BRITTLE_ERROR_MESSAGE',
  'RF_DOWNRANK_TYPE_ESCAPE_HATCH',
  'RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS',
  'RF_DOWNRANK_WALL_CLOCK_OR_RANDOM',
  'RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER',
  // BOOST rules (positive prior adjustment)
  'RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK',
  'RF_BOOST_SUT_CRASH_IN_CHANGED_FILE',
  'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
  'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
]);
export type RubFakeRuleId = z.infer<typeof RubFakeRuleIdSchema>;

export const RubFakeFindingSchema = z
  .object({
    ruleId: RubFakeRuleIdSchema,
    severity: RubFakeRuleSeveritySchema,
    /** 0 for KILL (boolean veto); negative for DOWNRANK; positive for BOOST. */
    weight: z.number().min(-1).max(1),
    message: z.string().min(1),
    line: z.number().int().min(1).optional(),
    evidence: z.string().max(LIMITS.findingEvidence).optional(),
  })
  .superRefine((finding, ctx) => {
    if (finding.severity === 'KILL' && finding.weight !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['weight'],
        message: 'KILL findings must have weight === 0',
      });
    }
    if (finding.severity === 'DOWNRANK' && !(finding.weight < 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['weight'],
        message: 'DOWNRANK findings must have weight < 0',
      });
    }
    if (finding.severity === 'BOOST' && !(finding.weight > 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['weight'],
        message: 'BOOST findings must have weight > 0',
      });
    }
  });
export type RubFakeFinding = z.infer<typeof RubFakeFindingSchema>;

export const RubFakeMetricsSchema = z
  .object({
    activeTestCount: z.number().int().min(0),
    skippedOrOnlyCount: z.number().int().min(0),
    assertionCount: z.number().int().min(0),
    strongAssertionCount: z.number().int().min(0),
    weakAssertionCount: z.number().int().min(0),
    mockCallCount: z.number().int().min(0),
    typeEscapeHatchCount: z.number().int().min(0),
    targetedChangedSymbols: z.array(z.string()),
    matchedChangedFiles: z.array(z.string()),
  })
  .superRefine((m, ctx) => {
    if (m.strongAssertionCount + m.weakAssertionCount > m.assertionCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['assertionCount'],
        message: 'strongAssertionCount + weakAssertionCount cannot exceed assertionCount',
      });
    }
  });
export type RubFakeMetrics = z.infer<typeof RubFakeMetricsSchema>;

export const RUBFAKE_ACTION_THRESHOLD = 0.15 as const;

export const RubFakeVerdictSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    candidateId: z.string().min(1),
    action: RubFakeActionSchema,
    /** Deterministic prior in [0, 1] for Phase 3 unified ranking (0 when KILL). */
    priorScore: z.number().min(0).max(1),
    /** Signed sum of DOWNRANK and BOOST finding weights (rounded to 4 decimals). */
    scoreDelta: z.number(),
    summary: z.string().min(1),
    findings: z.array(RubFakeFindingSchema),
    metrics: RubFakeMetricsSchema,
  })
  .superRefine((verdict, ctx) => {
    const hasKill = verdict.findings.some((f) => f.severity === 'KILL');
    const hasDownrank = verdict.findings.some((f) => f.severity === 'DOWNRANK');
    const hasBoost = verdict.findings.some((f) => f.severity === 'BOOST');

    if (verdict.action === 'KILL') {
      if (!hasKill) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['findings'],
          message: 'KILL action requires at least one KILL finding',
        });
      }
      if (verdict.priorScore !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['priorScore'],
          message: 'KILL action requires priorScore === 0',
        });
      }
      return;
    }

    if (hasKill) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['action'],
        message: 'Presence of a KILL finding requires action === "KILL"',
      });
    }
    if (verdict.priorScore <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['priorScore'],
        message: 'Non-KILL action requires priorScore > 0',
      });
    }

    if (verdict.action === 'DOWNRANK') {
      if (verdict.scoreDelta > -RUBFAKE_ACTION_THRESHOLD) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scoreDelta'],
          message: `DOWNRANK action requires scoreDelta <= -${RUBFAKE_ACTION_THRESHOLD}`,
        });
      }
      if (!hasDownrank) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['findings'],
          message: 'DOWNRANK action requires at least one DOWNRANK finding',
        });
      }
    } else if (verdict.action === 'BOOST') {
      if (verdict.scoreDelta < RUBFAKE_ACTION_THRESHOLD) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scoreDelta'],
          message: `BOOST action requires scoreDelta >= ${RUBFAKE_ACTION_THRESHOLD}`,
        });
      }
      if (!hasBoost) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['findings'],
          message: 'BOOST action requires at least one BOOST finding',
        });
      }
    } else if (
      verdict.scoreDelta <= -RUBFAKE_ACTION_THRESHOLD ||
      verdict.scoreDelta >= RUBFAKE_ACTION_THRESHOLD
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scoreDelta'],
        message: `PASS action requires -${RUBFAKE_ACTION_THRESHOLD} < scoreDelta < ${RUBFAKE_ACTION_THRESHOLD}`,
      });
    }
  });
export type RubFakeVerdict = z.infer<typeof RubFakeVerdictSchema>;
