import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Upper bound for buffered git stdout (large monorepo diffs / blobs). */
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Config overrides that make git output canonical regardless of the caller's
 * global/system git configuration (quoting, prefixes, relative diffs, colors).
 */
export const CANONICAL_GIT_CONFIG: readonly string[] = [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.relative=false',
  '-c',
  'color.ui=false',
];

export interface RunGitOptions {
  maxBuffer?: number;
  signal?: AbortSignal;
}

/** Runs `git <args>` in `cwd` with canonical output config and returns stdout. */
export async function runGit(
  cwd: string,
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...CANONICAL_GIT_CONFIG, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
    windowsHide: true,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return stdout;
}

/** Synchronous variant of {@link runGit} (stderr is captured, not inherited). */
export function runGitSync(
  cwd: string,
  args: readonly string[],
  options: RunGitOptions = {},
): string {
  return execFileSync('git', [...CANONICAL_GIT_CONFIG, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function errorText(err: unknown): string {
  if (typeof err !== 'object' || err === null) return String(err);
  const e = err as { stderr?: unknown; message?: unknown };
  const stderr =
    typeof e.stderr === 'string'
      ? e.stderr
      : Buffer.isBuffer(e.stderr)
        ? e.stderr.toString('utf8')
        : '';
  const message = typeof e.message === 'string' ? e.message : '';
  return `${stderr}\n${message}`;
}

/**
 * True when a `git show <rev>:<path>` failure means "this path does not exist at that revision"
 * (as opposed to a bad revision, a missing git binary, or an exceeded buffer).
 */
export function isMissingPathAtRevisionError(err: unknown): boolean {
  const text = errorText(err);
  return /does not exist in '|exists on disk, but not in '|path '.*' does not exist/i.test(text);
}
