import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  EPHEMERAL_TEST_DIR,
  throwIfAborted,
  toPosix,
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
import { pathExists, spawnWithTimeout } from '@jittest-ts/platform';
import {
  candidateFileHint,
  candidateRunStems,
  readVitestReports,
  stagedFileNames,
  writeStagedFiles,
} from './candidate-staging.js';
import { shouldUseFastNodeModulesLink } from './local-worktree-backend.js';
import { generateVitestOverlayConfigSource } from './overlay-config.js';
import { classifyVitestExecution } from './vitest-classifier.js';
import {
  addRevisionWorktrees,
  createRunDirectory,
  detectLockfileFacts,
  findVitestEntrypoint,
  isProcessAlive,
  removeRunDirectory,
  resolveRevisionVitestConfigs,
  sweepStaleRunDirectories,
  type RunDirectoryLayout,
} from './worktree-session.js';

export const DEFAULT_DOCKER_IMAGE = 'node:22-bookworm-slim';
export const DEFAULT_DOCKER_MEMORY = '2g';
export const DEFAULT_DOCKER_CPUS = '2';
export const DEFAULT_DOCKER_PIDS_LIMIT = 256;
export const DEFAULT_DOCKER_TMPFS_MB = 256;
/** Containers from other hosts sharing a daemon are only swept after this long (B23). */
export const FOREIGN_CONTAINER_SWEEP_AGE_MS = 6 * 60 * 60 * 1000;

export const DEFAULT_DOCKER_ISOLATION: Readonly<SandboxIsolation> = Object.freeze({
  network: 'none',
  fsWrite: 'ephemeral-only',
});

/**
 * Error codes that, inside the container, can only come from the sandbox itself: the read-only
 * workspace mount (`EROFS`) and `--network=none` (`ENETUNREACH`, `EAI_AGAIN`). The classifier
 * maps them to `SANDBOX_VIOLATION` so isolation can never masquerade as a head regression (B20).
 */
export const DOCKER_SANDBOX_ERROR_CODES: readonly string[] = Object.freeze([
  'EROFS',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/**
 * Repository files through which a PR could redirect registries or execute code during
 * install even with `--ignore-scripts` (pnpm hooks, yarn berry `yarnPath`/plugins). Head's
 * copies are replaced with base's before an untrusted install (S7, ADR-012).
 */
export const PACKAGE_MANAGER_CONFIG_PATHS: readonly string[] = Object.freeze([
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  '.yarn/releases',
  '.yarn/plugins',
]);

const DOCKER_RUNS_DIR_NAME = 'jittest-ts-docker-runs';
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
  /**
   * Optional Docker volume mounted at `/jittest-cache` for package-manager caching. Only the
   * trusted **base** install writes to it; head installs use a per-run cache so an untrusted PR
   * can never poison the shared cache (S7).
   */
  cacheVolume?: string;
  /** Non-root container user (`uid:gid`); defaults to current non-root UID:GID or `1000:1000`. */
  user?: string;
  /** Timeout in ms for containerized dependency installation (default 300_000). */
  installTimeoutMs?: number;
  /** Injectable Docker command runner for deterministic unit tests. */
  execDocker?: DockerCommandRunner;
}

/** Stable identity of this host for container labels; sweeps never touch other hosts' runs. */
export function dockerHostLabel(): string {
  return os.hostname() || 'unknown-host';
}

function managedLabels(runId: string): string[] {
  return [
    '--label',
    'jittest.managed=true',
    '--label',
    `jittest.runId=${runId}`,
    '--label',
    `jittest.pid=${process.pid}`,
    '--label',
    `jittest.host=${dockerHostLabel()}`,
    '--label',
    `jittest.createdAt=${Date.now()}`,
  ];
}

/**
 * Formats one `--mount` field list. Docker parses `--mount` as CSV, so any field containing a
 * comma or quote is CSV-quoted; unlike `-v src:dst:mode`, host paths containing `:` (Windows
 * drive letters) or `,` are unambiguous (S12).
 */
export function bindMountArg(source: string, target: string, readonly: boolean): string {
  const field = (kv: string): string => (/[",]/.test(kv) ? `"${kv.replaceAll('"', '""')}"` : kv);
  return [
    'type=bind',
    field(`source=${source}`),
    field(`target=${target}`),
    ...(readonly ? ['readonly'] : []),
  ].join(',');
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
    ...managedLabels(spec.runId),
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
    '--mount',
    bindMountArg(spec.worktreeHostDir, CONTAINER_WORKSPACE, true),
  ];

  for (const [hostPath, containerPath] of spec.extraRoMounts ?? []) {
    args.push('--mount', bindMountArg(hostPath, containerPath, true));
  }

  args.push(
    '--mount',
    bindMountArg(spec.ephemeralHostDir, spec.ephemeralContainerDir, false),
    '--mount',
    bindMountArg(spec.reportOutHostDir, CONTAINER_OUT_DIR, false),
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
  /** `true` honors the lockfile exactly; `false` is the recorded unfrozen fallback (B19). */
  frozen: boolean;
  /** Yarn >= 2 (berry) uses different flags and executes `yarnPath` (B31). */
  yarnBerry?: boolean;
  cacheVolume?: string;
}

/** Shell command for one install attempt; pure so every flag combination is unit-testable. */
export function buildInstallCommand(spec: DockerInstallArgSpec): string {
  const noScripts = !spec.allowInstallScripts;
  const cacheRoot = spec.cacheVolume ? '/jittest-cache' : '/tmp/jittest-cache';
  const ensure = (bin: string): string =>
    `mkdir -p /tmp/bin && export PATH="/tmp/bin:$PATH" && (command -v ${bin} >/dev/null 2>&1 || corepack enable --install-directory /tmp/bin)`;

  if (spec.packageManager === 'pnpm') {
    const flags = [
      spec.frozen ? '--frozen-lockfile' : '--no-frozen-lockfile',
      '--prefer-offline',
      ...(noScripts ? ['--ignore-scripts', '--ignore-pnpmfile'] : []),
      `--store-dir "${cacheRoot}/pnpm-store"`,
    ];
    return `${ensure('pnpm')} && pnpm install ${flags.join(' ')}`;
  }
  if (spec.packageManager === 'yarn') {
    if (spec.yarnBerry) {
      const flags = [
        spec.frozen ? '--immutable' : '--no-immutable',
        ...(noScripts ? ['--mode=skip-build'] : []),
      ];
      return `${ensure('yarn')} && yarn install ${flags.join(' ')}`;
    }
    const flags = [
      ...(spec.frozen ? ['--frozen-lockfile'] : []),
      ...(noScripts ? ['--ignore-scripts'] : []),
      `--cache-folder "${cacheRoot}/yarn-cache"`,
    ];
    return `${ensure('yarn')} && yarn install ${flags.join(' ')}`;
  }
  const npmFlags = [...(noScripts ? ['--ignore-scripts'] : []), `--cache "${cacheRoot}/npm-cache"`];
  return spec.frozen
    ? `npm ci ${npmFlags.join(' ')}`
    : `npm install --no-audit --no-fund ${npmFlags.join(' ')}`;
}

/**
 * Pure builder for containerized dependency installation (`prepare()`). Lifecycle scripts,
 * pnpm hooks, and yarn builds are disabled by default; the network is the default bridge
 * because registries must be reachable (see ADR-012 for the residual risk).
 */
export function buildDockerInstallArgs(spec: DockerInstallArgSpec): string[] {
  const noScripts = !spec.allowInstallScripts;
  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '--name',
    spec.containerName,
    ...managedLabels(spec.runId),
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
    ...(noScripts ? ['-e', 'npm_config_ignore_scripts=true', '-e', 'YARN_ENABLE_SCRIPTS=0'] : []),
    '-e',
    'YARN_ENABLE_TELEMETRY=0',
    '--mount',
    bindMountArg(spec.worktreeHostDir, CONTAINER_WORKSPACE, false),
  ];

  if (spec.cacheVolume) {
    args.push('--mount', `type=volume,source=${spec.cacheVolume},target=/jittest-cache`);
  }

  args.push('-w', CONTAINER_WORKSPACE, spec.image, 'sh', '-c', buildInstallCommand(spec));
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

/**
 * When the host runs as root, worktrees are root-owned (`0755`) and the non-root container user
 * cannot install into them; returns the `uid:gid` to `chown` them to, or `null` (B21).
 */
export function worktreeChownTarget(
  hostUid: number | undefined,
  containerUser: string,
): { uid: number; gid: number } | null {
  if (hostUid !== 0) return null;
  const match = /^(\d+):(\d+)$/.exec(containerUser.trim());
  if (!match) return null;
  const uid = Number(match[1]);
  const gid = Number(match[2]);
  return uid === 0 ? null : { uid, gid };
}

async function chownRecursive(target: string, uid: number, gid: number): Promise<void> {
  await fs.lchown(target, uid, gid);
  const stat = await fs.lstat(target);
  if (!stat.isDirectory()) return;
  for (const entry of await fs.readdir(target)) {
    await chownRecursive(path.join(target, entry), uid, gid);
  }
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

/**
 * Replaces head's package-manager config with base's (or removes it when base has none) so an
 * untrusted PR cannot change registries, `yarnPath`, plugins, or pnpm hooks for its own install.
 * Returns the repo-relative paths that differed (recorded in receipts).
 */
export async function alignPackageManagerConfig(
  baseWorktreeDir: string,
  headWorktreeDir: string,
  paths: readonly string[] = PACKAGE_MANAGER_CONFIG_PATHS,
): Promise<string[]> {
  const replaced: string[] = [];
  for (const rel of paths) {
    const basePath = path.join(baseWorktreeDir, rel);
    const headPath = path.join(headWorktreeDir, rel);
    const [baseExists, headExists] = await Promise.all([
      pathExists(basePath),
      pathExists(headPath),
    ]);
    if (!baseExists && !headExists) continue;
    if (baseExists && headExists && (await sameContent(basePath, headPath))) continue;
    await fs.rm(headPath, { recursive: true, force: true });
    if (baseExists) {
      await fs.mkdir(path.dirname(headPath), { recursive: true });
      await fs.cp(basePath, headPath, { recursive: true });
    }
    replaced.push(rel);
  }
  return replaced;
}

async function sameContent(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([fs.stat(a), fs.stat(b)]);
  if (sa.isDirectory() !== sb.isDirectory()) return false;
  if (!sa.isDirectory()) {
    const [ca, cb] = await Promise.all([fs.readFile(a), fs.readFile(b)]);
    return ca.equals(cb);
  }
  const [ea, eb] = await Promise.all([fs.readdir(a), fs.readdir(b)]);
  if (ea.length !== eb.length) return false;
  const sortedB = [...eb].sort();
  const sortedA = [...ea].sort();
  for (let i = 0; i < sortedA.length; i += 1) {
    if (sortedA[i] !== sortedB[i]) return false;
    if (!(await sameContent(path.join(a, sortedA[i]!), path.join(b, sortedB[i]!)))) return false;
  }
  return true;
}

/** Yarn >= 2 is identified by `.yarnrc.yml` or a `packageManager: yarn@2+` field. */
export async function isYarnBerry(worktreeDir: string): Promise<boolean> {
  if (await pathExists(path.join(worktreeDir, '.yarnrc.yml'))) return true;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(worktreeDir, 'package.json'), 'utf8')) as {
      packageManager?: unknown;
    };
    const match =
      typeof pkg.packageManager === 'string' ? /^yarn@(\d+)/.exec(pkg.packageManager) : null;
    return match !== null && Number(match[1]) >= 2;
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
 * for untrusted PRs and CI environments (ADR-008, ADR-011, ADR-012).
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
    const sig = signal !== undefined ? { signal } : {};
    const present =
      (await this.execDocker(['image', 'inspect', this.image], { timeoutMs: 15_000, ...sig }))
        .exitCode === 0;

    if (this.pullPolicy === 'never') {
      if (!present) {
        throw new Error(
          `Docker image "${this.image}" is not present locally and pullPolicy is "never". Pull it with \`docker pull ${this.image}\`.`,
        );
      }
      return;
    }
    if (this.pullPolicy === 'always' || !present) {
      const pull = await this.execDocker(['pull', this.image], { timeoutMs: 300_000, ...sig });
      if (pull.aborted) throwIfAborted(signal);
      if (pull.exitCode !== 0) {
        throw new Error(
          `Failed to pull Docker image "${this.image}" (exit ${String(pull.exitCode)}): ${pull.stderr.slice(0, 400)}`,
        );
      }
    }
  }

  /**
   * Resolves the image to an immutable reference for receipts (S11): its registry digest when
   * known, else its local image ID, else the tag as given.
   */
  private async resolveImageReference(): Promise<string> {
    const inspect = async (format: string): Promise<string> => {
      const res = await this.execDocker(['image', 'inspect', '--format', format, this.image], {
        timeoutMs: 15_000,
      }).catch(() => undefined);
      return res?.exitCode === 0 ? res.stdout.trim() : '';
    };
    const digest = await inspect('{{index .RepoDigests 0}}');
    if (/@sha256:[0-9a-f]{64}$/.test(digest)) return digest;
    const id = await inspect('{{.Id}}');
    if (/^sha256:[0-9a-f]{64}$/.test(id)) return `${this.image} (image ${id})`;
    return this.image;
  }

  private async forceRemoveContainer(containerName: string): Promise<void> {
    await this.execDocker(['rm', '-f', containerName], { timeoutMs: 15_000 }).catch(
      () => undefined,
    );
  }

  /** One frozen install, then (only when allowed) one recorded unfrozen fallback (B19). */
  private async installRevision(
    side: Revision,
    worktreeDir: string,
    spec: Omit<DockerInstallArgSpec, 'containerName' | 'worktreeHostDir' | 'frozen'>,
    allowUnfrozen: boolean,
    signal: AbortSignal | undefined,
  ): Promise<'frozen-install' | 'unfrozen-install'> {
    const attempt = async (frozen: boolean): Promise<DockerCommandResult> => {
      const containerName = safeDockerName(
        `jittest-install-${spec.runId}-${side}-${frozen ? 'f' : 'u'}`,
      );
      const res = await this.execDocker(
        buildDockerInstallArgs({ ...spec, containerName, worktreeHostDir: worktreeDir, frozen }),
        { timeoutMs: this.installTimeoutMs, ...(signal !== undefined ? { signal } : {}) },
      );
      if (res.timedOut || res.aborted) {
        await this.forceRemoveContainer(containerName);
        throwIfAborted(signal);
        throw new Error(
          `Container dependency install timed out after ${this.installTimeoutMs}ms (${side}).`,
        );
      }
      return res;
    };

    const frozen = await attempt(true);
    if (frozen.exitCode === 0) return 'frozen-install';
    const describe = (r: DockerCommandResult): string =>
      `(exit ${String(r.exitCode)}): ${(r.stderr || r.stdout).slice(0, 600)}`;
    if (!allowUnfrozen) {
      throw new Error(`Container dependency install failed for ${side} ${describe(frozen)}`);
    }
    const unfrozen = await attempt(false);
    if (unfrozen.exitCode === 0) return 'unfrozen-install';
    throw new Error(
      `Container dependency install failed for ${side} (frozen ${describe(frozen)}; unfrozen ${describe(unfrozen)})`,
    );
  }

  async prepare(req: PrepareWorktreesRequest): Promise<PreparedRevisions> {
    throwIfAborted(req.signal);
    await this.ensureDockerAndImage(req.signal);
    const imageRef = await this.resolveImageReference();

    const repoRoot = path.resolve(req.repoRoot);
    const tempBase = req.tempBaseDir
      ? path.resolve(req.tempBaseDir)
      : path.join(os.tmpdir(), DOCKER_RUNS_DIR_NAME);
    const relPkg = trimSlashes(req.packageRelativeDir);

    await DockerSandboxBackend.sweepStaleRuns(tempBase, this.dockerBinary, this.execDocker);
    const layout = await createRunDirectory(tempBase, repoRoot);
    const state: DockerSandboxState = {
      backend: 'docker',
      image: this.image,
      baseWorktreeDir: layout.baseWorktreeDir,
      headWorktreeDir: layout.headWorktreeDir,
      tempRunDir: layout.tempRunDir,
      volumes: { base: layout.baseWorktreeDir, head: layout.headWorktreeDir },
    };

    try {
      await addRevisionWorktrees(
        repoRoot,
        layout,
        { base: req.baseSha, head: req.headSha },
        req.signal,
      );
      for (const wt of [layout.baseWorktreeDir, layout.headWorktreeDir]) {
        const pkgDir = relPkg ? path.join(wt, relPkg) : wt;
        await fs.mkdir(path.join(pkgDir, EPHEMERAL_TEST_DIR), { recursive: true });
      }

      const facts = await detectLockfileFacts(repoRoot, layout, relPkg, req.changedPackageDirs);
      const allowInstallScripts = req.allowInstallScripts ?? false;
      const allowUnfrozen = req.allowUnfrozenInstall ?? true;
      const canReuseHostModules =
        this.reuseHostModules &&
        process.platform === 'linux' &&
        shouldUseFastNodeModulesLink({
          cleanInstall: req.cleanInstall ?? false,
          callerHasNodeModules: await pathExists(path.join(repoRoot, 'node_modules')),
          callerLockfileHash: facts.callerLockfileHash,
          baseLockfileHash: facts.baseLockfileHash,
          headLockfileHash: facts.headLockfileHash,
          hasLockfile: facts.hasLockfile,
          crossPackageWorkspaceChange: facts.crossPackageWorkspaceChange,
        });

      let installStrategy: InstallStrategy;
      let packageManagerConfigFromBase: string[] = [];
      if (canReuseHostModules) {
        installStrategy = 'linked-node-modules';
        state.reuseHostModules = true;
      } else {
        installStrategy = await this.installBothRevisions(
          layout,
          facts.packageManager,
          { allowInstallScripts, allowUnfrozen },
          req.signal,
          (replaced) => {
            packageManagerConfigFromBase = replaced;
          },
        );
      }
      throwIfAborted(req.signal);

      const isolation: SandboxIsolation = { ...DEFAULT_DOCKER_ISOLATION, ...req.isolation };
      return {
        runId: layout.runId,
        repoRoot,
        baseSha: req.baseSha,
        headSha: req.headSha,
        packageRelativeDir: relPkg,
        packageManager: facts.packageManager,
        vitestConfigPath: await resolveRevisionVitestConfigs(layout, relPkg, req.vitestConfigPath),
        lockfileChanged: facts.lockfileChanged,
        installStrategy,
        isolation,
        backendState: state,
        environmentDetails: {
          image: imageRef,
          ...(installStrategy !== 'linked-node-modules'
            ? { allowInstallScripts, allowUnfrozenInstall: allowUnfrozen }
            : {}),
          ...(packageManagerConfigFromBase.length > 0 ? { packageManagerConfigFromBase } : {}),
        },
      };
    } catch (err) {
      await this.cleanupState(repoRoot, state, layout.runId, relPkg);
      throw err;
    }
  }

  private async installBothRevisions(
    layout: RunDirectoryLayout,
    pm: PackageManager,
    policy: { allowInstallScripts: boolean; allowUnfrozen: boolean },
    signal: AbortSignal | undefined,
    onConfigReplaced: (replaced: string[]) => void,
  ): Promise<InstallStrategy> {
    // Untrusted head installs use base's package-manager config (registries, yarnPath, hooks).
    if (!policy.allowInstallScripts) {
      onConfigReplaced(
        await alignPackageManagerConfig(layout.baseWorktreeDir, layout.headWorktreeDir),
      );
    }

    const chown = worktreeChownTarget(
      typeof process.getuid === 'function' ? process.getuid() : undefined,
      this.user,
    );
    if (chown) {
      await Promise.all(
        [layout.baseWorktreeDir, layout.headWorktreeDir].map((wt) =>
          chownRecursive(wt, chown.uid, chown.gid),
        ),
      );
    }

    const [baseBerry, headBerry] = await Promise.all([
      isYarnBerry(layout.baseWorktreeDir),
      isYarnBerry(layout.headWorktreeDir),
    ]);
    const common = {
      runId: layout.runId,
      image: this.image,
      user: this.user,
      memory: this.memory,
      cpus: this.cpus,
      packageManager: pm,
      allowInstallScripts: policy.allowInstallScripts,
    };
    // Base is trusted and may warm the shared cache; head always gets a private per-run cache.
    const results = await Promise.all([
      this.installRevision(
        'base',
        layout.baseWorktreeDir,
        {
          ...common,
          yarnBerry: baseBerry,
          ...(this.cacheVolume !== undefined ? { cacheVolume: this.cacheVolume } : {}),
        },
        policy.allowUnfrozen,
        signal,
      ),
      this.installRevision(
        'head',
        layout.headWorktreeDir,
        { ...common, yarnBerry: headBerry },
        policy.allowUnfrozen,
        signal,
      ),
    ]);
    return results.includes('unfrozen-install') ? 'unfrozen-install' : 'frozen-install';
  }

  async runCandidate(req: RunCandidateRequest): Promise<RevisionExecutionReceipt> {
    throwIfAborted(req.signal);
    const state = dockerState(req.prepared);
    const revision: Revision = req.revision;
    const worktreeDir = revision === 'base' ? state.baseWorktreeDir : state.headWorktreeDir;
    const sha = revision === 'base' ? req.prepared.baseSha : req.prepared.headSha;
    const relPkg = req.prepared.packageRelativeDir;
    const hostPkgDir = relPkg ? path.join(worktreeDir, relPkg) : worktreeDir;

    const { runStem, stableStem } = candidateRunStems(req.candidateId, req.runIndex);
    const names = stagedFileNames(runStem);
    const ephemeralHostDir = path.join(state.tempRunDir, 'ephemeral', `${revision}-${runStem}`);
    const reportOutHostDir = path.join(state.tempRunDir, 'out', `${revision}-${runStem}`);
    // An empty `node_modules` beside the overlay makes Vite bundle configs into this writable
    // mount (its nearest `node_modules/.vite-temp`) instead of the read-only workspace.
    await Promise.all([
      fs.mkdir(path.join(ephemeralHostDir, 'node_modules'), { recursive: true }),
      fs.mkdir(reportOutHostDir, { recursive: true }),
    ]);

    // Ensure non-root container user can write report outputs when running on root Linux CI hosts.
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      await Promise.all(
        [ephemeralHostDir, path.join(ephemeralHostDir, 'node_modules'), reportOutHostDir].map((d) =>
          fs.chmod(d, 0o777).catch(() => undefined),
        ),
      );
    }

    const pkgContainerDir = relPkg
      ? path.posix.join(CONTAINER_WORKSPACE, toPosix(relPkg))
      : CONTAINER_WORKSPACE;
    const ephemeralContainerDir = path.posix.join(pkgContainerDir, EPHEMERAL_TEST_DIR);
    const inContainer = (name: string): string => path.posix.join(ephemeralContainerDir, name);

    const testTimeoutMs = req.testTimeoutMs ?? 10_000;
    const processTimeoutMs = req.processTimeoutMs ?? 30_000;
    const { isolation } = req.prepared;
    const containerName = safeDockerName(`jittest-${req.prepared.runId}-${revision}-${runStem}`);

    try {
      const configRel = req.prepared.vitestConfigPath[revision];
      const targetConfigContainerPath = configRel
        ? path.posix.join(CONTAINER_WORKSPACE, toPosix(configRel))
        : undefined;

      await writeStagedFiles(ephemeralHostDir, names, {
        candidateCode: req.candidateCode,
        allowLoopback: isolation.network !== 'none',
        overlaySource: generateVitestOverlayConfigSource({
          ...(targetConfigContainerPath !== undefined
            ? { targetVitestConfigAbsPath: targetConfigContainerPath }
            : {}),
          candidateTestAbsPath: inContainer(names.test),
          networkGuardAbsPath: inContainer(names.guard),
          reporterAbsPath: inContainer(names.reporter),
          reporterOutputAbsPath: path.posix.join(CONTAINER_OUT_DIR, 'report.json'),
          jsonReportOutputAbsPath: path.posix.join(CONTAINER_OUT_DIR, 'vitest.json'),
          packageRootAbsPath: pkgContainerDir,
          worktreeRootAbsPath: CONTAINER_WORKSPACE,
          callerRepoRootAbsPath: CONTAINER_WORKSPACE,
          testTimeoutMs,
        }),
      });

      const baseClassification = {
        revision,
        sha,
        runIndex: req.runIndex,
        candidateCode: req.candidateCode,
        candidateFileHint: candidateFileHint(stableStem),
        sandboxErrorCodes: DOCKER_SANDBOX_ERROR_CODES,
        pathRedactions: [
          { path: CONTAINER_WORKSPACE, placeholder: '<worktree>' },
          { path: CONTAINER_OUT_DIR, placeholder: '<run>' },
          { path: runStem, placeholder: stableStem },
        ],
      };

      // With reused host modules, Vitest lives in the caller's tree mounted at /workspace.
      const searchRoot = state.reuseHostModules ? req.prepared.repoRoot : worktreeDir;
      const vitestHostPath = await findVitestEntrypoint(
        state.reuseHostModules ? path.join(req.prepared.repoRoot, relPkg) : hostPkgDir,
        searchRoot,
      );
      if (!vitestHostPath) {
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
      const vitestRel = toPosix(path.relative(searchRoot, vitestHostPath));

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

      const runRes = await this.execDocker(
        buildDockerRunArgs({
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
          overlayContainerPath: inContainer(names.overlay),
          candidateRelPath: `${EPHEMERAL_TEST_DIR}/${names.test}`,
          ...(extraRoMounts.length > 0 ? { extraRoMounts } : {}),
        }),
        {
          timeoutMs: processTimeoutMs,
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        },
      );

      if (runRes.timedOut || runRes.aborted) {
        await this.forceRemoveContainer(containerName);
        if (runRes.aborted) throwIfAborted(req.signal);
      }

      return classifyVitestExecution({
        ...baseClassification,
        exitCode: runRes.exitCode,
        timedOut: runRes.timedOut,
        durationMs: runRes.durationMs,
        stdout: runRes.stdout,
        stderr: runRes.stderr,
        ...(await readVitestReports(
          path.join(reportOutHostDir, 'report.json'),
          path.join(reportOutHostDir, 'vitest.json'),
        )),
      });
    } finally {
      await Promise.all([
        fs.rm(ephemeralHostDir, { recursive: true, force: true }).catch(() => undefined),
        fs.rm(reportOutHostDir, { recursive: true, force: true }).catch(() => undefined),
      ]);
    }
  }

  async cleanup(prepared: PreparedRevisions): Promise<void> {
    await this.cleanupState(
      prepared.repoRoot,
      dockerState(prepared),
      prepared.runId,
      prepared.packageRelativeDir,
    );
  }

  private async cleanupState(
    repoRoot: string,
    state: DockerSandboxState,
    runId: string,
    packageRelativeDir: string,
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
    await removeRunDirectory(repoRoot, state, packageRelativeDir);
  }

  /**
   * Removes orphaned jittest containers and stale host run directories. A container is only
   * swept when it was started on **this host** by a process that is gone; containers labelled
   * with another host (a shared daemon) are left alone unless older than
   * `FOREIGN_CONTAINER_SWEEP_AGE_MS` (B23).
   */
  static async sweepStaleRuns(
    tempBase: string,
    dockerBinary = 'docker',
    execDocker?: DockerCommandRunner,
    now = Date.now(),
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
          '{{.ID}} {{.Label "jittest.pid"}} {{.Label "jittest.host"}} {{.Label "jittest.createdAt"}}',
        ],
        { timeoutMs: 10_000 },
      );
      if (ps.exitCode === 0) {
        const staleIds = selectStaleContainers(ps.stdout, dockerHostLabel(), now);
        if (staleIds.length > 0) {
          await runner(['rm', '-f', ...staleIds], { timeoutMs: 15_000 }).catch(() => undefined);
        }
      }
    } catch {
      // Best-effort container sweep
    }
    return sweepStaleRunDirectories(tempBase, now);
  }
}

/**
 * Pure selection of sweepable containers from `docker ps` lines formatted as
 * `<id> <pid> <host> <createdAtMs>` (missing labels render as `<no value>` or empty).
 */
export function selectStaleContainers(psOutput: string, hostLabel: string, now: number): string[] {
  const stale: string[] = [];
  for (const line of psOutput.split(/\r?\n/)) {
    const [id, pidStr, host, createdStr] = line.trim().split(/\s+/);
    if (!id) continue;
    const createdAt = Number(createdStr);
    const sameHost = host === hostLabel;
    if (!sameHost) {
      // Another host's (or a legacy unlabelled) container: only reap long-abandoned ones.
      if (Number.isFinite(createdAt) && now - createdAt > FOREIGN_CONTAINER_SWEEP_AGE_MS) {
        stale.push(id);
      }
      continue;
    }
    const pid = Number.parseInt(pidStr ?? '', 10);
    if (!Number.isFinite(pid) || pid === process.pid) continue;
    if (!isProcessAlive(pid)) stale.push(id);
  }
  return stale;
}
