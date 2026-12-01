import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const isWindows = process.platform === 'win32';

/**
 * Bounded capture buffer that keeps the first `headBytes` and last `tailBytes` of a stream
 * and counts everything dropped in between, so runaway output can never exhaust host memory.
 */
export class BoundedOutputBuffer {
  private readonly head: Buffer[] = [];
  private headSize = 0;
  private tail: Buffer[] = [];
  private tailSize = 0;
  private dropped = 0;

  constructor(
    private readonly headBytes: number,
    private readonly tailBytes: number,
  ) {}

  push(chunk: Buffer): void {
    let rest = chunk;
    if (this.headSize < this.headBytes) {
      const take = Math.min(this.headBytes - this.headSize, rest.length);
      this.head.push(rest.subarray(0, take));
      this.headSize += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailSize += rest.length;
    while (this.tailSize > this.tailBytes && this.tail.length > 0) {
      const first = this.tail[0]!;
      const excess = this.tailSize - this.tailBytes;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailSize -= first.length;
        this.dropped += first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailSize -= excess;
        this.dropped += excess;
      }
    }
  }

  get droppedBytes(): number {
    return this.dropped;
  }

  toString(): string {
    const headText = Buffer.concat(this.head).toString('utf8');
    const tailText = Buffer.concat(this.tail).toString('utf8');
    if (this.dropped === 0) return headText + tailText;
    return `${headText}\n[... ${this.dropped} bytes truncated ...]\n${tailText}`;
  }
}

/** Kills a process and all of its descendants (best effort, never throws). */
export async function killProcessTree(pid: number): Promise<void> {
  if (isWindows) {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } catch {
      // Process may have already exited
    }
    return;
  }
  try {
    // Negative pid targets the whole process group (requires `detached: true` at spawn).
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process may have already exited
    }
  }
}

export interface SpawnWithTimeoutOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Bytes kept from the start and from the end of each stream (default 64 KiB each). */
  outputHeadBytes?: number;
  outputTailBytes?: number;
}

export interface SpawnResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  droppedOutputBytes: number;
}

const DEFAULT_CAPTURE_BYTES = 64 * 1024;

/**
 * Spawns a process with a hard wall-clock timeout that kills the entire process tree,
 * bounded stdout/stderr capture, and optional cooperative cancellation.
 */
export function spawnWithTimeout(
  command: string,
  args: readonly string[],
  options: SpawnWithTimeoutOptions,
): Promise<SpawnResult> {
  const start = performance.now();
  const headBytes = options.outputHeadBytes ?? DEFAULT_CAPTURE_BYTES;
  const tailBytes = options.outputTailBytes ?? DEFAULT_CAPTURE_BYTES;

  return new Promise<SpawnResult>((resolve) => {
    const stdout = new BoundedOutputBuffer(headBytes, tailBytes);
    const stderr = new BoundedOutputBuffer(headBytes, tailBytes);
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !isWindows,
    });

    const kill = (): void => {
      if (child.pid !== undefined) {
        void killProcessTree(child.pid);
      } else {
        child.kill('SIGKILL');
      }
    };

    const onAbort = (): void => {
      aborted = true;
      kill();
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const finish = (exitCode: number | null, extraStderr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const stderrText = stderr.toString();
      resolve({
        exitCode,
        timedOut,
        aborted,
        durationMs: Math.round(performance.now() - start),
        stdout: stdout.toString(),
        stderr: extraStderr ? `${stderrText}\n${extraStderr}` : stderrText,
        droppedOutputBytes: stdout.droppedBytes + stderr.droppedBytes,
      });
    };

    child.on('close', (code) => {
      finish(code);
    });
    child.on('error', (err) => {
      finish(1, err.message);
    });
  });
}

/**
 * Runs a package-manager CLI (`pnpm`, `npm`, `yarn`). On Windows, `.cmd` shims must be
 * launched through `cmd.exe` (Node refuses to spawn them directly since CVE-2024-27980).
 * Arguments are fixed internal constants, never user input.
 */
export async function execPackageManager(
  command: 'pnpm' | 'npm' | 'yarn',
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const options = { cwd, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true };
  if (isWindows) {
    await execFileAsync('cmd.exe', ['/d', '/s', '/c', `${command}.cmd`, ...args], options);
  } else {
    await execFileAsync(command, [...args], options);
  }
}

/** Extracts combined stdout/stderr text from an `execFile` rejection. */
export function execErrorOutput(err: unknown): string {
  if (typeof err !== 'object' || err === null) return String(err);
  const e = err as { stdout?: unknown; stderr?: unknown };
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf8') : '';
  return `${asText(e.stdout)}\n${asText(e.stderr)}`;
}
