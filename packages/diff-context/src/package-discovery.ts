import path from 'node:path';
import type { OwningPackage, PackageManager } from '@jittest-ts/core';

const VITEST_CONFIG_CANDIDATES = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
] as const;

export function detectPackageManager(repoFiles: ReadonlySet<string>): PackageManager {
  if (repoFiles.has('pnpm-lock.yaml')) return 'pnpm';
  if (repoFiles.has('package-lock.json') || repoFiles.has('npm-shrinkwrap.json')) return 'npm';
  if (repoFiles.has('yarn.lock')) return 'yarn';
  return 'unknown';
}

function joinPosix(dir: string, file: string): string {
  return dir === '' ? file : `${dir}/${file}`;
}

function parentPosixDir(dir: string): string | null {
  if (dir === '') return null;
  const idx = dir.lastIndexOf('/');
  return idx === -1 ? '' : dir.slice(0, idx);
}

function findConfigInDirOrRoot(
  dir: string,
  candidates: readonly string[],
  repoFiles: ReadonlySet<string>,
): string | undefined {
  for (const name of candidates) {
    const localPath = joinPosix(dir, name);
    if (repoFiles.has(localPath)) return localPath;
  }
  if (dir !== '') {
    for (const name of candidates) {
      if (repoFiles.has(name)) return name;
    }
  }
  return undefined;
}

export interface DiscoverPackagesInput {
  repoRoot: string;
  changedSourcePaths: readonly string[];
  repoFiles: ReadonlySet<string>;
  readRepoFile: (posixRelativePath: string) => Promise<string | undefined>;
}

/**
 * Discovers the owning package(s) for all changed source files by walking up
 * to the nearest `package.json`, falling back to the repository root.
 */
export async function discoverOwningPackages(
  input: DiscoverPackagesInput,
): Promise<OwningPackage[]> {
  const packageManager = detectPackageManager(input.repoFiles);
  const discoveredDirs = new Set<string>();

  for (const rawPath of input.changedSourcePaths) {
    const normalized = rawPath.replaceAll('\\', '/');
    const lastSlash = normalized.lastIndexOf('/');
    let dir: string | null = lastSlash === -1 ? '' : normalized.slice(0, lastSlash);
    let foundDir = '';

    while (dir !== null) {
      if (input.repoFiles.has(joinPosix(dir, 'package.json'))) {
        foundDir = dir;
        break;
      }
      dir = parentPosixDir(dir);
    }

    discoveredDirs.add(foundDir);
  }

  // Always include root package if no source files were changed (e.g., config-only diff).
  if (discoveredDirs.size === 0 && input.repoFiles.has('package.json')) {
    discoveredDirs.add('');
  }

  const results: OwningPackage[] = [];
  for (const relDir of [...discoveredDirs].sort()) {
    const pkgJsonPath = joinPosix(relDir, 'package.json');
    let pkgName: string | undefined;
    const pkgRaw = await input.readRepoFile(pkgJsonPath);
    if (pkgRaw) {
      try {
        const parsed = JSON.parse(pkgRaw) as { name?: unknown };
        if (typeof parsed.name === 'string' && parsed.name.length > 0) {
          pkgName = parsed.name;
        }
      } catch {
        // Ignore malformed package.json during discovery
      }
    }

    const tsconfigPath = findConfigInDirOrRoot(relDir, ['tsconfig.json'], input.repoFiles);
    const vitestConfigPath = findConfigInDirOrRoot(
      relDir,
      VITEST_CONFIG_CANDIDATES,
      input.repoFiles,
    );

    const rootDir =
      relDir === '' ? path.resolve(input.repoRoot) : path.resolve(input.repoRoot, relDir);
    results.push({
      ...(pkgName !== undefined ? { name: pkgName } : {}),
      rootDir,
      relativeRootDir: relDir,
      packageManager,
      ...(tsconfigPath !== undefined ? { tsconfigPath } : {}),
      ...(vitestConfigPath !== undefined ? { vitestConfigPath } : {}),
    });
  }

  return results;
}
