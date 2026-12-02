import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  LOCKFILES,
  VITEST_CONFIG_FILENAMES,
  findLockfile,
  toPosix,
  trimSlashes,
  type PackageManager,
  type Revision,
} from '@jittest-ts/core';
import { findFirstExisting, pathExists, runGit, unlinkIfSymlink } from '@jittest-ts/platform';

/**
 * Backend-neutral run-directory and worktree lifecycle shared by every `SandboxBackend` that
 * materializes `base`/`head` as detached git worktrees on the host (ADR-001, ADR-008).
 */

const OWNER_FILE = 'owner.json';
/** Runs whose owning process is gone and that are older than this are swept on `prepare()`. */
export const STALE_RUN_MIN_AGE_MS = 10 * 60 * 1000;

export interface RunDirectoryLayout {
  runId: string;
  tempRunDir: string;
  baseWorktreeDir: string;
  headWorktreeDir: string;
}

export interface RunOwnerRecord {
  pid: number;
  createdAt: number;
  repoRoot: string;
}

/** Run directories prepared (and not yet removed) by this process, across all backends. */
const ACTIVE_RUN_DIRS = new Set<string>();

export function isActiveRunDirectory(runDir: string): boolean {
  return ACTIVE_RUN_DIRS.has(path.resolve(runDir));
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readOwnerRecord(runDir: string): Promise<RunOwnerRecord | undefined> {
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
 * Creates a fresh `run-*` directory under `tempBase`, writes its owner record, and registers it
 * as live for this process so no same-process sweep can remove it while in use.
 */
export async function createRunDirectory(
  tempBase: string,
  repoRoot: string,
): Promise<RunDirectoryLayout> {
  const runId = `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tempRunDir = path.join(tempBase, runId);
  await fs.mkdir(tempRunDir, { recursive: true });
  ACTIVE_RUN_DIRS.add(path.resolve(tempRunDir));
  const owner: RunOwnerRecord = { pid: process.pid, createdAt: Date.now(), repoRoot };
  await fs.writeFile(path.join(tempRunDir, OWNER_FILE), JSON.stringify(owner), 'utf8');
  return {
    runId,
    tempRunDir,
    baseWorktreeDir: path.join(tempRunDir, 'base'),
    headWorktreeDir: path.join(tempRunDir, 'head'),
  };
}

/** Materializes detached `base` and `head` worktrees for a run directory. */
export async function addRevisionWorktrees(
  repoRoot: string,
  layout: RunDirectoryLayout,
  shas: Record<Revision, string>,
  signal?: AbortSignal,
): Promise<void> {
  const opts = signal !== undefined ? { signal } : {};
  await runGit(repoRoot, ['worktree', 'add', '--detach', layout.baseWorktreeDir, shas.base], opts);
  await runGit(repoRoot, ['worktree', 'add', '--detach', layout.headWorktreeDir, shas.head], opts);
}

/**
 * Removes both worktrees (unlinking junctioned/symlinked `node_modules` first so the caller's
 * `node_modules` is never touched), prunes git's registrations, deletes the run directory, and
 * unregisters it as live.
 */
export async function removeRunDirectory(
  repoRoot: string,
  layout: Pick<RunDirectoryLayout, 'tempRunDir' | 'baseWorktreeDir' | 'headWorktreeDir'>,
  packageRelativeDir: string,
): Promise<void> {
  const relPkg = trimSlashes(packageRelativeDir);
  const repoExists = await pathExists(repoRoot);
  for (const wt of [layout.baseWorktreeDir, layout.headWorktreeDir]) {
    await unlinkIfSymlink(path.join(wt, 'node_modules'));
    if (relPkg) await unlinkIfSymlink(path.join(wt, relPkg, 'node_modules'));
    if (repoExists && (await pathExists(wt))) {
      await runGit(repoRoot, ['worktree', 'remove', '--force', wt]).catch(() => undefined);
    }
  }
  if (repoExists) await runGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
  await fs.rm(layout.tempRunDir, { recursive: true, force: true }).catch(() => undefined);
  ACTIVE_RUN_DIRS.delete(path.resolve(layout.tempRunDir));
}

/**
 * Removes run directories (and their git worktree registrations) left behind by crashed or
 * interrupted processes. Only directories carrying a valid jittest `owner.json` are ever
 * touched, and only when the run is older than a safety margin and is not live: its owning
 * process is gone, or (on PID reuse by this process) it is not one of this process's runs.
 */
export async function sweepStaleRunDirectories(
  tempBase: string,
  now = Date.now(),
): Promise<string[]> {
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
      owner.pid === process.pid ? isActiveRunDirectory(runDir) : isProcessAlive(owner.pid);
    if (live) continue;

    await removeRunDirectory(
      owner.repoRoot,
      {
        tempRunDir: runDir,
        baseWorktreeDir: path.join(runDir, 'base'),
        headWorktreeDir: path.join(runDir, 'head'),
      },
      '',
    );
    removed.push(runDir);
  }
  return removed;
}

export async function hashFileIfExists(filePath: string): Promise<string | null> {
  try {
    // Normalize CRLF -> LF so Windows core.autocrlf never causes spurious lockfile hash mismatches
    const raw = await fs.readFile(filePath, 'utf8');
    return crypto.createHash('sha256').update(raw.replaceAll('\r\n', '\n'), 'utf8').digest('hex');
  } catch {
    return null;
  }
}

export async function isWorkspaceRepo(worktreeRoot: string): Promise<boolean> {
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

export interface LockfileFacts {
  packageManager: PackageManager;
  hasLockfile: boolean;
  lockfileChanged: boolean;
  callerLockfileHash: string | null;
  baseLockfileHash: string | null;
  headLockfileHash: string | null;
  /** A workspace diff touches packages other than the target (sibling resolution matters). */
  crossPackageWorkspaceChange: boolean;
}

/** Detects the package manager from head's lockfile and compares caller/base/head lockfiles. */
export async function detectLockfileFacts(
  repoRoot: string,
  layout: RunDirectoryLayout,
  relPkg: string,
  changedPackageDirs: readonly string[] | undefined,
): Promise<LockfileFacts> {
  const lockfiles = await Promise.all(
    LOCKFILES.map(async ({ file }) =>
      (await pathExists(path.join(layout.headWorktreeDir, file))) ? file : null,
    ),
  );
  const headLockfiles = new Set(lockfiles.filter((f): f is string => f !== null));
  const detected = findLockfile((name) => headLockfiles.has(name));

  let callerLockfileHash: string | null = null;
  let baseLockfileHash: string | null = null;
  let headLockfileHash: string | null = null;
  if (detected) {
    [callerLockfileHash, baseLockfileHash, headLockfileHash] = await Promise.all([
      hashFileIfExists(path.join(repoRoot, detected.file)),
      hashFileIfExists(path.join(layout.baseWorktreeDir, detected.file)),
      hashFileIfExists(path.join(layout.headWorktreeDir, detected.file)),
    ]);
  }

  const changedDirs = (changedPackageDirs ?? []).map(trimSlashes);
  const crossPackageWorkspaceChange =
    changedDirs.some((d) => d !== relPkg) && (await isWorkspaceRepo(layout.headWorktreeDir));

  return {
    packageManager: detected?.pm ?? 'unknown',
    hasLockfile: detected !== undefined,
    lockfileChanged: detected !== undefined && baseLockfileHash !== headLockfileHash,
    callerLockfileHash,
    baseLockfileHash,
    headLockfileHash,
    crossPackageWorkspaceChange,
  };
}

/**
 * Finds the nearest Vitest/Vite config by walking from the package directory up to the
 * worktree root, honoring Vitest's filename precedence within each directory.
 */
export async function findNearestVitestConfig(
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

/** Resolves the Vitest config independently on each revision (ADR-003, B7). */
export async function resolveRevisionVitestConfigs(
  layout: RunDirectoryLayout,
  relPkg: string,
  hint: string | undefined,
): Promise<Partial<Record<Revision, string>>> {
  const [base, head] = await Promise.all([
    findNearestVitestConfig(layout.baseWorktreeDir, relPkg, hint),
    findNearestVitestConfig(layout.headWorktreeDir, relPkg, hint),
  ]);
  return {
    ...(base !== undefined ? { base } : {}),
    ...(head !== undefined ? { head } : {}),
  };
}

/**
 * Walks from `pkgDir` up to `searchRoot` looking for `node_modules/vitest/vitest.mjs`, returning
 * its absolute path (the first match nearest the package wins).
 */
export async function findVitestEntrypoint(
  pkgDir: string,
  searchRoot: string,
): Promise<string | null> {
  let dir = pkgDir;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (await pathExists(candidate)) return candidate;
    if (path.resolve(dir) === path.resolve(searchRoot)) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
