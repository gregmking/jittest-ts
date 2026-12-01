import {
  isMissingPathAtRevisionError,
  readBlobsAtRevision,
  runGit,
  runGitSync,
} from '@jittest-ts/platform';

export { runGit } from '@jittest-ts/platform';

export async function resolveCommitSha(repoRoot: string, ref: string): Promise<string> {
  const out = await runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
  return out.trim();
}

/**
 * Produces a zero-context unified diff with canonical, config-independent formatting:
 * explicit `a/`/`b/` prefixes, unquoted UTF-8 paths, repo-root-relative paths, no color,
 * and no external diff drivers.
 */
export async function getRawUnifiedDiff(
  repoRoot: string,
  baseSha: string,
  headSha: string,
): Promise<string> {
  return runGit(repoRoot, [
    'diff',
    '--unified=0',
    '--find-renames',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-relative',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    baseSha,
    headSha,
  ]);
}

/**
 * Reads a file at a revision. Returns `undefined` only when the path does not exist at that
 * revision; any other git failure (bad revision, buffer overflow, missing git) is rethrown.
 */
export async function getFileAtRevision(
  repoRoot: string,
  sha: string,
  posixRelativePath: string,
): Promise<string | undefined> {
  try {
    return await runGit(repoRoot, ['show', `${sha}:${posixRelativePath}`]);
  } catch (err) {
    if (isMissingPathAtRevisionError(err)) return undefined;
    throw err;
  }
}

/** Synchronous variant of {@link getFileAtRevision}. */
export function getFileAtRevisionSync(
  repoRoot: string,
  sha: string,
  posixRelativePath: string,
): string | undefined {
  try {
    return runGitSync(repoRoot, ['show', `${sha}:${posixRelativePath}`]);
  } catch (err) {
    if (isMissingPathAtRevisionError(err)) return undefined;
    throw err;
  }
}

/** Reads many files at a revision through a single batched git process. */
export async function readFilesAtRevision(
  repoRoot: string,
  sha: string,
  posixRelativePaths: readonly string[],
): Promise<Map<string, string>> {
  return readBlobsAtRevision(repoRoot, sha, posixRelativePaths);
}

export async function listFilesAtRevision(repoRoot: string, sha: string): Promise<string[]> {
  const out = await runGit(repoRoot, ['ls-tree', '-r', '--name-only', '-z', sha]);
  return out.split('\0').filter((entry) => entry.length > 0);
}

export async function getCommitMessages(
  repoRoot: string,
  baseSha: string,
  headSha: string,
): Promise<string[]> {
  const out = await runGit(repoRoot, ['log', '--format=%B%x1e', `${baseSha}..${headSha}`]);
  return out
    .split('\x1e')
    .map((msg) => msg.trim())
    .filter((msg) => msg.length > 0);
}
