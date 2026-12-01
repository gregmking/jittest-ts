import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_SANDBOX_ISOLATION,
  EPHEMERAL_TEST_DIR,
  LOCKFILES,
  VITEST_CONFIG_FILENAMES,
  findLockfile,
  throwIfAborted,
  toPosix,
  toSafeCandidateId,
  trimSlashes,
  type InstallStrategy,
  type LocalWorktreeState,
  type PackageManager,
  type PrepareWorktreesRequest,
  type PreparedRevisions,
  type Revision,
  type RevisionExecutionReceipt,
  type RunCandidateRequest,
  type SandboxBackend,
  type SandboxIsolation,
} from '@jittest-ts/core';
import {
  execErrorOutput,
  execPackageManager,
  findFirstExisting,
  linkDirectory,
  pathExists,
  runGit,
  spawnWithTimeout,
  unlinkIfSymlink,
} from '@jittest-ts/platform';
import { buildSanitizedEnv, generateNetworkGuardSetupSource } from './env-guard.js';
import { generateVitestOverlayConfigSource } from './overlay-config.js';
import {
  generateStructuredReporterSource,
  isStructuredVitestReport,
} from './structured-reporter.js';
import {
  classifyVitestExecution,
  isVitestJsonReport,
  type PathRedaction,
} from './vitest-classifier.js';

const execFileAsync = promisify(execFile);

const RUNS_DIR_NAME = 'jittest-ts-runs';
const OWNER_FILE = 'owner.json';
/** Runs whose owning process is gone and that are older than this are swept on `prepare()`. */
const STALE_RUN_MIN_AGE_MS = 10 * 60 * 1000;

async function hashFileIfExists(filePath: string): Promise<string | null> {
  try {
    // Normalize CRLF -> LF so Windows core.autocrlf never causes spurious lockfile hash mismatches
    const raw = await fs.readFile(filePath, 'utf8');
    return crypto.createHash('sha256').update(raw.replaceAll('\r\n', '\n'), 'utf8').digest('hex');
  } catch {
    return null;
  }
}

/**
 * Finds the nearest Vitest/Vite config by walking from the package directory up to the
 * worktree root, honoring Vitest's filename precedence within each directory.
 */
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

async function resolveVitestEntrypoint(
  pkgDir: string,
  worktreeRoot: string,
): Promise<string | null> {
  let dir = pkgDir;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (await pathExists(candidate)) return candidate;
    if (path.resolve(dir) === path.resolve(worktreeRoot)) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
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

export interface FastLinkDecisionInput {
  cleanInstall: boolean;
  callerHasNodeModules: boolean;
  callerLockfileHash: string | null;
  baseLockfileHash: string | null;
  headLockfileHash: string | null;
  hasLockfile: boolean;
  /**
   * True when a workspace diff touches packages other than the target. Linked caller
   * `node_modules` would resolve those workspace siblings to the caller's checkout.
   */
  crossPackageWorkspaceChange?: boolean;
}

/**
 * Pure decision function determining whether caller `node_modules` can be safely
 * fast-linked into detached `base` and `head` worktrees (ADR-001).
 * Fast linking is only safe when lockfiles match across caller, base, AND head, and the
 * diff does not span multiple workspace packages.
 */
export function shouldUseFastNodeModulesLink(input: FastLinkDecisionInput): boolean {
  if (input.cleanInstall || !input.callerHasNodeModules || input.crossPackageWorkspaceChange) {
    return false;
  }
  if (!input.hasLockfile) {
    return true;
  }
  return (
    input.callerLockfileHash !== null &&
    input.callerLockfileHash === input.baseLockfileHash &&
    input.callerLockfileHash === input.headLockfileHash
  );
}

const INSTALL_ENV_OVERRIDES: NodeJS.ProcessEnv = {
  npm_config_manage_package_manager_versions: 'false',
  npm_config_strict_dep_builds: 'false',
  CI: 'true',
};

async function runFrozenInstall(
  worktreeDir: string,
  pm: PackageManager,
  allowUnfrozen: boolean,
): Promise<'frozen-install' | 'unfrozen-install'> {
  // Install scripts are disabled, so the package manager never executes repository code here.
  const installEnv: NodeJS.ProcessEnv = { ...process.env, ...INSTALL_ENV_OVERRIDES };

  if (pm === 'pnpm') {
    try {
      await execPackageManager(
        'pnpm',
        ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
        worktreeDir,
        installEnv,
      );
      return 'frozen-install';
    } catch (err) {
      // pnpm major-version lockfile config skew (e.g., a pnpm v10 lockfile under pnpm v12)
      if (allowUnfrozen && execErrorOutput(err).includes('ERR_PNPM_LOCKFILE_CONFIG_MISMATCH')) {
        await execPackageManager(
          'pnpm',
          ['install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
          worktreeDir,
          installEnv,
        );
        return 'unfrozen-install';
      }
      throw err;
    }
  }

  if (pm === 'yarn') {
    await execPackageManager(
      'yarn',
      ['install', '--frozen-lockfile', '--ignore-scripts'],
      worktreeDir,
      installEnv,
    );
  } else {
    await execPackageManager('npm', ['ci', '--ignore-scripts'], worktreeDir, installEnv);
  }
  return 'frozen-install';
}

let permissionFlagPromise: Promise<string | null> | undefined;

/** Detects the Node permission-model flag supported by this runtime (`--permission` on 22.13+). */
async function detectPermissionFlag(): Promise<string | null> {
  permissionFlagPromise ??= (async () => {
    for (const flag of ['--permission', '--experimental-permission']) {
      try {
        await execFileAsync(process.execPath, [flag, '--allow-fs-read=*', '-e', '0'], {
          windowsHide: true,
          env: { ...process.env, NODE_OPTIONS: '' },
        });
        return flag;
      } catch {
        // try next
      }
    }
    return null;
  })();
  return permissionFlagPromise;
}

/** Node flags restricting test-worker filesystem writes to the given directories. */
export async function buildPermissionExecArgv(writableDirs: readonly string[]): Promise<string[]> {
  const flag = await detectPermissionFlag();
  if (!flag) {
    throw new Error(
      'Strict filesystem isolation requires the Node.js permission model (Node >= 22.13), which this runtime does not support.',
    );
  }
  return [
    flag,
    '--allow-fs-read=*',
    ...writableDirs.flatMap((dir) => [
      `--allow-fs-write=${dir}`,
      `--allow-fs-write=${path.join(dir, '*')}`,
    ]),
    '--allow-worker',
  ];
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface RunOwnerRecord {
  pid: number;
  createdAt: number;
  repoRoot: string;
}

/** Run directories prepared (and not yet cleaned up) by this process. */
const ACTIVE_RUN_DIRS = new Set<string>();

async function readOwnerRecord(runDir: string): Promise<RunOwnerRecord | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(runDir, OWNER_FILE), 'utf8')) as Partial<
      Record<keyof RunOwnerRecord, unknown>
    >;
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.createdAt === 'number' &&
      typeof parsed.repoRoot === 'string'
    ) {
      return { pid: parsed.pid, createdAt: parsed.createdAt, repoRoot: parsed.repoRoot };
    }
  } catch {
    // Missing or malformed owner record
  }
  return undefined;
}

/**
 * Adds realpath spellings of each redacted path (e.g. macOS `/var` -> `/private/var`), since
 * Vite reports resolved paths in stack traces.
 */
export async function withRealpathVariants(
  redactions: readonly PathRedaction[],
): Promise<PathRedaction[]> {
  const out: PathRedaction[] = [...redactions];
  for (const r of redactions) {
    try {
      const real = await fs.realpath(r.path);
      if (real !== r.path) out.push({ path: real, placeholder: r.placeholder });
    } catch {
      // Not a filesystem path (e.g. a file-name nonce) or already removed
    }
  }
  return out;
}

const STRICT_FS_PROBE_ID = 'jittest-strict-fs-probe';
const STRICT_FS_PROBE_CODE = [
  "import fs from 'node:fs';",
  "import { expect, it } from 'vitest';",
  "it('cannot write outside the ephemeral directory', () => {",
  '  let code: string | undefined;',
  '  try {',
  "    fs.writeFileSync(new URL('../.jittest-strict-fs-probe', import.meta.url), 'x');",
  '  } catch (err) {',
  '    code = (err as { code?: string }).code;',
  '  }',
  "  expect(code).toBe('ERR_ACCESS_DENIED');",
  '});',
].join('\n');

function localState(prepared: PreparedRevisions): LocalWorktreeState {
  if (prepared.backendState.backend !== 'local-worktree') {
    throw new Error(
      `LocalWorktreeBackend cannot operate on a "${prepared.backendState.backend}" session.`,
    );
  }
  return prepared.backendState;
}

/**
 * Local-first SandboxBackend using detached git worktrees, target-native Vitest
 * execution, sanitized child environments, and outbound network guards (ADR-001, ADR-002, ADR-003).
 */
export class LocalWorktreeBackend implements SandboxBackend {
  readonly name = 'local-worktree' as const;

  async prepare(req: PrepareWorktreesRequest): Promise<PreparedRevisions> {
    throwIfAborted(req.signal);
    const repoRoot = path.resolve(req.repoRoot);
    const runId = `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = req.tempBaseDir
      ? path.resolve(req.tempBaseDir)
      : path.join(os.tmpdir(), RUNS_DIR_NAME);
    const tempRunDir = path.join(tempBase, runId);
    const baseWorktreeDir = path.join(tempRunDir, 'base');
    const headWorktreeDir = path.join(tempRunDir, 'head');
    const relPkg = trimSlashes(req.packageRelativeDir);
    const state: LocalWorktreeState = {
      backend: 'local-worktree',
      baseWorktreeDir,
      headWorktreeDir,
      tempRunDir,
    };

    await LocalWorktreeBackend.sweepStaleRuns(tempBase);
    await fs.mkdir(tempRunDir, { recursive: true });
    ACTIVE_RUN_DIRS.add(path.resolve(tempRunDir));
    const owner: RunOwnerRecord = { pid: process.pid, createdAt: Date.now(), repoRoot };
    await fs.writeFile(path.join(tempRunDir, OWNER_FILE), JSON.stringify(owner), 'utf8');

    try {
      await runGit(repoRoot, ['worktree', 'add', '--detach', baseWorktreeDir, req.baseSha], {
        ...(req.signal ? { signal: req.signal } : {}),
      });
      await runGit(repoRoot, ['worktree', 'add', '--detach', headWorktreeDir, req.headSha], {
        ...(req.signal ? { signal: req.signal } : {}),
      });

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
      const callerPkgNm = relPkg ? path.join(repoRoot, relPkg, 'node_modules') : null;
      const canUseFastLink = shouldUseFastNodeModulesLink({
        cleanInstall: req.cleanInstall ?? false,
        callerHasNodeModules: await pathExists(callerRootNm),
        callerLockfileHash,
        baseLockfileHash,
        headLockfileHash,
        hasLockfile: detected !== undefined,
        crossPackageWorkspaceChange,
      });

      let installStrategy: InstallStrategy;
      if (canUseFastLink) {
        installStrategy = 'linked-node-modules';
        for (const wt of [baseWorktreeDir, headWorktreeDir]) {
          await linkDirectory(callerRootNm, path.join(wt, 'node_modules'));
          if (callerPkgNm && (await pathExists(callerPkgNm))) {
            await linkDirectory(callerPkgNm, path.join(wt, relPkg, 'node_modules'));
          }
        }
      } else {
        const allowUnfrozen = req.allowUnfrozenInstall ?? true;
        const results = await Promise.all([
          runFrozenInstall(baseWorktreeDir, pm, allowUnfrozen),
          runFrozenInstall(headWorktreeDir, pm, allowUnfrozen),
        ]);
        installStrategy = results.includes('unfrozen-install')
          ? 'unfrozen-install'
          : 'frozen-install';
      }
      throwIfAborted(req.signal);

      const [baseConfig, headConfig] = await Promise.all([
        findNearestVitestConfig(baseWorktreeDir, relPkg, req.vitestConfigPath),
        findNearestVitestConfig(headWorktreeDir, relPkg, req.vitestConfigPath),
      ]);

      const isolation: SandboxIsolation = { ...DEFAULT_SANDBOX_ISOLATION, ...req.isolation };
      const prepared: PreparedRevisions = {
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

      if (isolation.fsWrite === 'ephemeral-only') {
        await this.verifyStrictFsEnforced(prepared, req.signal);
      }
      return prepared;
    } catch (err) {
      // Ensure partial worktrees are cleaned up if prepare fails midway
      await this.cleanupState(repoRoot, state, relPkg);
      throw err;
    }
  }

  async runCandidate(req: RunCandidateRequest): Promise<RevisionExecutionReceipt> {
    throwIfAborted(req.signal);
    const state = localState(req.prepared);
    const revision: Revision = req.revision;
    const worktreeDir = revision === 'base' ? state.baseWorktreeDir : state.headWorktreeDir;
    const sha = revision === 'base' ? req.prepared.baseSha : req.prepared.headSha;
    const pkgDir = req.prepared.packageRelativeDir
      ? path.join(worktreeDir, req.prepared.packageRelativeDir)
      : worktreeDir;

    const runStem = `${toSafeCandidateId(req.candidateId)}-r${req.runIndex}-${crypto.randomBytes(3).toString('hex')}`;
    const ephemeralRoot = path.join(pkgDir, EPHEMERAL_TEST_DIR);
    const runTmpDir = path.join(state.tempRunDir, 'tmp', `${revision}-${runStem}`);
    await Promise.all([
      fs.mkdir(ephemeralRoot, { recursive: true }),
      fs.mkdir(runTmpDir, { recursive: true }),
    ]);

    const candidateTestAbsPath = path.join(ephemeralRoot, `${runStem}.test.ts`);
    const networkGuardAbsPath = path.join(ephemeralRoot, `${runStem}.guard.mjs`);
    const reporterAbsPath = path.join(ephemeralRoot, `${runStem}.reporter.mjs`);
    const overlayConfigAbsPath = path.join(ephemeralRoot, `${runStem}.vitest.overlay.mts`);
    const reportOutAbsPath = path.join(state.tempRunDir, `report-${revision}-${runStem}.json`);
    const jsonReportOutAbsPath = path.join(state.tempRunDir, `vitest-${revision}-${runStem}.json`);

    const testTimeoutMs = req.testTimeoutMs ?? 10_000;
    const processTimeoutMs = req.processTimeoutMs ?? 30_000;
    const { isolation } = req.prepared;

    try {
      const configRel = req.prepared.vitestConfigPath[revision];
      const targetConfigAbsPath = configRel ? path.join(worktreeDir, configRel) : undefined;
      const workerExecArgv =
        isolation.fsWrite === 'ephemeral-only'
          ? await buildPermissionExecArgv([ephemeralRoot, runTmpDir])
          : [];

      await Promise.all([
        fs.writeFile(candidateTestAbsPath, req.candidateCode, 'utf8'),
        fs.writeFile(
          networkGuardAbsPath,
          generateNetworkGuardSetupSource({ allowLoopback: isolation.network !== 'none' }),
          'utf8',
        ),
        fs.writeFile(reporterAbsPath, generateStructuredReporterSource(), 'utf8'),
        fs.writeFile(
          overlayConfigAbsPath,
          generateVitestOverlayConfigSource({
            ...(targetConfigAbsPath !== undefined
              ? { targetVitestConfigAbsPath: targetConfigAbsPath }
              : {}),
            candidateTestAbsPath,
            networkGuardAbsPath,
            reporterAbsPath,
            reporterOutputAbsPath: reportOutAbsPath,
            jsonReportOutputAbsPath: jsonReportOutAbsPath,
            packageRootAbsPath: pkgDir,
            worktreeRootAbsPath: worktreeDir,
            callerRepoRootAbsPath: req.prepared.repoRoot,
            testTimeoutMs,
            workerExecArgv,
          }),
          'utf8',
        ),
      ]);

      // Run-specific paths and nonces are replaced with stable placeholders so receipts (and the
      // prompts built from them) are identical across runs, which keyed LLM replay relies on.
      const stableStem = `${toSafeCandidateId(req.candidateId)}-r${req.runIndex}`;
      const baseClassification = {
        revision,
        sha,
        runIndex: req.runIndex,
        candidateCode: req.candidateCode,
        candidateFileHint: `${EPHEMERAL_TEST_DIR}/${stableStem}.test.ts`,
        strictFs: isolation.fsWrite === 'ephemeral-only',
        pathRedactions: await withRealpathVariants([
          { path: worktreeDir, placeholder: '<worktree>' },
          { path: state.tempRunDir, placeholder: '<run>' },
          { path: req.prepared.repoRoot, placeholder: '<repo>' },
          { path: runStem, placeholder: stableStem },
        ]),
      };

      const vitestEntrypoint = await resolveVitestEntrypoint(pkgDir, worktreeDir);
      if (!vitestEntrypoint) {
        return classifyVitestExecution({
          ...baseClassification,
          exitCode: 1,
          timedOut: false,
          durationMs: 0,
          stdout: '',
          stderr: `Could not locate vitest/vitest.mjs between ${pkgDir} and ${worktreeDir}`,
          report: null,
        });
      }

      const env = buildSanitizedEnv(process.env);
      env.TMPDIR = runTmpDir;
      env.TEMP = runTmpDir;
      env.TMP = runTmpDir;

      const spawnRes = await spawnWithTimeout(
        process.execPath,
        [
          vitestEntrypoint,
          'run',
          '--config',
          overlayConfigAbsPath,
          toPosix(path.relative(pkgDir, candidateTestAbsPath)),
        ],
        {
          cwd: pkgDir,
          env,
          timeoutMs: processTimeoutMs,
          ...(req.signal ? { signal: req.signal } : {}),
        },
      );
      if (spawnRes.aborted) throwIfAborted(req.signal);

      const readJson = async (file: string): Promise<unknown> => {
        try {
          return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
        } catch {
          return undefined;
        }
      };
      const structuredRaw = await readJson(reportOutAbsPath);
      const jsonRaw = await readJson(jsonReportOutAbsPath);

      return classifyVitestExecution({
        ...baseClassification,
        exitCode: spawnRes.exitCode,
        timedOut: spawnRes.timedOut,
        durationMs: spawnRes.durationMs,
        stdout: spawnRes.stdout,
        stderr: spawnRes.stderr,
        // Built-in JSON report is the fallback when the structured reporter produced nothing.
        report: isVitestJsonReport(jsonRaw) ? jsonRaw : null,
        structured: isStructuredVitestReport(structuredRaw) ? structuredRaw : null,
      });
    } finally {
      await Promise.all(
        [
          candidateTestAbsPath,
          networkGuardAbsPath,
          reporterAbsPath,
          overlayConfigAbsPath,
          reportOutAbsPath,
          jsonReportOutAbsPath,
        ].map((p) => fs.rm(p, { force: true }).catch(() => undefined)),
      );
      await fs.rm(runTmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Fails closed unless the target's Vitest actually applies the permission flags to its test
   * workers: a probe candidate must observe `ERR_ACCESS_DENIED` when writing outside its
   * ephemeral directory. Different Vitest majors read worker flags from different config keys,
   * so trusting the overlay alone could silently run candidates unrestricted.
   */
  private async verifyStrictFsEnforced(
    prepared: PreparedRevisions,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await buildPermissionExecArgv([localState(prepared).tempRunDir]);
    const probe = await this.runCandidate({
      prepared,
      revision: 'base',
      candidateId: STRICT_FS_PROBE_ID,
      candidateCode: STRICT_FS_PROBE_CODE,
      runIndex: 1,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (probe.outcome !== 'PASS') {
      const detail = probe.errors[0]?.message ?? probe.stderrExcerpt.slice(0, 300);
      throw new Error(
        `Strict filesystem isolation could not be verified with this repository's Vitest (probe outcome ${probe.outcome}: ${detail}). Run without --strict-fs or use a Vitest version that honors worker execArgv.`,
      );
    }
  }

  async cleanup(prepared: PreparedRevisions): Promise<void> {
    await this.cleanupState(prepared.repoRoot, localState(prepared), prepared.packageRelativeDir);
  }

  private async cleanupState(
    repoRoot: string,
    state: LocalWorktreeState,
    packageRelativeDir: string,
  ): Promise<void> {
    const relPkg = trimSlashes(packageRelativeDir);

    // Explicitly unlink junctioned/symlinked node_modules BEFORE removing worktrees so
    // caller node_modules is never touched.
    for (const wt of [state.baseWorktreeDir, state.headWorktreeDir]) {
      await unlinkIfSymlink(path.join(wt, 'node_modules'));
      if (relPkg) {
        await unlinkIfSymlink(path.join(wt, relPkg, 'node_modules'));
      }
      if (await pathExists(wt)) {
        await runGit(repoRoot, ['worktree', 'remove', '--force', wt]).catch(() => undefined);
      }
    }

    await runGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
    await fs.rm(state.tempRunDir, { recursive: true, force: true }).catch(() => undefined);
    ACTIVE_RUN_DIRS.delete(path.resolve(state.tempRunDir));
  }

  /**
   * Removes run directories (and their git worktree registrations) left behind by crashed or
   * interrupted processes. Only directories carrying a valid jittest `owner.json` are ever
   * touched, and only when the run is older than a safety margin and is not live: its owning
   * process is gone, or (on PID reuse by this process) it is not one of this process's runs.
   */
  static async sweepStaleRuns(tempBase: string, now = Date.now()): Promise<string[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(tempBase);
    } catch {
      return [];
    }
    const removed: string[] = [];
    for (const entry of entries) {
      if (!entry.startsWith('run-')) continue;
      const runDir = path.join(tempBase, entry);
      const owner = await readOwnerRecord(runDir);
      if (!owner) continue; // Not created by jittest-ts (or unreadable): never delete.
      if (now - owner.createdAt < STALE_RUN_MIN_AGE_MS) continue;
      const live =
        owner.pid === process.pid
          ? ACTIVE_RUN_DIRS.has(path.resolve(runDir))
          : isProcessAlive(owner.pid);
      if (live) continue;

      const repoExists = await pathExists(owner.repoRoot);
      for (const side of ['base', 'head']) {
        const wt = path.join(runDir, side);
        await unlinkIfSymlink(path.join(wt, 'node_modules'));
        if (repoExists) {
          await runGit(owner.repoRoot, ['worktree', 'remove', '--force', wt]).catch(
            () => undefined,
          );
        }
      }
      if (repoExists) {
        await runGit(owner.repoRoot, ['worktree', 'prune']).catch(() => undefined);
      }
      await fs.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      removed.push(runDir);
    }
    return removed;
  }
}
