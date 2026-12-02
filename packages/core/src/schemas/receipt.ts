import { z } from 'zod';
import { RevisionSchema, SchemaVersionSchema } from './common.js';

export type { Revision } from './common.js';

export const RevisionOutcomeSchema = z.enum([
  'PASS',
  'ASSERTION_FAILURE',
  'SUT_RUNTIME_CRASH',
  'COLLECTION_OR_SETUP_ERROR',
  'SANDBOX_VIOLATION',
]);
export type RevisionOutcome = z.infer<typeof RevisionOutcomeSchema>;

export const WeakCatchVerdictSchema = z.enum([
  'VERIFIED_WEAK_CATCH',
  'NO_CATCH',
  'INVALID_CANDIDATE',
  'FLAKY',
  'SANDBOX_VIOLATION',
]);
export type WeakCatchVerdict = z.infer<typeof WeakCatchVerdictSchema>;

/** Failure classes: every outcome except PASS. */
export const ErrorClassificationSchema = RevisionOutcomeSchema.exclude(['PASS']);
export type ErrorClassification = z.infer<typeof ErrorClassificationSchema>;

export const StackFrameSchema = z.object({
  filePath: z.string().min(1),
  line: z.number().int().min(1).optional(),
  column: z.number().int().min(1).optional(),
  functionName: z.string().optional(),
  isInsideCandidateTest: z.boolean(),
  isNodeModules: z.boolean(),
});
export type StackFrame = z.infer<typeof StackFrameSchema>;

export const ClassifiedErrorSchema = z.object({
  name: z.string().min(1),
  message: z.string(),
  classification: ErrorClassificationSchema,
  actual: z.string().optional(),
  expected: z.string().optional(),
  topUserFrame: StackFrameSchema.optional(),
  rawStack: z.string().optional(),
});
export type ClassifiedError = z.infer<typeof ClassifiedErrorSchema>;

export const RevisionExecutionReceiptSchema = z
  .object({
    revision: RevisionSchema,
    sha: z.string().min(1),
    runIndex: z.number().int().min(1),
    outcome: RevisionOutcomeSchema,
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    durationMs: z.number().min(0),
    numTotalTests: z.number().int().min(0),
    numPassedTests: z.number().int().min(0),
    numFailedTests: z.number().int().min(0),
    suspiciousZeroAssertions: z.boolean(),
    errors: z.array(ClassifiedErrorSchema),
    stdoutExcerpt: z.string(),
    stderrExcerpt: z.string(),
  })
  .superRefine((receipt, ctx) => {
    if (receipt.numPassedTests + receipt.numFailedTests > receipt.numTotalTests) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['numTotalTests'],
        message: 'numPassedTests + numFailedTests cannot exceed numTotalTests',
      });
    }
    if (receipt.outcome === 'PASS') {
      if (receipt.numPassedTests < 1 || receipt.numFailedTests !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['outcome'],
          message: 'PASS outcome requires numPassedTests >= 1 and numFailedTests === 0',
        });
      }
      if (receipt.timedOut) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['timedOut'],
          message: 'PASS outcome cannot have timedOut === true',
        });
      }
    }
  });
export type RevisionExecutionReceipt = z.infer<typeof RevisionExecutionReceiptSchema>;

export const SandboxBackendNameSchema = z.enum(['local-worktree', 'docker']);
export type SandboxBackendName = z.infer<typeof SandboxBackendNameSchema>;

/**
 * How dependencies were materialized for the revisions under test. `unfrozen-install` means the
 * lockfile could not be honored exactly (e.g. package-manager config skew) and resolution may
 * differ from the committed lockfile.
 */
export const InstallStrategySchema = z.enum([
  'linked-node-modules',
  'frozen-install',
  'unfrozen-install',
]);
export type InstallStrategy = z.infer<typeof InstallStrategySchema>;

/** Isolation guarantees applied to candidate execution (ADR-002 / ADR-008). */
export const SandboxIsolationSchema = z.object({
  /** `loopback-only` blocks non-loopback egress; `none` additionally blocks loopback. */
  network: z.enum(['loopback-only', 'none']),
  /** `ephemeral-only` restricts writes to the candidate directory and a per-run temp dir. */
  fsWrite: z.enum(['unrestricted', 'ephemeral-only']),
});
export type SandboxIsolation = z.infer<typeof SandboxIsolationSchema>;

export const SandboxEnvironmentSchema = z.object({
  installStrategy: InstallStrategySchema,
  lockfileChanged: z.boolean(),
  isolation: SandboxIsolationSchema,
  /** Container image actually used, pinned to its digest when resolvable (Docker backend). */
  image: z.string().min(1).optional(),
  /** Whether package-manager lifecycle scripts were allowed during dependency install. */
  allowInstallScripts: z.boolean().optional(),
  /** Whether a non-frozen install fallback was permitted on lockfile/config skew. */
  allowUnfrozenInstall: z.boolean().optional(),
  /**
   * Package-manager config paths on head that were replaced with base's copies before install
   * so a PR cannot change registries, `yarnPath`, or install hooks (ADR-012).
   */
  packageManagerConfigFromBase: z.array(z.string().min(1)).optional(),
});
export type SandboxEnvironment = z.infer<typeof SandboxEnvironmentSchema>;

export const CandidateVerificationReceiptSchema = z
  .object({
    schemaVersion: SchemaVersionSchema,
    candidateId: z.string().min(1),
    /** Logical repo-relative candidate path (each run executes a uniquely suffixed copy). */
    candidateFilePath: z.string().min(1),
    baseSha: z.string().min(1),
    headSha: z.string().min(1),
    backend: SandboxBackendNameSchema,
    verdict: WeakCatchVerdictSchema,
    verdictReason: z.string().min(1),
    determinism: z.object({
      runsPerRevision: z.number().int().min(1),
      baseConsistent: z.boolean(),
      headConsistent: z.boolean(),
    }),
    baseRuns: z.array(RevisionExecutionReceiptSchema).min(1),
    /** May be empty only when base short-circuited (failed/errored/sandbox-violated before running head). */
    headRuns: z.array(RevisionExecutionReceiptSchema),
    /** Dependency materialization and isolation in effect for these runs. */
    environment: SandboxEnvironmentSchema.optional(),
    verifiedAt: z.string().datetime(),
  })
  .superRefine((receipt, ctx) => {
    for (const [idx, run] of receipt.baseRuns.entries()) {
      if (run.revision !== 'base') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['baseRuns', idx, 'revision'],
          message: 'Every entry in baseRuns must have revision === "base"',
        });
      }
    }
    for (const [idx, run] of receipt.headRuns.entries()) {
      if (run.revision !== 'head') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['headRuns', idx, 'revision'],
          message: 'Every entry in headRuns must have revision === "head"',
        });
      }
    }
    if (
      (receipt.verdict === 'VERIFIED_WEAK_CATCH' || receipt.verdict === 'NO_CATCH') &&
      receipt.headRuns.length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['headRuns'],
        message: `Verdict "${receipt.verdict}" requires at least one head run`,
      });
    }
    if (
      receipt.verdict === 'VERIFIED_WEAK_CATCH' &&
      (receipt.baseRuns.length !== receipt.determinism.runsPerRevision ||
        receipt.headRuns.length !== receipt.determinism.runsPerRevision)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['determinism', 'runsPerRevision'],
        message:
          'VERIFIED_WEAK_CATCH requires baseRuns.length and headRuns.length to match determinism.runsPerRevision',
      });
    }
  });
export type CandidateVerificationReceipt = z.infer<typeof CandidateVerificationReceiptSchema>;
