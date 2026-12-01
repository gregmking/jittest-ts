import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  EPHEMERAL_TEST_DIR,
  type PackageManager,
  type PrepareWorktreesRequest,
  type PreparedRevisions,
  type RevisionExecutionReceipt,
  type RunCandidateRequest,
  type SandboxBackend,
} from '@jittest-ts/core';
import { buildSanitizedEnv, generateNetworkGuardSetupSource } from './env-guard.js';
import { generateVitestOverlayConfigSource } from './overlay-config.js';
import { classifyVitestExecution, type VitestJsonReport } from './vitest-classifier.js';

const execFileAsync = promisify(execFile);

const VITEST_CONFIG_NAMES = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
] as const;

const LOCKFILE_CANDIDATES: readonly { file: string; pm: PackageManager }[] = [
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  { file: 'package-lock.json', pm: 'npm' },
  { file: 'yarn.lock', pm: 'yarn' },
];

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function runGit(repoRoot: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: repoRoot,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function hashFileIfExists(filePath: string): Promise<string | null> {
  try {
    // Normalize CRLF -> LF so Windows core.autocrlf never causes spurious lockfile hash mismatches
    const raw = await fs.readFile(filePath, 'utf8');
    const normalized = raw.replaceAll('\r\n', '\n');
    return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  } catch {
    return null;
  }
}

async function detectPackageManagerInDir(
  dir: string,
): Promise<{ pm: PackageManager; lockfile?: string }> {
  for (const cand of LOCKFILE_CANDIDATES) {
    if (await pathExists(path.join(dir, cand.file))) {
      return { pm: cand.pm, lockfile: cand.file };
    }
  }
  return { pm: 'unknown' };
}

async function findVitestConfig(pkgDir: string, worktreeRoot: string): Promise<string | undefined> {
  for (const name of VITEST_CONFIG_NAMES) {
    const p = path.join(pkgDir, name);
    if (await pathExists(p)) return p;
  }
  if (path.resolve(pkgDir) !== path.resolve(worktreeRoot)) {
    for (const name of VITEST_CONFIG_NAMES) {
      const p = path.join(worktreeRoot, name);
      if (await pathExists(p)) return p;
    }
  }
  return undefined;
}

async function linkNodeModulesDir(sourceNm: string, targetNm: string): Promise<boolean> {
  if (!(await pathExists(sourceNm))) return false;
  if (await pathExists(targetNm)) return true;
  await fs.mkdir(path.dirname(targetNm), { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(sourceNm, targetNm, linkType);
  return true;
}

async function unlinkIfSymlink(targetNm: string): Promise<void> {
  try {
    const stat = await fs.lstat(targetNm);
    if (stat.isSymbolicLink()) {
      await fs.unlink(targetNm);
    }
  } catch {
    // Already removed or does not exist
  }
}

async function resolveVitestEntrypoint(
  pkgDir: string,
  worktreeRoot: string,
): Promise<string | null> {
  const candidates = [
    path.join(pkgDir, 'node_modules', 'vitest', 'vitest.mjs'),
    path.join(worktreeRoot, 'node_modules', 'vitest', 'vitest.mjs'),
  ];
  for (const cand of candidates) {
    if (await pathExists(cand)) return cand;
  }
  return null;
}

export interface FastLinkDecisionInput {
  cleanInstall: boolean;
  callerHasNodeModules: boolean;
  callerLockfileHash: string | null;
  baseLockfileHash: string | null;
  headLockfileHash: string | null;
  hasLockfile: boolean;
}

/**
 * Pure decision function determining whether caller `node_modules` can be safely
 * fast-linked into detached `base` and `head` worktrees (ADR-001).
 * Fast linking is only safe when lockfiles match across caller, base, AND head.
 */
export function shouldUseFastNodeModulesLink(input: FastLinkDecisionInput): boolean {
  if (input.cleanInstall || !input.callerHasNodeModules) {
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

async function execPackageManager(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (process.platform === 'win32') {
    await execFileAsync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], {
      cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
  } else {
    await execFileAsync(cmd, [...args], {
      cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
  }
}

async function runFrozenInstall(worktreeDir: string, pm: PackageManager): Promise<void> {
  const isWin = process.platform === 'win32';
  const installEnv: NodeJS.ProcessEnv = {
    ...process.env,
    npm_config_manage_package_manager_versions: 'false',
    npm_config_strict_dep_builds: 'false',
    CI: 'true',
  };

  if (pm === 'pnpm') {
    const cmd = isWin ? 'pnpm.cmd' : 'pnpm';
    try {
      await execPackageManager(
        cmd,
        ['install', '--frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
        worktreeDir,
        installEnv,
      );
      return;
    } catch (err) {
      // Handle pnpm major-version lockfile config skew (e.g., pnpm v10 lockfile under pnpm v12)
      const combined = `${(err as { stdout?: string }).stdout ?? ''}\n${(err as { stderr?: string }).stderr ?? ''}`;
      if (combined.includes('ERR_PNPM_LOCKFILE_CONFIG_MISMATCH')) {
        await execPackageManager(
          cmd,
          ['install', '--no-frozen-lockfile', '--prefer-offline', '--ignore-scripts'],
          worktreeDir,
          installEnv,
        );
        return;
      }
      throw err;
    }
  }

  const cmd = pm === 'yarn' ? (isWin ? 'yarn.cmd' : 'yarn') : isWin ? 'npm.cmd' : 'npm';
  const args =
    pm === 'yarn'
      ? ['install', '--frozen-lockfile', '--ignore-scripts']
      : ['ci', '--ignore-scripts'];

  await execPackageManager(cmd, args, worktreeDir, installEnv);
}

async function killProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
      });
    } catch {
      // Process may have already exited
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process may have already exited
      }
    }
  }
}

interface SpawnResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

async function spawnVitestWithTimeout(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<SpawnResult> {
  const start = performance.now();
  return new Promise<SpawnResult>((resolve) => {
    const child = spawn(process.execPath, [...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        void killProcessTree(child.pid);
      } else {
        child.kill('SIGKILL');
      }
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        timedOut,
        durationMs: Math.round(performance.now() - start),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        timedOut,
        durationMs: Math.round(performance.now() - start),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${err.message}`,
      });
    });
  });
}

/**
 * Local-first SandboxBackend using detached git worktrees, target-native Vitest
 * execution, sanitized child environments, and outbound network guards (ADR-001, ADR-002, ADR-003).
 */
export class LocalWorktreeBackend implements SandboxBackend {
  readonly name = 'local-worktree' as const;

  async prepare(req: PrepareWorktreesRequest): Promise<PreparedRevisions> {
    const repoRoot = path.resolve(req.repoRoot);
    const runId = `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = req.tempBaseDir
      ? path.resolve(req.tempBaseDir)
      : path.join(os.tmpdir(), 'jittest-ts-runs');
    const tempRunDir = path.join(tempBase, runId);
    const baseWorktreeDir = path.join(tempRunDir, 'base');
    const headWorktreeDir = path.join(tempRunDir, 'head');

    await fs.mkdir(tempRunDir, { recursive: true });

    try {
      await runGit(repoRoot, ['worktree', 'add', '--detach', baseWorktreeDir, req.baseSha]);
      await runGit(repoRoot, ['worktree', 'add', '--detach', headWorktreeDir, req.headSha]);

      const { pm, lockfile } = await detectPackageManagerInDir(headWorktreeDir);
      let lockfileChanged = false;
      let callerLockfileHash: string | null = null;
      let baseLockfileHash: string | null = null;
      let headLockfileHash: string | null = null;

      if (lockfile) {
        [callerLockfileHash, baseLockfileHash, headLockfileHash] = await Promise.all([
          hashFileIfExists(path.join(repoRoot, lockfile)),
          hashFileIfExists(path.join(baseWorktreeDir, lockfile)),
          hashFileIfExists(path.join(headWorktreeDir, lockfile)),
        ]);
        lockfileChanged = baseLockfileHash !== headLockfileHash;
      }

      const relPkg = req.packageRelativeDir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
      const callerRootNm = path.join(repoRoot, 'node_modules');
      const callerPkgNm = relPkg ? path.join(repoRoot, relPkg, 'node_modules') : null;
      const canUseFastLink = shouldUseFastNodeModulesLink({
        cleanInstall: req.cleanInstall ?? false,
        callerHasNodeModules: await pathExists(callerRootNm),
        callerLockfileHash,
        baseLockfileHash,
        headLockfileHash,
        hasLockfile: lockfile !== undefined,
      });

      let installStrategy: 'linked-node-modules' | 'frozen-install';
      if (canUseFastLink) {
        installStrategy = 'linked-node-modules';
        await linkNodeModulesDir(callerRootNm, path.join(baseWorktreeDir, 'node_modules'));
        await linkNodeModulesDir(callerRootNm, path.join(headWorktreeDir, 'node_modules'));
        if (callerPkgNm && (await pathExists(callerPkgNm))) {
          await linkNodeModulesDir(callerPkgNm, path.join(baseWorktreeDir, relPkg, 'node_modules'));
          await linkNodeModulesDir(callerPkgNm, path.join(headWorktreeDir, relPkg, 'node_modules'));
        }
      } else {
        installStrategy = 'frozen-install';
        await runFrozenInstall(baseWorktreeDir, pm);
        await runFrozenInstall(headWorktreeDir, pm);
      }

      const headPkgDir = relPkg ? path.join(headWorktreeDir, relPkg) : headWorktreeDir;
      const vitestConfigPath = await findVitestConfig(headPkgDir, headWorktreeDir);

      return {
        runId,
        repoRoot,
        baseSha: req.baseSha,
        headSha: req.headSha,
        baseWorktreeDir,
        headWorktreeDir,
        packageRelativeDir: relPkg,
        packageManager: pm,
        ...(vitestConfigPath !== undefined
          ? {
              vitestConfigPath: path
                .relative(headWorktreeDir, vitestConfigPath)
                .replaceAll('\\', '/'),
            }
          : {}),
        lockfileChanged,
        installStrategy,
        tempRunDir,
      };
    } catch (err) {
      // Ensure partial worktrees are cleaned up if prepare fails midway
      await this.cleanupPartial(
        repoRoot,
        baseWorktreeDir,
        headWorktreeDir,
        tempRunDir,
        req.packageRelativeDir,
      );
      throw err;
    }
  }

  async runCandidate(req: RunCandidateRequest): Promise<RevisionExecutionReceipt> {
    const worktreeDir =
      req.revision === 'base' ? req.prepared.baseWorktreeDir : req.prepared.headWorktreeDir;
    const sha = req.revision === 'base' ? req.prepared.baseSha : req.prepared.headSha;
    const pkgDir = req.prepared.packageRelativeDir
      ? path.join(worktreeDir, req.prepared.packageRelativeDir)
      : worktreeDir;

    const safeCandidateId = req.candidateId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const runNonce = crypto.randomBytes(3).toString('hex');
    const runStem = `${safeCandidateId}-r${req.runIndex}-${runNonce}`;
    const ephemeralRoot = path.join(pkgDir, EPHEMERAL_TEST_DIR);
    await fs.mkdir(ephemeralRoot, { recursive: true });

    const candidateTestAbsPath = path.join(ephemeralRoot, `${runStem}.test.ts`);
    const networkGuardAbsPath = path.join(ephemeralRoot, `${runStem}.guard.mjs`);
    const overlayConfigAbsPath = path.join(ephemeralRoot, `${runStem}.vitest.overlay.mts`);
    const jsonOutputAbsPath = path.join(
      req.prepared.tempRunDir,
      `vitest-${runStem}-${req.revision}.json`,
    );

    const testTimeoutMs = req.testTimeoutMs ?? 10_000;
    const processTimeoutMs = req.processTimeoutMs ?? 30_000;

    try {
      const targetConfigAbsPath = req.prepared.vitestConfigPath
        ? path.join(worktreeDir, req.prepared.vitestConfigPath)
        : undefined;
      const existingTargetConfig =
        targetConfigAbsPath && (await pathExists(targetConfigAbsPath))
          ? targetConfigAbsPath
          : undefined;

      await Promise.all([
        fs.writeFile(candidateTestAbsPath, req.candidateCode, 'utf8'),
        fs.writeFile(networkGuardAbsPath, generateNetworkGuardSetupSource(), 'utf8'),
        fs.writeFile(
          overlayConfigAbsPath,
          generateVitestOverlayConfigSource({
            ...(existingTargetConfig !== undefined
              ? { targetVitestConfigAbsPath: existingTargetConfig }
              : {}),
            candidateTestAbsPath,
            networkGuardAbsPath,
            packageRootAbsPath: pkgDir,
            worktreeRootAbsPath: worktreeDir,
            callerRepoRootAbsPath: req.prepared.repoRoot,
            testTimeoutMs,
          }),
          'utf8',
        ),
      ]);

      const vitestEntrypoint = await resolveVitestEntrypoint(pkgDir, worktreeDir);
      if (!vitestEntrypoint) {
        return classifyVitestExecution({
          revision: req.revision,
          sha,
          runIndex: req.runIndex,
          exitCode: 1,
          timedOut: false,
          durationMs: 0,
          stdout: '',
          stderr: `Could not locate vitest/vitest.mjs inside ${pkgDir} or ${worktreeDir}`,
          report: null,
          candidateCode: req.candidateCode,
          candidateFileHint: `${EPHEMERAL_TEST_DIR}/${safeCandidateId}.test.ts`,
        });
      }

      const candidateRelToPkg = path.relative(pkgDir, candidateTestAbsPath).replaceAll('\\', '/');
      const spawnRes = await spawnVitestWithTimeout(
        [
          vitestEntrypoint,
          'run',
          '--config',
          overlayConfigAbsPath,
          '--reporter=json',
          '--outputFile',
          jsonOutputAbsPath,
          candidateRelToPkg,
        ],
        pkgDir,
        buildSanitizedEnv(process.env),
        processTimeoutMs,
      );

      let report: VitestJsonReport | null = null;
      try {
        const rawJson = await fs.readFile(jsonOutputAbsPath, 'utf8');
        report = JSON.parse(rawJson) as VitestJsonReport;
      } catch {
        report = null;
      }

      return classifyVitestExecution({
        revision: req.revision,
        sha,
        runIndex: req.runIndex,
        exitCode: spawnRes.exitCode,
        timedOut: spawnRes.timedOut,
        durationMs: spawnRes.durationMs,
        stdout: spawnRes.stdout,
        stderr: spawnRes.stderr,
        report,
        candidateCode: req.candidateCode,
        candidateFileHint: `${EPHEMERAL_TEST_DIR}/${safeCandidateId}.test.ts`,
      });
    } finally {
      await Promise.all([
        fs.rm(candidateTestAbsPath, { force: true }).catch(() => undefined),
        fs.rm(networkGuardAbsPath, { force: true }).catch(() => undefined),
        fs.rm(overlayConfigAbsPath, { force: true }).catch(() => undefined),
        fs.rm(jsonOutputAbsPath, { force: true }).catch(() => undefined),
      ]);
    }
  }

  async cleanup(prepared: PreparedRevisions): Promise<void> {
    await this.cleanupPartial(
      prepared.repoRoot,
      prepared.baseWorktreeDir,
      prepared.headWorktreeDir,
      prepared.tempRunDir,
      prepared.packageRelativeDir,
    );
  }

  private async cleanupPartial(
    repoRoot: string,
    baseWorktreeDir: string,
    headWorktreeDir: string,
    tempRunDir: string,
    packageRelativeDir: string,
  ): Promise<void> {
    const relPkg = packageRelativeDir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');

    // Explicitly unlink junctioned/symlinked node_modules BEFORE removing worktrees so
    // caller node_modules is never touched.
    for (const wt of [baseWorktreeDir, headWorktreeDir]) {
      await unlinkIfSymlink(path.join(wt, 'node_modules'));
      if (relPkg) {
        await unlinkIfSymlink(path.join(wt, relPkg, 'node_modules'));
      }
      if (await pathExists(wt)) {
        await runGit(repoRoot, ['worktree', 'remove', '--force', wt]).catch(() => undefined);
      }
    }

    await runGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
    await fs.rm(tempRunDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
