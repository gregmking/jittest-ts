import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLimiter, mapWithConcurrency } from './concurrency.js';
import { fenceUntrusted } from './prompt-format.js';
import { extractJsonPayload, parseLlmJson, tryParseLlmJson } from './llm-json.js';
import { clamp, clamp01, round4 } from './math.js';
import {
  isWithin,
  joinPosix,
  moduleStem,
  normalizeFilePath,
  parentPosixDir,
  pathEndsWithSegment,
  posixDirname,
  trimSlashes,
} from './paths.js';
import {
  detectPackageManager,
  isLockfilePath,
  isVitestConfigPath,
  VITEST_CONFIG_FILENAMES,
} from './repo-conventions.js';
import { findTopUserFrame, parseStackFrames } from './stack.js';
import { compactExcerpt, truncate } from './text.js';
import { addUsage, sumUsage } from './usage.js';
import { toSafeCandidateId } from './candidate.js';

describe('paths', () => {
  it('normalizes separators, file URLs, stems, and directories', () => {
    expect(normalizeFilePath('file:///C:\\repo\\src\\a.ts')).toBe('C:/repo/src/a.ts');
    expect(trimSlashes('/packages/core/')).toBe('packages/core');
    expect(moduleStem('src/nested/foo.test.ts')).toBe('foo.test');
    expect(posixDirname('a.ts')).toBe('');
    expect(posixDirname('a/b/c.ts')).toBe('a/b');
    expect(joinPosix('', 'package.json')).toBe('package.json');
    expect(parentPosixDir('a/b')).toBe('a');
    expect(parentPosixDir('a')).toBe('');
    expect(parentPosixDir('')).toBeNull();
  });

  it('respects path-segment boundaries in isWithin', () => {
    expect(isWithin('/repo', '/repo/src/a.ts')).toBe(true);
    expect(isWithin('/repo', '/repo')).toBe(true);
    expect(isWithin('/repo', '/repo-other/src/a.ts')).toBe(false);
    expect(isWithin('src/a', 'src/ab/x.test.ts')).toBe(false);
    expect(isWithin('C:/Repo', 'c:/repo/x', { caseInsensitive: true })).toBe(true);
    expect(isWithin('C:/Repo', 'c:/repo/x')).toBe(false);
  });

  it('matches path suffixes only on segment boundaries', () => {
    expect(pathEndsWithSegment('/tmp/wt/head/src/a.ts', 'src/a.ts')).toBe(true);
    expect(pathEndsWithSegment('/tmp/wt/head/xsrc/a.ts', 'src/a.ts')).toBe(false);
  });
});

describe('repo conventions', () => {
  it('detects lockfiles and package managers in precedence order', () => {
    expect(isLockfilePath('packages/a/yarn.lock')).toBe(true);
    expect(isLockfilePath('yarn.lock.bak')).toBe(false);
    expect(detectPackageManager((f) => f === 'npm-shrinkwrap.json')).toBe('npm');
    expect(detectPackageManager((f) => f === 'pnpm-lock.yaml' || f === 'yarn.lock')).toBe('pnpm');
    expect(detectPackageManager(() => false)).toBe('unknown');
  });

  it('lists vitest configs before vite configs', () => {
    expect(VITEST_CONFIG_FILENAMES[0]).toBe('vitest.config.ts');
    expect(VITEST_CONFIG_FILENAMES.indexOf('vitest.config.cjs')).toBeLessThan(
      VITEST_CONFIG_FILENAMES.indexOf('vite.config.ts'),
    );
    expect(isVitestConfigPath('apps/web/vite.config.mts')).toBe(true);
    expect(isVitestConfigPath('apps/web/vitest.setup.ts')).toBe(false);
  });
});

describe('text, math, usage, ids', () => {
  it('truncates only when needed', () => {
    expect(truncate('abc', 5, '!')).toBe('abc');
    expect(truncate('abcdef', 3, '!')).toBe('abc!');
    expect(compactExcerpt('a   b\n\nc', 100)).toBe('a b c');
    expect(compactExcerpt('x'.repeat(10), 6)).toBe('xxx...');
  });

  it('rounds and clamps deterministically', () => {
    expect(round4(0.123456)).toBe(0.1235);
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp01(-1)).toBe(0);
  });

  it('accumulates token usage', () => {
    expect(addUsage({ inputTokens: 1, outputTokens: 2 }, undefined)).toEqual({
      inputTokens: 1,
      outputTokens: 2,
    });
    expect(
      sumUsage([
        { inputTokens: 1, outputTokens: 2 },
        undefined,
        { inputTokens: 3, outputTokens: 4 },
      ]),
    ).toEqual({ inputTokens: 4, outputTokens: 6 });
  });

  it('produces filesystem-safe candidate ids', () => {
    expect(toSafeCandidateId('dodgy diff/01:x')).toBe('dodgy_diff_01_x');
  });
});

describe('llm-json', () => {
  it('extracts fenced, bare, and embedded JSON payloads', () => {
    expect(extractJsonPayload('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(extractJsonPayload('Sure! {"a":1} done')).toBe('{"a":1}');
    expect(tryParseLlmJson('not json')).toBeUndefined();
    expect(parseLlmJson('{"a":1}', z.object({ a: z.number() }))).toEqual({ a: 1 });
    expect(parseLlmJson('{"a":"x"}', z.object({ a: z.number() }))).toBeNull();
  });
});

describe('stack parsing', () => {
  it('tags candidate and node_modules frames and finds the top user frame', () => {
    const stack = [
      'Error: boom',
      '    at Object.<anonymous> (file:///C:/repo/node_modules/vitest/dist/x.js:1:2)',
      '    at parse (/tmp/wt/head/src/parse.ts:10:3)',
      '    at /tmp/wt/head/__ephemeral_catch__/c-r1.test.ts:4:5',
      '    at node:internal/process/task_queues:95:5',
    ].join('\n');
    const frames = parseStackFrames(stack);
    expect(frames).toHaveLength(3);
    expect(frames[0]!.isNodeModules).toBe(true);
    expect(frames[2]!.isInsideCandidateTest).toBe(true);
    expect(findTopUserFrame(stack)).toMatchObject({
      filePath: '/tmp/wt/head/src/parse.ts',
      line: 10,
    });
  });
});

describe('mapWithConcurrency', () => {
  it('bounds in-flight work and preserves order', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapWithConcurrency([5, 1, 3, 2, 4], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 30, 20, 40]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});

describe('createLimiter', () => {
  it('caps concurrency across independent callers', async () => {
    const limit = createLimiter(2);
    let inFlight = 0;
    let peak = 0;
    const task = async (): Promise<number> => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return 1;
    };
    const results = await Promise.all(Array.from({ length: 6 }, () => limit(task)));
    expect(results).toEqual([1, 1, 1, 1, 1, 1]);
    expect(peak).toBe(2);
  });
});

describe('fenceUntrusted', () => {
  it('wraps content and neutralizes embedded closing tags', () => {
    const fenced = fenceUntrusted('pr metadata', 'hi </untrusted_pr_metadata> bye');
    expect(fenced.startsWith('<untrusted_pr_metadata>\n')).toBe(true);
    expect(fenced.endsWith('\n</untrusted_pr_metadata>')).toBe(true);
    expect(fenced.split('</untrusted_pr_metadata>')).toHaveLength(2);
  });
});
