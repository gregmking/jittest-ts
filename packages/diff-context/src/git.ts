import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_GIT_BUFFER = 32 * 1024 * 1024; // 32 MiB

export async function runGit(repoRoot: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: repoRoot,
    maxBuffer: MAX_GIT_BUFFER,
    windowsHide: true,
  });
  return stdout;
}

export function getFileAtRevisionSync(
  repoRoot: string,
  sha: string,
  posixRelativePath: string,
): string | undefined {
  try {
    return execFileSync('git', ['show', `${sha}:${posixRelativePath}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
}

export async function resolveCommitSha(repoRoot: string, ref: string): Promise<string> {
  const out = await runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
  return out.trim();
}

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
    baseSha,
    headSha,
  ]);
}

export async function getFileAtRevision(
  repoRoot: string,
  sha: string,
  posixRelativePath: string,
): Promise<string | undefined> {
  try {
    return await runGit(repoRoot, ['show', `${sha}:${posixRelativePath}`]);
  } catch {
    return undefined;
  }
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
