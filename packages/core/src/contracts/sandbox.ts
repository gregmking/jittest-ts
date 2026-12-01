import type { PackageManager } from '../schemas/diff-context.js';
import type { Revision, RevisionExecutionReceipt, SandboxBackendName } from '../schemas/receipt.js';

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
  revision: Revision;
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
