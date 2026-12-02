import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_SANDBOX_ISOLATION,
  EPHEMERAL_TEST_DIR,
  NODE_ACCESS_DENIED_CODE,
  throwIfAborted,
  toPosix,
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
  linkDirectory,
  pathExists,
  spawnWithTimeout,
} from '@jittest-ts/platform';
import {
  candidateFileHint,
  candidateRunStems,
  readVitestReports,
  stagedFileNames,
  writeStagedFiles,
} from './candidate-staging.js';
import { buildSanitizedEnv } from './env-guard.js';
import { generateVitestOverlayConfigSource } from './overlay-config.js';
import { classifyVitestExecution, type PathRedaction } from './vitest-classifier.js';
import {
  addRevisionWorktrees,
  createRunDirectory,
  detectLockfileFacts,
  findVitestEntrypoint,
  removeRunDirectory,
  resolveRevisionVitestConfigs,
  sweepStaleRunDirectories,
} from './worktree-session.js';

const execFileAsync = promisify(execFile);

const RUNS_DIR_NAME = 'jittest-ts-runs';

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
    const tempBase = req.tempBaseDir
      ? path.resolve(req.tempBaseDir)
      : path.join(os.tmpdir(), RUNS_DIR_NAME);
    const relPkg = trimSlashes(req.packageRelativeDir);

    await LocalWorktreeBackend.sweepStaleRuns(tempBase);
    const layout = await createRunDirectory(tempBase, repoRoot);
    const state: LocalWorktreeState = {
      backend: 'local-worktree',
      baseWorktreeDir: layout.baseWorktreeDir,
      headWorktreeDir: layout.headWorktreeDir,
      tempRunDir: layout.tempRunDir,
    };

    try {
      await addRevisionWorktrees(
        repoRoot,
        layout,
        { base: req.baseSha, head: req.headSha },
        req.signal,
      );
      const facts = await detectLockfileFacts(repoRoot, layout, relPkg, req.changedPackageDirs);

      const callerRootNm = path.join(repoRoot, 'node_modules');
      const callerPkgNm = relPkg ? path.join(repoRoot, relPkg, 'node_modules') : null;
      const canUseFastLink = shouldUseFastNodeModulesLink({
        cleanInstall: req.cleanInstall ?? false,
        callerHasNodeModules: await pathExists(callerRootNm),
        callerLockfileHash: facts.callerLockfileHash,
        baseLockfileHash: facts.baseLockfileHash,
        headLockfileHash: facts.headLockfileHash,
        hasLockfile: facts.hasLockfile,
        crossPackageWorkspaceChange: facts.crossPackageWorkspaceChange,
      });

      const allowUnfrozen = req.allowUnfrozenInstall ?? true;
      let installStrategy: InstallStrategy;
      if (canUseFastLink) {
        installStrategy = 'linked-node-modules';
        for (const wt of [layout.baseWorktreeDir, layout.headWorktreeDir]) {
          await linkDirectory(callerRootNm, path.join(wt, 'node_modules'));
          if (callerPkgNm && (await pathExists(callerPkgNm))) {
            await linkDirectory(callerPkgNm, path.join(wt, relPkg, 'node_modules'));
          }
        }
      } else {
        const results = await Promise.all([
          runFrozenInstall(layout.baseWorktreeDir, facts.packageManager, allowUnfrozen),
          runFrozenInstall(layout.headWorktreeDir, facts.packageManager, allowUnfrozen),
        ]);
        installStrategy = results.includes('unfrozen-install')
          ? 'unfrozen-install'
          : 'frozen-install';
      }
      throwIfAborted(req.signal);

      const isolation: SandboxIsolation = { ...DEFAULT_SANDBOX_ISOLATION, ...req.isolation };
      const prepared: PreparedRevisions = {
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
        ...(installStrategy !== 'linked-node-modules'
          ? {
              // The local backend never runs install scripts (always `--ignore-scripts`).
              environmentDetails: {
                allowInstallScripts: false,
                allowUnfrozenInstall: allowUnfrozen,
              },
            }
          : {}),
      };

      if (isolation.fsWrite === 'ephemeral-only') {
        await this.verifyStrictFsEnforced(prepared, req.signal);
      }
      return prepared;
    } catch (err) {
      // Ensure partial worktrees are cleaned up if prepare fails midway
      await removeRunDirectory(repoRoot, layout, relPkg);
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

    const { runStem, stableStem } = candidateRunStems(req.candidateId, req.runIndex);
    const names = stagedFileNames(runStem);
    const ephemeralRoot = path.join(pkgDir, EPHEMERAL_TEST_DIR);
    const runTmpDir = path.join(state.tempRunDir, 'tmp', `${revision}-${runStem}`);
    await Promise.all([
      fs.mkdir(ephemeralRoot, { recursive: true }),
      fs.mkdir(runTmpDir, { recursive: true }),
    ]);

    const candidateTestAbsPath = path.join(ephemeralRoot, names.test);
    const reportOutAbsPath = path.join(state.tempRunDir, `report-${revision}-${runStem}.json`);
    const jsonReportOutAbsPath = path.join(state.tempRunDir, `vitest-${revision}-${runStem}.json`);
    const testTimeoutMs = req.testTimeoutMs ?? 10_000;
    const processTimeoutMs = req.processTimeoutMs ?? 30_000;
    const { isolation } = req.prepared;
    const strictFs = isolation.fsWrite === 'ephemeral-only';
    let stagedPaths: string[] = [];

    try {
      const configRel = req.prepared.vitestConfigPath[revision];
      const targetConfigAbsPath = configRel ? path.join(worktreeDir, configRel) : undefined;
      const workerExecArgv = strictFs
        ? await buildPermissionExecArgv([ephemeralRoot, runTmpDir])
        : [];

      stagedPaths = await writeStagedFiles(ephemeralRoot, names, {
        candidateCode: req.candidateCode,
        allowLoopback: isolation.network !== 'none',
        overlaySource: generateVitestOverlayConfigSource({
          ...(targetConfigAbsPath !== undefined
            ? { targetVitestConfigAbsPath: targetConfigAbsPath }
            : {}),
          candidateTestAbsPath,
          networkGuardAbsPath: path.join(ephemeralRoot, names.guard),
          reporterAbsPath: path.join(ephemeralRoot, names.reporter),
          reporterOutputAbsPath: reportOutAbsPath,
          jsonReportOutputAbsPath: jsonReportOutAbsPath,
          packageRootAbsPath: pkgDir,
          worktreeRootAbsPath: worktreeDir,
          callerRepoRootAbsPath: req.prepared.repoRoot,
          testTimeoutMs,
          workerExecArgv,
        }),
      });

      // Run-specific paths and nonces are replaced with stable placeholders so receipts (and the
      // prompts built from them) are identical across runs, which keyed LLM replay relies on.
      const baseClassification = {
        revision,
        sha,
        runIndex: req.runIndex,
        candidateCode: req.candidateCode,
        candidateFileHint: candidateFileHint(stableStem),
        sandboxErrorCodes: strictFs ? [NODE_ACCESS_DENIED_CODE] : [],
        pathRedactions: await withRealpathVariants([
          { path: worktreeDir, placeholder: '<worktree>' },
          { path: state.tempRunDir, placeholder: '<run>' },
          { path: req.prepared.repoRoot, placeholder: '<repo>' },
          { path: runStem, placeholder: stableStem },
        ]),
      };

      const vitestEntrypoint = await findVitestEntrypoint(pkgDir, worktreeDir);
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
          path.join(ephemeralRoot, names.overlay),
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

      return classifyVitestExecution({
        ...baseClassification,
        exitCode: spawnRes.exitCode,
        timedOut: spawnRes.timedOut,
        durationMs: spawnRes.durationMs,
        stdout: spawnRes.stdout,
        stderr: spawnRes.stderr,
        ...(await readVitestReports(reportOutAbsPath, jsonReportOutAbsPath)),
      });
    } finally {
      await Promise.all(
        [...stagedPaths, reportOutAbsPath, jsonReportOutAbsPath].map((p) =>
          fs.rm(p, { force: true }).catch(() => undefined),
        ),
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
    await removeRunDirectory(prepared.repoRoot, localState(prepared), prepared.packageRelativeDir);
  }

  /**
   * Removes run directories (and their git worktree registrations) left behind by crashed or
   * interrupted processes. See `sweepStaleRunDirectories` for the safety rules.
   */
  static async sweepStaleRuns(tempBase: string, now = Date.now()): Promise<string[]> {
    return sweepStaleRunDirectories(tempBase, now);
  }
}
