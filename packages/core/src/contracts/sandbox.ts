import type { PackageManager } from '../schemas/diff-context.js';
import type {
  RevisionExecutionReceipt,
  RevisionOutcome,
  SandboxBackendName,
  WeakCatchVerdict,
} from '../schemas/receipt.js';

export const SANDBOX_NET_BLOCKED_CODE = 'ERR_SANDBOX_NET_BLOCKED' as const;
export const EPHEMERAL_TEST_DIR = '__ephemeral_catch__' as const;

export interface PrepareWorktreesRequest {
  repoRoot: string;
  baseSha: string;
  headSha: string;
  /** Relative path from repoRoot to the owning package directory ('' for repo root). */
  packageRelativeDir: string;
  /** Force clean frozen install even when lockfiles match. */
  cleanInstall?: boolean;
  /** Optional root directory for temporary worktrees (defaults to os.tmpdir()). */
  tempBaseDir?: string;
}

export interface PreparedRevisions {
  runId: string;
  repoRoot: string;
  baseSha: string;
  headSha: string;
  baseWorktreeDir: string;
  headWorktreeDir: string;
  packageRelativeDir: string;
  packageManager: PackageManager;
  vitestConfigPath?: string;
  lockfileChanged: boolean;
  installStrategy: 'linked-node-modules' | 'frozen-install';
  tempRunDir: string;
}

export interface RunCandidateRequest {
  prepared: PreparedRevisions;
  revision: 'base' | 'head';
  candidateId: string;
  candidateCode: string;
  runIndex: number;
  /** Per-test Vitest timeout in milliseconds (default 10_000). */
  testTimeoutMs?: number;
  /** Hard outer process-tree timeout in milliseconds (default 30_000). */
  processTimeoutMs?: number;
  /** Enable Node --permission flag when supported (default false). */
  strictNodePermissions?: boolean;
}

export interface SandboxBackend {
  readonly name: SandboxBackendName;
  prepare(req: PrepareWorktreesRequest): Promise<PreparedRevisions>;
  runCandidate(req: RunCandidateRequest): Promise<RevisionExecutionReceipt>;
  cleanup(prepared: PreparedRevisions): Promise<void>;
}

const VALID_HEAD_CATCH_OUTCOMES: ReadonlySet<RevisionOutcome> = new Set([
  'ASSERTION_FAILURE',
  'SUT_RUNTIME_CRASH',
]);

export interface VerdictResult {
  verdict: WeakCatchVerdict;
  reason: string;
  baseConsistent: boolean;
  headConsistent: boolean;
}

/**
 * Pure, deterministic state machine mapping base & head execution receipts
 * into a final WeakCatchVerdict (ADR-003).
 *
 * Supports early short-circuiting: `headRuns` may be empty if `baseRuns` already
 * failed, errored, or triggered a sandbox violation. If `baseRuns` passed,
 * `headRuns` must be non-empty.
 */
export function computeWeakCatchVerdict(
  baseRuns: readonly RevisionExecutionReceipt[],
  headRuns: readonly RevisionExecutionReceipt[],
): VerdictResult {
  if (baseRuns.length === 0) {
    throw new Error('computeWeakCatchVerdict requires at least one base run');
  }
  for (const run of baseRuns) {
    if (run.revision !== 'base') {
      throw new Error(`Expected revision "base" in baseRuns, received "${run.revision}"`);
    }
  }
  for (const run of headRuns) {
    if (run.revision !== 'head') {
      throw new Error(`Expected revision "head" in headRuns, received "${run.revision}"`);
    }
  }

  const baseOutcomes = new Set(baseRuns.map((r) => r.outcome));
  const headOutcomes = new Set(headRuns.map((r) => r.outcome));
  const baseConsistent = baseOutcomes.size === 1;
  const headConsistent = headRuns.length === 0 ? true : headOutcomes.size === 1;

  // 1. Sandbox violations take highest precedence on any run.
  if (baseOutcomes.has('SANDBOX_VIOLATION') || headOutcomes.has('SANDBOX_VIOLATION')) {
    return {
      verdict: 'SANDBOX_VIOLATION',
      reason: 'Candidate triggered a sandbox violation (blocked network access or hard timeout).',
      baseConsistent,
      headConsistent,
    };
  }

  // 2. Any outcome flip across confirmation runs marks the candidate flaky.
  if (!baseConsistent || !headConsistent) {
    return {
      verdict: 'FLAKY',
      reason: `Non-deterministic execution across runs (base: [${[...baseOutcomes].join(', ')}], head: [${[...headOutcomes].join(', ')}]).`,
      baseConsistent,
      headConsistent,
    };
  }

  const baseOutcome = baseRuns[0]!.outcome;

  // 3. Handle short-circuit when base did not pass (headRuns may be empty).
  if (headRuns.length === 0) {
    if (baseOutcome === 'PASS') {
      throw new Error('computeWeakCatchVerdict requires at least one head run when base passed');
    }
    return {
      verdict: 'INVALID_CANDIDATE',
      reason: `Candidate did not pass on base (base: ${baseOutcome}); head execution short-circuited.`,
      baseConsistent,
      headConsistent,
    };
  }

  const headOutcome = headRuns[0]!.outcome;

  // 4. Collection / setup / test-body crashes invalidate the candidate.
  if (
    baseOutcome === 'COLLECTION_OR_SETUP_ERROR' ||
    headOutcome === 'COLLECTION_OR_SETUP_ERROR'
  ) {
    return {
      verdict: 'INVALID_CANDIDATE',
      reason: `Candidate failed collection, compilation, or test-body setup (base: ${baseOutcome}, head: ${headOutcome}).`,
      baseConsistent,
      headConsistent,
    };
  }

  // 5. Base must pass cleanly for a valid catching test.
  if (baseOutcome !== 'PASS') {
    return {
      verdict: 'INVALID_CANDIDATE',
      reason: `Candidate did not pass on base (base: ${baseOutcome}, head: ${headOutcome}).`,
      baseConsistent,
      headConsistent,
    };
  }

  // 6. Verified weak catch: passes cleanly on base and fails cleanly (assertion or SUT crash) on head.
  if (VALID_HEAD_CATCH_OUTCOMES.has(headOutcome)) {
    return {
      verdict: 'VERIFIED_WEAK_CATCH',
      reason: `Passed on base (${baseRuns.length}/${baseRuns.length}) and failed on head with ${headOutcome} (${headRuns.length}/${headRuns.length}).`,
      baseConsistent,
      headConsistent,
    };
  }

  return {
    verdict: 'NO_CATCH',
    reason: `Candidate passed on both base and head (${baseRuns.length}/${baseRuns.length}).`,
    baseConsistent,
    headConsistent,
  };
}
