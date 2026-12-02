import type { PackageManager } from '../schemas/diff-context.js';
import type {
  InstallStrategy,
  Revision,
  RevisionExecutionReceipt,
  SandboxBackendName,
  SandboxEnvironment,
  SandboxIsolation,
} from '../schemas/receipt.js';

export const SANDBOX_NET_BLOCKED_CODE = 'ERR_SANDBOX_NET_BLOCKED' as const;
/** Error code Node's permission model raises for denied filesystem/process access. */
export const NODE_ACCESS_DENIED_CODE = 'ERR_ACCESS_DENIED' as const;
export const EPHEMERAL_TEST_DIR = '__ephemeral_catch__' as const;

export const DEFAULT_SANDBOX_ISOLATION: Readonly<SandboxIsolation> = Object.freeze({
  network: 'loopback-only',
  fsWrite: 'unrestricted',
});

export interface PrepareWorktreesRequest {
  repoRoot: string;
  baseSha: string;
  headSha: string;
  /** Relative path from repoRoot to the owning package directory ('' for repo root). */
  packageRelativeDir: string;
  /** Force clean frozen install even when lockfiles match. */
  cleanInstall?: boolean;
  /** Optional root directory for temporary worktrees/containers (defaults to os.tmpdir()). */
  tempBaseDir?: string;
  /**
   * Repo-relative Vitest config path already discovered by diff-context (a hint; each
   * revision is still checked independently because the PR may add/rename/delete it).
   */
  vitestConfigPath?: string;
  /**
   * Repo-relative directories of every workspace package touched by the diff. When a
   * workspace diff spans packages beyond the target, dependencies are installed per
   * revision instead of linking the caller's `node_modules` (whose workspace symlinks
   * would resolve to the caller's checkout rather than the revision under test).
   */
  changedPackageDirs?: readonly string[];
  /** Allow falling back to a non-frozen install on lockfile/config skew (recorded in receipts). */
  allowUnfrozenInstall?: boolean;
  /** Allow package-manager lifecycle scripts during install (default false; unsafe on untrusted PRs). */
  allowInstallScripts?: boolean;
  /** Isolation applied to every candidate run in this session. */
  isolation?: Partial<SandboxIsolation>;
  signal?: AbortSignal;
}

/** Backend-specific session state for the local git-worktree backend. */
export interface LocalWorktreeState {
  backend: 'local-worktree';
  baseWorktreeDir: string;
  headWorktreeDir: string;
  tempRunDir: string;
}

/** Backend-specific session state for the containerized Docker sandbox backend (ADR-008, ADR-011). */
export interface DockerSandboxState {
  backend: 'docker';
  image: string;
  baseWorktreeDir: string;
  headWorktreeDir: string;
  tempRunDir: string;
  /** Per-revision host mount or volume identifier backing `/workspace` in the container. */
  volumes: Record<Revision, string>;
  /** True when host `node_modules` were bind-mounted read-only rather than container-installed. */
  reuseHostModules?: boolean;
}

export type SandboxBackendState = LocalWorktreeState | DockerSandboxState;

/** Backend-neutral description of a prepared dual-revision sandbox session. */
export interface PreparedRevisions {
  runId: string;
  repoRoot: string;
  baseSha: string;
  headSha: string;
  packageRelativeDir: string;
  packageManager: PackageManager;
  /** Repo-relative Vitest config path resolved independently per revision. */
  vitestConfigPath: Partial<Record<Revision, string>>;
  lockfileChanged: boolean;
  installStrategy: InstallStrategy;
  isolation: SandboxIsolation;
  backendState: SandboxBackendState;
  /** Backend-specific environment facts copied verbatim into every receipt's `environment`. */
  environmentDetails?: Omit<
    SandboxEnvironment,
    'installStrategy' | 'lockfileChanged' | 'isolation'
  >;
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
  signal?: AbortSignal;
}

export interface SandboxBackend {
  readonly name: SandboxBackendName;
  prepare(req: PrepareWorktreesRequest): Promise<PreparedRevisions>;
  runCandidate(req: RunCandidateRequest): Promise<RevisionExecutionReceipt>;
  cleanup(prepared: PreparedRevisions): Promise<void>;
}

/** A prepared session that cleans itself up via `await using`. */
export interface SandboxSession extends AsyncDisposable {
  readonly backend: SandboxBackend;
  readonly prepared: PreparedRevisions;
}

/** Prepares a sandbox session whose cleanup runs automatically when disposed. */
export async function openSandboxSession(
  backend: SandboxBackend,
  req: PrepareWorktreesRequest,
): Promise<SandboxSession> {
  const prepared = await backend.prepare(req);
  let disposed = false;
  return {
    backend,
    prepared,
    async [Symbol.asyncDispose]() {
      if (disposed) return;
      disposed = true;
      await backend.cleanup(prepared);
    },
  };
}

/** Throws the signal's reason (or an AbortError) when the signal has been aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  }
}
