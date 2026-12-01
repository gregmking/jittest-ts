import type { PackageManager } from '../schemas/diff-context.js';

export interface LockfileConvention {
  readonly file: string;
  readonly pm: Exclude<PackageManager, 'unknown'>;
}

/** Root lockfiles in package-manager detection precedence order. */
export const LOCKFILES: readonly LockfileConvention[] = [
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  { file: 'package-lock.json', pm: 'npm' },
  { file: 'npm-shrinkwrap.json', pm: 'npm' },
  { file: 'yarn.lock', pm: 'yarn' },
];

export const LOCKFILE_NAMES: ReadonlySet<string> = new Set(LOCKFILES.map((l) => l.file));

/**
 * Vitest config filenames in Vitest's own resolution precedence order
 * (`vitest.config.*` wins over `vite.config.*`).
 */
export const VITEST_CONFIG_FILENAMES: readonly string[] = (['vitest', 'vite'] as const).flatMap(
  (prefix) => ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `${prefix}.config.${ext}`),
);

export const PACKAGE_JSON_FILENAME = 'package.json';
export const TSCONFIG_FILENAME = 'tsconfig.json';

function basename(posixPath: string): string {
  const normalized = posixPath.replaceAll('\\', '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

/** True when the path's basename is a known package-manager lockfile. */
export function isLockfilePath(posixPath: string): boolean {
  return LOCKFILE_NAMES.has(basename(posixPath));
}

/** True when the path's basename is a Vitest/Vite config file. */
export function isVitestConfigPath(posixPath: string): boolean {
  return VITEST_CONFIG_FILENAMES.includes(basename(posixPath));
}

/** Detects the package manager from the set of files present at the repository root. */
export function detectPackageManager(hasRootFile: (name: string) => boolean): PackageManager {
  return LOCKFILES.find((l) => hasRootFile(l.file))?.pm ?? 'unknown';
}

/** The lockfile used for detection, if any. */
export function findLockfile(
  hasRootFile: (name: string) => boolean,
): LockfileConvention | undefined {
  return LOCKFILES.find((l) => hasRootFile(l.file));
}
