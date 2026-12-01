import { execFile, execFileSync, spawn } from 'node:child_process';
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

/**
 * Reads many blobs at one revision through a single `git cat-file --batch` process.
 * Paths that do not exist at `rev` are omitted from the result. Contents are decoded as UTF-8.
 */
export async function readBlobsAtRevision(
  cwd: string,
  rev: string,
  posixPaths: readonly string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const unique = [...new Set(posixPaths)].filter((p) => !p.includes('\n'));
  if (unique.length === 0) return result;

  const stdout = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn('git', [...CANONICAL_GIT_CONFIG, 'cat-file', '--batch'], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else
        reject(
          new Error(
            `git cat-file --batch exited with ${code}: ${Buffer.concat(errChunks).toString('utf8')}`,
          ),
        );
    });
    child.stdin.end(unique.map((p) => `${rev}:${p}\n`).join(''));
  });

  // Output per request: "<oid> <type> <size>\n<content>\n" or "<spec> missing\n" / "<spec> ambiguous\n".
  let offset = 0;
  for (const requested of unique) {
    const headerEnd = stdout.indexOf(0x0a, offset);
    if (headerEnd === -1) break;
    const header = stdout.subarray(offset, headerEnd).toString('utf8');
    offset = headerEnd + 1;
    const match = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!match) continue; // missing / ambiguous: no content follows
    const size = Number.parseInt(match[2]!, 10);
    if (match[1] === 'blob') {
      result.set(requested, stdout.subarray(offset, offset + size).toString('utf8'));
    }
    offset += size + 1; // content + trailing newline
  }
  return result;
}
