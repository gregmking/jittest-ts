import path from 'node:path';
import {
  PACKAGE_JSON_FILENAME,
  TSCONFIG_FILENAME,
  VITEST_CONFIG_FILENAMES,
  detectPackageManager as detectPackageManagerShared,
  joinPosix,
  parentPosixDir,
  posixDirname,
  toPosix,
  type OwningPackage,
  type PackageManager,
} from '@jittest-ts/core';

export function detectPackageManager(repoFiles: ReadonlySet<string>): PackageManager {
  return detectPackageManagerShared((name) => repoFiles.has(name));
}

/**
 * Finds the nearest config file by walking from `dir` up to the repository root,
 * honoring `candidates` precedence within each directory.
 */
function findNearestConfig(
  dir: string,
  candidates: readonly string[],
  repoFiles: ReadonlySet<string>,
): string | undefined {
  let current: string | null = dir;
  while (current !== null) {
    for (const name of candidates) {
      const candidatePath = joinPosix(current, name);
      if (repoFiles.has(candidatePath)) return candidatePath;
    }
    current = parentPosixDir(current);
  }
  return undefined;
}

export interface DiscoverPackagesInput {
  repoRoot: string;
  changedSourcePaths: readonly string[];
  repoFiles: ReadonlySet<string>;
  readRepoFile: (posixRelativePath: string) => Promise<string | undefined>;
}

/** Nearest directory (walking upward) containing a `package.json`, or `''` for the repo root. */
export function findOwningPackageDir(
  posixFilePath: string,
  repoFiles: ReadonlySet<string>,
): string {
  let dir: string | null = posixDirname(toPosix(posixFilePath));
  while (dir !== null) {
    if (repoFiles.has(joinPosix(dir, PACKAGE_JSON_FILENAME))) return dir;
    dir = parentPosixDir(dir);
  }
  return '';
}

/**
 * Discovers the owning package(s) for all changed source files by walking up
 * to the nearest `package.json`, falling back to the repository root.
 */
export async function discoverOwningPackages(
  input: DiscoverPackagesInput,
): Promise<OwningPackage[]> {
  const packageManager = detectPackageManager(input.repoFiles);
  const discoveredDirs = new Set<string>(
    input.changedSourcePaths.map((p) => findOwningPackageDir(p, input.repoFiles)),
  );

  // Always include root package if no source files were changed (e.g., config-only diff).
  if (discoveredDirs.size === 0 && input.repoFiles.has(PACKAGE_JSON_FILENAME)) {
    discoveredDirs.add('');
  }

  const results: OwningPackage[] = [];
  for (const relDir of [...discoveredDirs].sort()) {
    let pkgName: string | undefined;
    const pkgRaw = await input.readRepoFile(joinPosix(relDir, PACKAGE_JSON_FILENAME));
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

    const tsconfigPath = findNearestConfig(relDir, [TSCONFIG_FILENAME], input.repoFiles);
    const vitestConfigPath = findNearestConfig(relDir, VITEST_CONFIG_FILENAMES, input.repoFiles);

    results.push({
      ...(pkgName !== undefined ? { name: pkgName } : {}),
      rootDir: path.resolve(input.repoRoot, relDir),
      relativeRootDir: relDir,
      packageManager,
      ...(tsconfigPath !== undefined ? { tsconfigPath } : {}),
      ...(vitestConfigPath !== undefined ? { vitestConfigPath } : {}),
    });
  }

  return results;
}
