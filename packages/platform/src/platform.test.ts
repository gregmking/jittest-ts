import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BoundedOutputBuffer,
  findFirstExisting,
  isMissingPathAtRevisionError,
  pathExists,
  spawnWithTimeout,
} from './index.js';

describe('BoundedOutputBuffer', () => {
  it('keeps head and tail and reports dropped bytes', () => {
    const buf = new BoundedOutputBuffer(4, 4);
    buf.push(Buffer.from('abcdef'));
    buf.push(Buffer.from('ghijkl'));
    expect(buf.droppedBytes).toBe(4);
    expect(buf.toString()).toBe('abcd\n[... 4 bytes truncated ...]\nijkl');
  });

  it('returns the full text when nothing is dropped', () => {
    const buf = new BoundedOutputBuffer(10, 10);
    buf.push(Buffer.from('hello'));
    expect(buf.toString()).toBe('hello');
  });
});

describe('spawnWithTimeout', () => {
  it('captures output and exit code', async () => {
    const res = await spawnWithTimeout(
      process.execPath,
      ['-e', 'console.log("hi"); process.exit(3)'],
      {
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 10_000,
      },
    );
    expect(res.exitCode).toBe(3);
    expect(res.stdout.trim()).toBe('hi');
    expect(res.timedOut).toBe(false);
  });

  it('kills runaway processes on timeout and bounds captured output', async () => {
    const res = await spawnWithTimeout(
      process.execPath,
      ['-e', 'for (;;) process.stdout.write("x".repeat(4096))'],
      {
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 1_000,
        outputHeadBytes: 1024,
        outputTailBytes: 1024,
      },
    );
    expect(res.timedOut).toBe(true);
    expect(res.stdout.length).toBeLessThan(4096);
    expect(res.droppedOutputBytes).toBeGreaterThan(0);
  }, 20_000);

  it('honors an abort signal', async () => {
    const controller = new AbortController();
    const pending = spawnWithTimeout(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort();
    }, 200);
    const res = await pending;
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
  }, 20_000);
});

describe('fs helpers', () => {
  it('detects existing paths', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jt-platform-'));
    try {
      await fs.writeFile(path.join(dir, 'b.txt'), 'x');
      expect(await pathExists(path.join(dir, 'b.txt'))).toBe(true);
      expect(await pathExists(path.join(dir, 'nope'))).toBe(false);
      expect(await findFirstExisting(dir, ['a.txt', 'b.txt'])).toBe(path.join(dir, 'b.txt'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('isMissingPathAtRevisionError', () => {
  it('distinguishes missing paths from other git failures', () => {
    expect(
      isMissingPathAtRevisionError({ stderr: "fatal: path 'src/x.ts' does not exist in 'abc123'" }),
    ).toBe(true);
    expect(
      isMissingPathAtRevisionError({ stderr: "fatal: path 'x' exists on disk, but not in 'HEAD'" }),
    ).toBe(true);
    expect(isMissingPathAtRevisionError({ stderr: 'fatal: invalid object name abc' })).toBe(false);
    expect(isMissingPathAtRevisionError(new Error('stdout maxBuffer length exceeded'))).toBe(false);
  });
});
