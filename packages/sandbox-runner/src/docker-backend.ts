import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  EPHEMERAL_TEST_DIR,
  LOCKFILES,
  VITEST_CONFIG_FILENAMES,
  findLockfile,
  throwIfAborted,
  toPosix,
  toSafeCandidateId,
  trimSlashes,
  type DockerSandboxState,
  type InstallStrategy,
  type PackageManager,
  type PrepareWorktreesRequest,
  type PreparedRevisions,
  type Revision,
  type RevisionExecutionReceipt,
  type RunCandidateRequest,
  type SandboxBackend,
  type SandboxIsolation,
} from '@jittest-ts/core';
import { findFirstExisting, pathExists, runGit, spawnWithTimeout } from '@jittest-ts/platform';
import { generateNetworkGuardSetupSource } from './env-guard.js';
import { LocalWorktreeBackend, shouldUseFastNodeModulesLink } from './local-worktree-backend.js';
import { generateVitestOverlayConfigSource } from './overlay-config.js';
import {
  generateStructuredReporterSource,
  isStructuredVitestReport,
} from './structured-reporter.js';
import { classifyVitestExecution, isVitestJsonReport } from './vitest-classifier.js';

export const DEFAULT_DOCKER_IMAGE = 'node:22-bookworm-slim';
export const DEFAULT_DOCKER_MEMORY = '2g';
export const DEFAULT_DOCKER_CPUS = '2';
export const DEFAULT_DOCKER_PIDS_LIMIT = 256;
export const DEFAULT_DOCKER_TMPFS_MB = 256;

export const DEFAULT_DOCKER_ISOLATION: Readonly<SandboxIsolation> = Object.freeze({
  network: 'none',
  fsWrite: 'ephemeral-only',
});

const DOCKER_RUNS_DIR_NAME = 'jittest-ts-docker-runs';
const OWNER_FILE = 'owner.json';
const CONTAINER_WORKSPACE = '/workspace';
const CONTAINER_OUT_DIR = '/jittest-out';

export interface DockerCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export type DockerCommandRunner = (
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<DockerCommandResult>;

export interface DockerSandboxOptions {
  /** Container image used for install and test execution (default `node:22-bookworm-slim`). */
  image?: string;
  /** Container memory limit passed to `--memory` (default `2g`). */
  memory?: string;
  /** Container CPU limit passed to `--cpus` (default `2`). */
  cpus?: string;
  /** Maximum PIDs inside candidate execution container (default `256`). */
  pidsLimit?: number;
  /** Size of writable `/tmp` tmpfs mount in MiB (default `256`). */
  tmpfsSizeMb?: number;
  /** Docker CLI executable name/path (default `docker`). */
  dockerBinary?: string;
  /** When to pull `image`: `'missing'` (default), `'never'`, or `'always'`. */
  pullPolicy?: 'missing' | 'never' | 'always';
  /**
   * Opt-in Linux-only speedup: bind-mount caller's `node_modules` read-only instead of running
   * a containerized install when lockfiles match and `cleanInstall` is false (default `false`).
   */
  reuseHostModules?: boolean;
  /** Optional Docker volume name mounted at `/jittest-cache` for package-manager caching. */
  cacheVolume?: string;
  /** Non-root container user (`uid:gid`); defaults to current non-root UID:GID or `1000:1000`. */
  user?: string;
  /** Timeout in ms for containerized dependency installation (default 300_000). */
  installTimeoutMs?: number;
  /** Injectable Docker command runner for deterministic unit tests. */
  execDocker?: DockerCommandRunner;
}

export interface DockerRunArgSpec {
  containerName: string;
  runId: string;
  image: string;
  user: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  tmpfsSizeMb: number;
  worktreeHostDir: string;
  ephemeralHostDir: string;
  ephemeralContainerDir: string;
  reportOutHostDir: string;
  pkgContainerDir: string;
  vitestContainerEntrypoint: string;
  overlayContainerPath: string;
  candidateRelPath: string;
  /** Optional read-only host `node_modules` bind mounts (`[hostPath, containerPath]`). */
  extraRoMounts?: readonly [string, string][];
  /** Container paths needing an ephemeral writable tmpfs (e.g. Vite's `node_modules/.vite-temp`). */
  extraTmpfsMounts?: readonly string[];
}

/**
 * Pure builder for hardened `docker run` arguments for untrusted candidate execution (ADR-011).
 * Every execution container is strictly `--network=none`, `--read-only`, `--cap-drop=ALL`,
 * `--security-opt=no-new-privileges:true`, non-root, PID/memory/CPU-bounded, with `/workspace`
 * mounted read-only and zero host environment secrets.
 */
export function buildDockerRunArgs(spec: DockerRunArgSpec): string[] {
  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '--name',
    spec.containerName,
    '--label',
    'jittest.managed=true',
    '--label',
    `jittest.runId=${spec.runId}`,
    '--label',
    `jittest.pid=${process.pid}`,
    '--network=none',
    '--read-only',
    '--tmpfs',
    `/tmp:rw,nosuid,nodev,mode=1777,size=${spec.tmpfsSizeMb}m`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user',
    spec.user,
    `--pids-limit=${spec.pidsLimit}`,
    `--memory=${spec.memory}`,
    `--cpus=${spec.cpus}`,
    '-e',
    'NODE_ENV=test',
    '-e',
    'CI=true',
    '-e',
    'TMPDIR=/tmp',
    '-e',
    'TEMP=/tmp',
    '-e',
    'TMP=/tmp',
    '-e',
    'HOME=/tmp',
    '-v',
    `${spec.worktreeHostDir}:${CONTAINER_WORKSPACE}:ro`,
  ];

  for (const [hostPath, containerPath] of spec.extraRoMounts ?? []) {
    args.push('-v', `${hostPath}:${containerPath}:ro`);
  }

  for (const tmpfsPath of spec.extraTmpfsMounts ?? []) {
    args.push('--tmpfs', `${tmpfsPath}:rw,nosuid,nodev,mode=1777,size=64m`);
  }

  args.push(
    '-v',
    `${spec.ephemeralHostDir}:${spec.ephemeralContainerDir}:rw`,
    '-v',
    `${spec.reportOutHostDir}:${CONTAINER_OUT_DIR}:rw`,
    '-w',
    spec.pkgContainerDir,
    spec.image,
    'node',
    spec.vitestContainerEntrypoint,
    'run',
    '--config',
    spec.overlayContainerPath,
    spec.candidateRelPath,
  );
  return args;
}

export interface DockerInstallArgSpec {
  containerName: string;
  runId: string;
  image: string;
  user: string;
  memory: string;
  cpus: string;
  worktreeHostDir: string;
  packageManager: PackageManager;
  allowInstallScripts: boolean;
  allowUnfrozen: boolean;
  cacheVolume?: string;
}

/**
 * Pure builder for containerized dependency installation (`prepare()`).
 * Uses `--ignore-scripts` by default so untrusted PR heads cannot execute arbitrary lifecycle hooks.
 */
export function buildDockerInstallArgs(spec: DockerInstallArgSpec): string[] {
  const ignoreFlag = spec.allowInstallScripts ? '' : ' --ignore-scripts';
  const cacheRoot = spec.cacheVolume ? '/jittest-cache' : '/tmp/jittest-cache';
  let installCmd: string;

  if (spec.packageManager === 'pnpm') {
    const baseFlags = `--prefer-offline${ignoreFlag} --store-dir "${cacheRoot}/pnpm-store"`;
    const frozen = `pnpm install --frozen-lockfile ${baseFlags}`;
    const unfrozen = `pnpm install --no-frozen-lockfile ${baseFlags}`;
    const ensurePnpm =
      'command -v pnpm >/dev/null 2>&1 || corepack enable --install-directory /tmp/bin';
    installCmd = spec.allowUnfrozen
      ? `mkdir -p /tmp/bin && export PATH="/tmp/bin:$PATH" && ${ensurePnpm} && (${frozen} || ${unfrozen})`
      : `mkdir -p /tmp/bin && export PATH="/tmp/bin:$PATH" && ${ensurePnpm} && ${frozen}`;
  } else if (spec.packageManager === 'yarn') {
    const ensureYarn =
      'command -v yarn >/dev/null 2>&1 || corepack enable --install-directory /tmp/bin';
    installCmd = `mkdir -p /tmp/bin && export PATH="/tmp/bin:$PATH" && ${ensureYarn} && yarn install --frozen-lockfile${ignoreFlag}`;
  } else if (spec.packageManager === 'npm' || !spec.allowUnfrozen) {
    installCmd = `npm ci${ignoreFlag} --cache "${cacheRoot}/npm-cache"`;
  } else {
    installCmd = `npm install${ignoreFlag} --no-audit --no-fund --cache "${cacheRoot}/npm-cache"`;
  }

  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '--name',
    spec.containerName,
    '--label',
    'jittest.managed=true',
    '--label',
    `jittest.runId=${spec.runId}`,
    '--label',
    `jittest.pid=${process.pid}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user',
    spec.user,
    '--pids-limit=512',
    `--memory=${spec.memory}`,
    `--cpus=${spec.cpus}`,
    '-e',
    'CI=true',
    '-e',
    'HOME=/tmp',
    '-e',
    'COREPACK_HOME=/tmp/corepack',
    '-e',
    'COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
    '-e',
    'npm_config_manage_package_manager_versions=false',
    '-e',
    'npm_config_strict_dep_builds=false',
    '-v',
    `${spec.worktreeHostDir}:${CONTAINER_WORKSPACE}:rw`,
  ];

  if (spec.cacheVolume) {
    args.push('-v', `${spec.cacheVolume}:/jittest-cache:rw`);
  }

  args.push('-w', CONTAINER_WORKSPACE, spec.image, 'sh', '-c', installCmd);
  return args;
}

function defaultContainerUser(): string {
  if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    const uid = process.getuid();
    const gid = process.getgid();
    if (uid !== 0) return `${uid}:${gid}`;
  }
  return '1000:1000';
}

function createDefaultDockerRunner(dockerBinary: string): DockerCommandRunner {
  return async (args, options): Promise<DockerCommandResult> => {
    const res = await spawnWithTimeout(dockerBinary, [...args], {
      cwd: os.tmpdir(),
      env: process.env,
      timeoutMs: options.timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
      aborted: res.aborted,
      durationMs: res.durationMs,
    };
  };
}

/** Checks whether a Linux-container Docker daemon is reachable on this host. */
export async function isDockerAvailable(
  dockerBinary = 'docker',
  execDocker?: DockerCommandRunner,
): Promise<boolean> {
  const runner = execDocker ?? createDefaultDockerRunner(dockerBinary);
  try {
    const res = await runner(['info', '--format', '{{.OSType}}'], { timeoutMs: 10_000 });
    return res.exitCode === 0 && !res.timedOut && res.stdout.trim().toLowerCase() === 'linux';
  } catch {
    return false;
  }
}

async function hashFileIfExists(filePath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return crypto.createHash('sha256').update(raw.replaceAll('\r\n', '\n'), 'utf8').digest('hex');
  } catch {
    return null;
  }
}

async function findNearestVitestConfig(
  worktreeRoot: string,
  relPkg: string,
  hint: string | undefined,
): Promise<string | undefined> {
  if (hint && (await pathExists(path.join(worktreeRoot, hint)))) return toPosix(hint);
  let rel: string | null = relPkg;
  while (rel !== null) {
    const found = await findFirstExisting(path.join(worktreeRoot, rel), VITEST_CONFIG_FILENAMES);
    if (found) return toPosix(path.relative(worktreeRoot, found));
    rel = rel === '' ? null : rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  }
  return undefined;
}

async function resolveVitestRelPath(
  pkgDir: string,
  worktreeRoot: string,
  fallbackRepoRoot?: string,
): Promise<string | null> {
  for (const root of fallbackRepoRoot ? [worktreeRoot, fallbackRepoRoot] : [worktreeRoot]) {
    const relPkg = toPosix(path.relative(worktreeRoot, pkgDir));
    let dir = relPkg ? path.join(root, relPkg) : root;
    for (;;) {
      const candidate = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs');
      if (await pathExists(candidate)) {
        return toPosix(path.relative(root, candidate));
      }
      if (path.resolve(dir) === path.resolve(root)) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

async function isWorkspaceRepo(worktreeRoot: string): Promise<boolean> {
  if (await pathExists(path.join(worktreeRoot, 'pnpm-workspace.yaml'))) return true;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(worktreeRoot, 'package.json'), 'utf8')) as {
      workspaces?: unknown;
    };
    return pkg.workspaces !== undefined;
  } catch {
    return false;
  }
}

function dockerState(prepared: PreparedRevisions): DockerSandboxState {
  if (prepared.backendState.backend !== 'docker') {
    throw new Error(
      `DockerSandboxBackend cannot operate on a "${prepared.backendState.backend}" session.`,
    );
  }
  return prepared.backendState;
}

function safeDockerName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 80);
}

/**
 * Containerized SandboxBackend enforcing kernel-level isolation (`--network=none`, `--read-only`,
 * `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, non-root user, PID/RAM/CPU caps)
 * for untrusted PRs and CI environments (ADR-008, ADR-011).
 */
export class DockerSandboxBackend implements SandboxBackend {
  readonly name = 'docker' as const;
  private readonly image: string;
  private readonly memory: string;
  private readonly cpus: string;
  private readonly pidsLimit: number;
  private readonly tmpfsSizeMb: number;
  private readonly dockerBinary: string;
  private readonly pullPolicy: 'missing' | 'never' | 'always';
  private readonly reuseHostModules: boolean;
  private readonly cacheVolume: string | undefined;
  private readonly user: string;
  private readonly installTimeoutMs: number;
  private readonly execDocker: DockerCommandRunner;

  constructor(options: DockerSandboxOptions = {}) {
    this.image = options.image ?? DEFAULT_DOCKER_IMAGE;
    this.memory = options.memory ?? DEFAULT_DOCKER_MEMORY;
    this.cpus = options.cpus ?? DEFAULT_DOCKER_CPUS;
    this.pidsLimit = Math.max(32, options.pidsLimit ?? DEFAULT_DOCKER_PIDS_LIMIT);
    this.tmpfsSizeMb = Math.max(32, options.tmpfsSizeMb ?? DEFAULT_DOCKER_TMPFS_MB);
    this.dockerBinary = options.dockerBinary ?? 'docker';
    this.pullPolicy = options.pullPolicy ?? 'missing';
    this.reuseHostModules = options.reuseHostModules ?? false;
    this.cacheVolume = options.cacheVolume;
    this.user = options.user ?? defaultContainerUser();
    this.installTimeoutMs = options.installTimeoutMs ?? 300_000;
    this.execDocker = options.execDocker ?? createDefaultDockerRunner(this.dockerBinary);
  }

  private async ensureDockerAndImage(signal: AbortSignal | undefined): Promise<void> {
    const available = await isDockerAvailable(this.dockerBinary, this.execDocker);
    if (!available) {
      throw new Error(
        `Linux-container Docker daemon is not reachable via "${this.dockerBinary} info". Start Docker with Linux containers enabled (or run with --sandbox local for trusted branches).`,
      );
    }

    if (this.pullPolicy === 'never') {
      const inspect = await this.execDocker(['image', 'inspect', this.image], {
        timeoutMs: 15_000,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (inspect.exitCode !== 0) {
        throw new Error(
          `Docker image "${this.image}" is not present locally and pullPolicy is "never". Pull it with \`docker pull ${this.image}\`.`,
        );
      }
      return;
    }

    let needPull = this.pullPolicy === 'always';
    if (!needPull) {
      const inspect = await this.execDocker(['image', 'inspect', this.image], {
        timeoutMs: 15_000,
        ...(signal !== undefined ? { signal } : {}),
      });
      needPull = inspect.exitCode !== 0;
    }

    if (needPull) {
      const pull = await this.execDocker(['pull', this.image], {
        timeoutMs: 300_000,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (pull.aborted) throwIfAborted(signal);
      if (pull.exitCode !== 0) {
        throw new Error(
          `Failed to pull Docker image "${this.image}" (exit ${String(pull.exitCode)}): ${pull.stderr.slice(0, 400)}`,
        );
      }
    }
  }

  private async forceRemoveContainer(containerName: string): Promise<void> {
    await this.execDocker(['rm', '-f', containerName], { timeoutMs: 15_000 }).catch(
      () => undefined,
    );
  }

  async prepare(req: PrepareWorktreesRequest): Promise<PreparedRevisions> {
    throwIfAborted(req.signal);
    await this.ensureDockerAndImage(req.signal);

    const repoRoot = path.resolve(req.repoRoot);
    const runId = `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = req.tempBaseDir
      ? path.resolve(req.tempBaseDir)
      : path.join(os.tmpdir(), DOCKER_RUNS_DIR_NAME);
    const tempRunDir = path.join(tempBase, runId);
    const baseWorktreeDir = path.join(tempRunDir, 'base');
    const headWorktreeDir = path.join(tempRunDir, 'head');
    const relPkg = trimSlashes(req.packageRelativeDir);

    const state: DockerSandboxState = {
      backend: 'docker',
      image: this.image,
      baseWorktreeDir,
      headWorktreeDir,
      tempRunDir,
      volumes: { base: baseWorktreeDir, head: headWorktreeDir },
    };

    await DockerSandboxBackend.sweepStaleRuns(tempBase, this.dockerBinary, this.execDocker);
    await fs.mkdir(tempRunDir, { recursive: true });
    await fs.writeFile(
      path.join(tempRunDir, OWNER_FILE),
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), repoRoot }),
      'utf8',
    );

    try {
      await runGit(repoRoot, ['worktree', 'add', '--detach', baseWorktreeDir, req.baseSha], {
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      });
      await runGit(repoRoot, ['worktree', 'add', '--detach', headWorktreeDir, req.headSha], {
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      });

      // Pre-create ephemeral mountpoint dirs inside each worktree before mounting /workspace :ro.
      for (const wt of [baseWorktreeDir, headWorktreeDir]) {
        const pkgDir = relPkg ? path.join(wt, relPkg) : wt;
        await fs.mkdir(path.join(pkgDir, EPHEMERAL_TEST_DIR), { recursive: true });
      }

      const lockfiles = await Promise.all(
        LOCKFILES.map(async ({ file }) =>
          (await pathExists(path.join(headWorktreeDir, file))) ? file : null,
        ),
      );
      const headLockfiles = new Set(lockfiles.filter((f): f is string => f !== null));
      const detected = findLockfile((name) => headLockfiles.has(name));
      const pm: PackageManager = detected?.pm ?? 'unknown';

      let lockfileChanged = false;
      let callerLockfileHash: string | null = null;
      let baseLockfileHash: string | null = null;
      let headLockfileHash: string | null = null;
      if (detected) {
        [callerLockfileHash, baseLockfileHash, headLockfileHash] = await Promise.all([
          hashFileIfExists(path.join(repoRoot, detected.file)),
          hashFileIfExists(path.join(baseWorktreeDir, detected.file)),
          hashFileIfExists(path.join(headWorktreeDir, detected.file)),
        ]);
        lockfileChanged = baseLockfileHash !== headLockfileHash;
      }

      const changedDirs = (req.changedPackageDirs ?? []).map(trimSlashes);
      const crossPackageWorkspaceChange =
        changedDirs.some((d) => d !== relPkg) && (await isWorkspaceRepo(headWorktreeDir));

      const callerRootNm = path.join(repoRoot, 'node_modules');
      const canReuseHostModules =
        this.reuseHostModules &&
        process.platform === 'linux' &&
        shouldUseFastNodeModulesLink({
          cleanInstall: req.cleanInstall ?? false,
          callerHasNodeModules: await pathExists(callerRootNm),
          callerLockfileHash,
          baseLockfileHash,
          headLockfileHash,
          hasLockfile: detected !== undefined,
          crossPackageWorkspaceChange,
        });

      let installStrategy: InstallStrategy;
      if (canReuseHostModules) {
        installStrategy = 'linked-node-modules';
        state.reuseHostModules = true;
      } else {
        const allowUnfrozen = req.allowUnfrozenInstall ?? true;
        const allowInstallScripts = req.allowInstallScripts ?? false;
        const installOne = async (side: Revision, wt: string): Promise<void> => {
          const containerName = safeDockerName(`jittest-install-${runId}-${side}`);
          const args = buildDockerInstallArgs({
            containerName,
            runId,
            image: this.image,
            user: this.user,
            memory: this.memory,
            cpus: this.cpus,
            worktreeHostDir: wt,
            packageManager: pm,
            allowInstallScripts,
            allowUnfrozen,
            ...(this.cacheVolume !== undefined ? { cacheVolume: this.cacheVolume } : {}),
          });
          const res = await this.execDocker(args, {
            timeoutMs: this.installTimeoutMs,
            ...(req.signal !== undefined ? { signal: req.signal } : {}),
          });
          if (res.timedOut || res.aborted) {
            await this.forceRemoveContainer(containerName);
            throwIfAborted(req.signal);
            throw new Error(
              `Container dependency install timed out after ${this.installTimeoutMs}ms (${side}).`,
            );
          }
          if (res.exitCode !== 0) {
            throw new Error(
              `Container dependency install failed for ${side} (exit ${String(res.exitCode)}): ${(res.stderr || res.stdout).slice(0, 600)}`,
            );
          }
        };

        await installOne('base', baseWorktreeDir);
        await installOne('head', headWorktreeDir);
        // Pre-create `.vite-temp` mountpoints so Vite can bundle TS/ESM configs into a tmpfs
        // while `/workspace` and `/workspace/node_modules` remain mounted read-only.
        for (const wt of [baseWorktreeDir, headWorktreeDir]) {
          if (await pathExists(path.join(wt, 'node_modules'))) {
            await fs.mkdir(path.join(wt, 'node_modules', '.vite-temp'), { recursive: true });
          }
          if (relPkg && (await pathExists(path.join(wt, relPkg, 'node_modules')))) {
            await fs.mkdir(path.join(wt, relPkg, 'node_modules', '.vite-temp'), {
              recursive: true,
            });
          }
        }
        installStrategy = 'frozen-install';
      }
      throwIfAborted(req.signal);

      const [baseConfig, headConfig] = await Promise.all([
        findNearestVitestConfig(baseWorktreeDir, relPkg, req.vitestConfigPath),
        findNearestVitestConfig(headWorktreeDir, relPkg, req.vitestConfigPath),
      ]);

      const isolation: SandboxIsolation = { ...DEFAULT_DOCKER_ISOLATION, ...req.isolation };
      return {
        runId,
        repoRoot,
        baseSha: req.baseSha,
        headSha: req.headSha,
        packageRelativeDir: relPkg,
        packageManager: pm,
        vitestConfigPath: {
          ...(baseConfig !== undefined ? { base: baseConfig } : {}),
          ...(headConfig !== undefined ? { head: headConfig } : {}),
        },
        lockfileChanged,
        installStrategy,
        isolation,
        backendState: state,
      };
    } catch (err) {
      await this.cleanupState(repoRoot, state, runId);
      throw err;
    }
  }

  async runCandidate(req: RunCandidateRequest): Promise<RevisionExecutionReceipt> {
    throwIfAborted(req.signal);
    const state = dockerState(req.prepared);
    const revision: Revision = req.revision;
    const worktreeDir = revision === 'base' ? state.baseWorktreeDir : state.headWorktreeDir;
    const sha = revision === 'base' ? req.prepared.baseSha : req.prepared.headSha;
    const relPkg = req.prepared.packageRelativeDir;
    const hostPkgDir = relPkg ? path.join(worktreeDir, relPkg) : worktreeDir;

    const runStem = `${toSafeCandidateId(req.candidateId)}-r${req.runIndex}-${crypto.randomBytes(3).toString('hex')}`;
    const stableStem = `${toSafeCandidateId(req.candidateId)}-r${req.runIndex}`;
    const ephemeralHostDir = path.join(state.tempRunDir, 'ephemeral', `${revision}-${runStem}`);
    const reportOutHostDir = path.join(state.tempRunDir, 'out', `${revision}-${runStem}`);
    await Promise.all([
      fs.mkdir(ephemeralHostDir, { recursive: true }),
      fs.mkdir(reportOutHostDir, { recursive: true }),
    ]);

    // Ensure non-root container user can write report outputs when running on root Linux CI hosts.
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      await Promise.all([
        fs.chmod(ephemeralHostDir, 0o777).catch(() => undefined),
        fs.chmod(reportOutHostDir, 0o777).catch(() => undefined),
      ]);
    }

    const pkgContainerDir = relPkg
      ? path.posix.join(CONTAINER_WORKSPACE, toPosix(relPkg))
      : CONTAINER_WORKSPACE;
    const ephemeralContainerDir = path.posix.join(pkgContainerDir, EPHEMERAL_TEST_DIR);

    const candidateTestContainerPath = path.posix.join(ephemeralContainerDir, `${runStem}.test.ts`);
    const networkGuardContainerPath = path.posix.join(
      ephemeralContainerDir,
      `${runStem}.guard.mjs`,
    );
    const reporterContainerPath = path.posix.join(ephemeralContainerDir, `${runStem}.reporter.mjs`);
    const overlayContainerPath = path.posix.join(
      ephemeralContainerDir,
      `${runStem}.vitest.overlay.mts`,
    );
    const reportOutContainerPath = path.posix.join(CONTAINER_OUT_DIR, 'report.json');
    const jsonReportOutContainerPath = path.posix.join(CONTAINER_OUT_DIR, 'vitest.json');

    const candidateTestHostPath = path.join(ephemeralHostDir, `${runStem}.test.ts`);
    const networkGuardHostPath = path.join(ephemeralHostDir, `${runStem}.guard.mjs`);
    const reporterHostPath = path.join(ephemeralHostDir, `${runStem}.reporter.mjs`);
    const overlayHostPath = path.join(ephemeralHostDir, `${runStem}.vitest.overlay.mts`);
    const reportOutHostPath = path.join(reportOutHostDir, 'report.json');
    const jsonReportOutHostPath = path.join(reportOutHostDir, 'vitest.json');

    const testTimeoutMs = req.testTimeoutMs ?? 10_000;
    const processTimeoutMs = req.processTimeoutMs ?? 30_000;
    const { isolation } = req.prepared;
    const containerName = safeDockerName(`jittest-${req.prepared.runId}-${revision}-${runStem}`);

    try {
      const configRel = req.prepared.vitestConfigPath[revision];
      const targetConfigContainerPath = configRel
        ? path.posix.join(CONTAINER_WORKSPACE, toPosix(configRel))
        : undefined;

      await Promise.all([
        fs.writeFile(candidateTestHostPath, req.candidateCode, 'utf8'),
        fs.writeFile(
          networkGuardHostPath,
          generateNetworkGuardSetupSource({ allowLoopback: isolation.network !== 'none' }),
          'utf8',
        ),
        fs.writeFile(reporterHostPath, generateStructuredReporterSource(), 'utf8'),
        fs.writeFile(
          overlayHostPath,
          generateVitestOverlayConfigSource({
            ...(targetConfigContainerPath !== undefined
              ? { targetVitestConfigAbsPath: targetConfigContainerPath }
              : {}),
            candidateTestAbsPath: candidateTestContainerPath,
            networkGuardAbsPath: networkGuardContainerPath,
            reporterAbsPath: reporterContainerPath,
            reporterOutputAbsPath: reportOutContainerPath,
            jsonReportOutputAbsPath: jsonReportOutContainerPath,
            packageRootAbsPath: pkgContainerDir,
            worktreeRootAbsPath: CONTAINER_WORKSPACE,
            callerRepoRootAbsPath: CONTAINER_WORKSPACE,
            testTimeoutMs,
          }),
          'utf8',
        ),
      ]);

      const baseClassification = {
        revision,
        sha,
        runIndex: req.runIndex,
        candidateCode: req.candidateCode,
        candidateFileHint: `${EPHEMERAL_TEST_DIR}/${stableStem}.test.ts`,
        strictFs: isolation.fsWrite === 'ephemeral-only',
        pathRedactions: [
          { path: CONTAINER_WORKSPACE, placeholder: '<worktree>' },
          { path: CONTAINER_OUT_DIR, placeholder: '<run>' },
          { path: runStem, placeholder: stableStem },
        ],
      };

      const vitestRel = await resolveVitestRelPath(
        hostPkgDir,
        worktreeDir,
        state.reuseHostModules ? req.prepared.repoRoot : undefined,
      );
      if (!vitestRel) {
        return classifyVitestExecution({
          ...baseClassification,
          exitCode: 1,
          timedOut: false,
          durationMs: 0,
          stdout: '',
          stderr: `Could not locate vitest/vitest.mjs inside container workspace for "${relPkg || '.'}".`,
          report: null,
        });
      }

      const extraRoMounts: [string, string][] = [];
      if (state.reuseHostModules) {
        extraRoMounts.push([
          path.join(req.prepared.repoRoot, 'node_modules'),
          `${CONTAINER_WORKSPACE}/node_modules`,
        ]);
        if (relPkg) {
          const pkgNm = path.join(req.prepared.repoRoot, relPkg, 'node_modules');
          if (await pathExists(pkgNm)) {
            extraRoMounts.push([pkgNm, `${pkgContainerDir}/node_modules`]);
          }
        }
      }

      const extraTmpfsMounts: string[] = [];
      if (await pathExists(path.join(worktreeDir, 'node_modules', '.vite-temp'))) {
        extraTmpfsMounts.push(`${CONTAINER_WORKSPACE}/node_modules/.vite-temp`);
      }
      if (
        relPkg &&
        (await pathExists(path.join(worktreeDir, relPkg, 'node_modules', '.vite-temp')))
      ) {
        extraTmpfsMounts.push(`${pkgContainerDir}/node_modules/.vite-temp`);
      }

      const dockerArgs = buildDockerRunArgs({
        containerName,
        runId: req.prepared.runId,
        image: state.image,
        user: this.user,
        memory: this.memory,
        cpus: this.cpus,
        pidsLimit: this.pidsLimit,
        tmpfsSizeMb: this.tmpfsSizeMb,
        worktreeHostDir: worktreeDir,
        ephemeralHostDir,
        ephemeralContainerDir,
        reportOutHostDir,
        pkgContainerDir,
        vitestContainerEntrypoint: path.posix.join(CONTAINER_WORKSPACE, vitestRel),
        overlayContainerPath,
        candidateRelPath: `${EPHEMERAL_TEST_DIR}/${runStem}.test.ts`,
        ...(extraRoMounts.length > 0 ? { extraRoMounts } : {}),
        ...(extraTmpfsMounts.length > 0 ? { extraTmpfsMounts } : {}),
      });

      const runRes = await this.execDocker(dockerArgs, {
        timeoutMs: processTimeoutMs,
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
      });

      if (runRes.timedOut || runRes.aborted) {
        await this.forceRemoveContainer(containerName);
        if (runRes.aborted) throwIfAborted(req.signal);
      }

      const readJson = async (file: string): Promise<unknown> => {
        try {
          return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
        } catch {
          return undefined;
        }
      };
      const [structuredRaw, jsonRaw] = await Promise.all([
        readJson(reportOutHostPath),
        readJson(jsonReportOutHostPath),
      ]);

      return classifyVitestExecution({
        ...baseClassification,
        exitCode: runRes.exitCode,
        timedOut: runRes.timedOut,
        durationMs: runRes.durationMs,
        stdout: runRes.stdout,
        stderr: runRes.stderr,
        report: isVitestJsonReport(jsonRaw) ? jsonRaw : null,
        structured: isStructuredVitestReport(structuredRaw) ? structuredRaw : null,
      });
    } finally {
      await Promise.all([
        fs.rm(ephemeralHostDir, { recursive: true, force: true }).catch(() => undefined),
        fs.rm(reportOutHostDir, { recursive: true, force: true }).catch(() => undefined),
      ]);
    }
  }

  async cleanup(prepared: PreparedRevisions): Promise<void> {
    await this.cleanupState(prepared.repoRoot, dockerState(prepared), prepared.runId);
  }

  private async cleanupState(
    repoRoot: string,
    state: DockerSandboxState,
    runId: string,
  ): Promise<void> {
    // Force-remove any lingering containers belonging to this run.
    const ps = await this.execDocker(['ps', '-aq', '--filter', `label=jittest.runId=${runId}`], {
      timeoutMs: 10_000,
    }).catch(() => undefined);
    const ids = ps?.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (ids && ids.length > 0) {
      await this.execDocker(['rm', '-f', ...ids], { timeoutMs: 15_000 }).catch(() => undefined);
    }

    for (const wt of [state.baseWorktreeDir, state.headWorktreeDir]) {
      if (await pathExists(wt)) {
        await runGit(repoRoot, ['worktree', 'remove', '--force', wt]).catch(() => undefined);
      }
    }
    await runGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
    await fs.rm(state.tempRunDir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Removes orphaned jittest containers from dead processes and sweeps stale host run dirs. */
  static async sweepStaleRuns(
    tempBase: string,
    dockerBinary = 'docker',
    execDocker?: DockerCommandRunner,
  ): Promise<string[]> {
    const runner = execDocker ?? createDefaultDockerRunner(dockerBinary);
    try {
      const ps = await runner(
        [
          'ps',
          '-a',
          '--filter',
          'label=jittest.managed=true',
          '--format',
          '{{.ID}} {{.Label "jittest.pid"}}',
        ],
        { timeoutMs: 10_000 },
      );
      if (ps.exitCode === 0) {
        const staleIds: string[] = [];
        for (const line of ps.stdout.split(/\r?\n/)) {
          const [id, pidStr] = line.trim().split(/\s+/);
          if (!id || !pidStr) continue;
          const pid = Number.parseInt(pidStr, 10);
          if (!Number.isFinite(pid) || pid === process.pid) continue;
          let alive = false;
          try {
            process.kill(pid, 0);
            alive = true;
          } catch (err) {
            alive = (err as NodeJS.ErrnoException).code === 'EPERM';
          }
          if (!alive) staleIds.push(id);
        }
        if (staleIds.length > 0) {
          await runner(['rm', '-f', ...staleIds], { timeoutMs: 15_000 }).catch(() => undefined);
        }
      }
    } catch {
      // Best-effort container sweep
    }
    return LocalWorktreeBackend.sweepStaleRuns(tempBase);
  }
}
