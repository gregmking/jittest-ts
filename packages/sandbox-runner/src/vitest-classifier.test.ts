import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SANDBOX_NET_BLOCKED_CODE } from '@jittest-ts/core';
import {
  buildSanitizedEnv,
  classifyStructuredError,
  classifyVitestExecution,
  createPathRedactor,
  generateNetworkGuardSetupSource,
  generateStructuredReporterSource,
  generateVitestOverlayConfigSource,
  isStructuredVitestReport,
  withRealpathVariants,
  findTopUserFrame,
  parseStackFrames,
  shouldUseFastNodeModulesLink,
} from './index.js';

describe('shouldUseFastNodeModulesLink', () => {
  it('blocks fast-linking when caller lockfile diverges from historical (base, head) lockfiles', () => {
    expect(
      shouldUseFastNodeModulesLink({
        cleanInstall: false,
        callerHasNodeModules: true,
        hasLockfile: true,
        callerLockfileHash: 'hash-current-head',
        baseLockfileHash: 'hash-old-commit',
        headLockfileHash: 'hash-old-commit',
      }),
    ).toBe(false);
  });

  it('allows fast-linking only when caller, base, and head lockfile hashes all match', () => {
    expect(
      shouldUseFastNodeModulesLink({
        cleanInstall: false,
        callerHasNodeModules: true,
        hasLockfile: true,
        callerLockfileHash: 'hash-same',
        baseLockfileHash: 'hash-same',
        headLockfileHash: 'hash-same',
      }),
    ).toBe(true);

    expect(
      shouldUseFastNodeModulesLink({
        cleanInstall: true,
        callerHasNodeModules: true,
        hasLockfile: true,
        callerLockfileHash: 'hash-same',
        baseLockfileHash: 'hash-same',
        headLockfileHash: 'hash-same',
      }),
    ).toBe(false);
  });
});

describe('buildSanitizedEnv', () => {
  it('strips LLM, cloud, and VCS secrets while retaining runtime essentials', () => {
    const env = buildSanitizedEnv({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      GITHUB_TOKEN: 'ghp_secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      HOME: '/home/dev',
    });

    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/dev');
    expect(env.NODE_ENV).toBe('test');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});

describe('parseStackFrames & findTopUserFrame', () => {
  it('identifies top user frame inside SUT vs inside __ephemeral_catch__', () => {
    const sutStack = [
      'TypeError: Cannot read properties of null (reading "toLowerCase")',
      '    at normalize (C:\\tmp\\run\\head\\src\\pricing.ts:14:15)',
      '    at C:\\tmp\\run\\head\\__ephemeral_catch__\\cand1.test.ts:6:5',
      '    at file:///C:/repo/node_modules/vitest/dist/chunk.js:100:12',
    ].join('\n');

    const topSut = findTopUserFrame(sutStack, '__ephemeral_catch__/cand1.test.ts');
    expect(topSut).toBeDefined();
    expect(topSut?.isInsideCandidateTest).toBe(false);
    expect(topSut?.isNodeModules).toBe(false);
    expect(topSut?.filePath).toContain('src/pricing.ts');
    expect(topSut?.line).toBe(14);

    const testBugStack = [
      'TypeError: Cannot read properties of null (reading "foo")',
      '    at C:\\tmp\\run\\head\\__ephemeral_catch__\\cand2.test.ts:8:12',
      '    at node:internal/timers:512:7',
    ].join('\n');

    const topTest = findTopUserFrame(testBugStack, '__ephemeral_catch__/cand2.test.ts');
    expect(topTest).toBeDefined();
    expect(topTest?.isInsideCandidateTest).toBe(true);
    expect(parseStackFrames(testBugStack)).toHaveLength(1); // skips node:internal
  });
});

describe('classifyVitestExecution', () => {
  it('classifies hard timeout and blocked network errors as SANDBOX_VIOLATION', () => {
    const timedOut = classifyVitestExecution({
      revision: 'head',
      sha: 'bbbb',
      runIndex: 1,
      exitCode: null,
      timedOut: true,
      durationMs: 30_000,
      stdout: '',
      stderr: '',
      report: null,
      candidateCode: 'it("hangs", () => { while (true) {} });',
    });
    expect(timedOut.outcome).toBe('SANDBOX_VIOLATION');
    expect(timedOut.timedOut).toBe(true);

    const netBlocked = classifyVitestExecution({
      revision: 'base',
      sha: 'aaaa',
      runIndex: 1,
      exitCode: 1,
      timedOut: false,
      durationMs: 200,
      stdout: '',
      stderr: `SandboxNetworkBlockedError: [${SANDBOX_NET_BLOCKED_CODE}] Outbound fetch blocked`,
      report: null,
      candidateCode: 'it("fetches", async () => { await fetch("https://example.com"); });',
    });
    expect(netBlocked.outcome).toBe('SANDBOX_VIOLATION');
  });

  it('distinguishes ASSERTION_FAILURE, SUT_RUNTIME_CRASH, and test-body COLLECTION_OR_SETUP_ERROR', () => {
    const assertionRes = classifyVitestExecution({
      revision: 'head',
      sha: 'bbbb',
      runIndex: 1,
      exitCode: 1,
      timedOut: false,
      durationMs: 180,
      stdout: '',
      stderr: '',
      candidateCode: 'it("checks", () => { expect(1).toBe(2); });',
      report: {
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 1,
        testResults: [
          {
            status: 'failed',
            assertionResults: [
              {
                title: 'checks',
                status: 'failed',
                failureMessages: [
                  'AssertionError: expected 1 to be 2\n    at __ephemeral_catch__/c1.test.ts:2:15',
                ],
              },
            ],
          },
        ],
      },
    });
    expect(assertionRes.outcome).toBe('ASSERTION_FAILURE');

    const sutCrashRes = classifyVitestExecution({
      revision: 'head',
      sha: 'bbbb',
      runIndex: 1,
      exitCode: 1,
      timedOut: false,
      durationMs: 180,
      stdout: '',
      stderr: '',
      candidateCode: 'it("crashes sut", () => { expect(fn(null)).toBe(""); });',
      report: {
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 1,
        testResults: [
          {
            status: 'failed',
            assertionResults: [
              {
                title: 'crashes sut',
                status: 'failed',
                failureMessages: [
                  'TypeError: Cannot read properties of null\n    at fn (/tmp/head/src/fn.ts:4:10)\n    at /tmp/head/__ephemeral_catch__/c2.test.ts:2:20',
                ],
              },
            ],
          },
        ],
      },
    });
    expect(sutCrashRes.outcome).toBe('SUT_RUNTIME_CRASH');

    const testBugRes = classifyVitestExecution({
      revision: 'head',
      sha: 'bbbb',
      runIndex: 1,
      exitCode: 1,
      timedOut: false,
      durationMs: 180,
      stdout: '',
      stderr: '',
      candidateCode: 'it("bugs test", () => { (null as any).boom(); });',
      report: {
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 1,
        testResults: [
          {
            status: 'failed',
            assertionResults: [
              {
                title: 'bugs test',
                status: 'failed',
                failureMessages: [
                  'TypeError: Cannot read properties of null\n    at /tmp/head/__ephemeral_catch__/c3.test.ts:1:38',
                ],
              },
            ],
          },
        ],
      },
    });
    expect(testBugRes.outcome).toBe('COLLECTION_OR_SETUP_ERROR');
  });
});

describe('structured reporter classification', () => {
  const base = {
    revision: 'head' as const,
    sha: 'bbbb',
    runIndex: 1,
    exitCode: 1,
    timedOut: false,
    durationMs: 10,
    stdout: '',
    stderr: '',
    report: null,
    candidateCode: 'expect(1)',
    candidateFileHint: '__ephemeral_catch__/c-r1-abc.test.ts',
  };

  it('treats an SUT TypeError whose message mimics an assertion as SUT_RUNTIME_CRASH', () => {
    const receipt = classifyVitestExecution({
      ...base,
      structured: {
        version: 1,
        suiteErrors: [],
        unhandledErrors: [],
        tests: [
          {
            fullName: 'parses',
            state: 'fail',
            errors: [
              {
                name: 'TypeError',
                message: 'Expected input to be a string',
                stack:
                  'TypeError: Expected input to be a string\n    at parse (/w/head/src/a.ts:3:9)\n    at /w/head/__ephemeral_catch__/c-r1-abc.test.ts:4:5',
              },
            ],
          },
        ],
      },
    });
    expect(receipt.outcome).toBe('SUT_RUNTIME_CRASH');
    expect(receipt.errors[0]?.topUserFrame?.filePath).toBe('/w/head/src/a.ts');
  });

  it('uses AssertionError/showDiff metadata and preserves actual/expected', () => {
    const err = classifyStructuredError({
      name: 'AssertionError',
      message: 'expected 1 to be 2',
      actual: '1',
      expected: '2',
      showDiff: true,
    });
    expect(err.classification).toBe('ASSERTION_FAILURE');
    expect(err).toMatchObject({ actual: '1', expected: '2' });
  });

  it('maps permission-model denials and suite errors appropriately', () => {
    expect(
      classifyStructuredError({ name: 'Error', code: 'ERR_ACCESS_DENIED' }, undefined, true)
        .classification,
    ).toBe('SANDBOX_VIOLATION');
    const receipt = classifyVitestExecution({
      ...base,
      structured: {
        version: 1,
        tests: [],
        suiteErrors: [{ name: 'Error', message: 'Failed to load url ../src/missing.js' }],
        unhandledErrors: [],
      },
    });
    expect(receipt.outcome).toBe('COLLECTION_OR_SETUP_ERROR');
    expect(receipt.errors[0]?.message).toContain('Failed to load url');
  });

  it('counts tests and passes cleanly from structured data', () => {
    const receipt = classifyVitestExecution({
      ...base,
      exitCode: 0,
      structured: {
        version: 1,
        tests: [{ fullName: 'ok', state: 'pass', errors: [] }],
        suiteErrors: [],
        unhandledErrors: [],
      },
    });
    expect(receipt.outcome).toBe('PASS');
    expect(receipt.numTotalTests).toBe(1);
  });
});

describe('generated sandbox sources', () => {
  it('overlay forces determinism-preserving settings and wires the structured reporter', () => {
    const src = generateVitestOverlayConfigSource({
      candidateTestAbsPath: '/w/pkg/__ephemeral_catch__/c.test.ts',
      networkGuardAbsPath: '/w/pkg/__ephemeral_catch__/c.guard.mjs',
      reporterAbsPath: '/w/pkg/__ephemeral_catch__/c.reporter.mjs',
      reporterOutputAbsPath: '/w/run/report.json',
      jsonReportOutputAbsPath: '/w/run/vitest.json',
      packageRootAbsPath: '/w/pkg',
      worktreeRootAbsPath: '/w',
      callerRepoRootAbsPath: '/repo',
      testTimeoutMs: 5000,
      workerExecArgv: ['--permission'],
    });
    for (const fragment of [
      'retry: 0',
      'allowOnly: false',
      'enabled: false',
      'shuffle: false',
      'reporters: [[REPORTER',
      "'json'",
      '"--permission"',
    ]) {
      expect(src).toContain(fragment);
    }
    expect(src).not.toContain('workspace: undefined');
    expect(src).not.toContain('projects: undefined');
  });

  it('overlay omits workspace/projects keys (Vitest 4 compat) and avoids poolOptions unless workerExecArgv is set', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jt-overlay-'));
    try {
      const targetConfig = path.join(dir, 'vitest.config.mjs');
      await fs.writeFile(
        targetConfig,
        `export default { test: { projects: [{ root: '.' }], workspace: ['./a'], globals: true } };\n`,
        'utf8',
      );

      const overlayPath = path.join(dir, 'overlay.mjs');
      await fs.writeFile(
        overlayPath,
        generateVitestOverlayConfigSource({
          targetVitestConfigAbsPath: targetConfig,
          candidateTestAbsPath: path.join(dir, 'c.test.ts'),
          networkGuardAbsPath: path.join(dir, 'c.guard.mjs'),
          reporterAbsPath: path.join(dir, 'c.reporter.mjs'),
          reporterOutputAbsPath: path.join(dir, 'report.json'),
          jsonReportOutputAbsPath: path.join(dir, 'vitest.json'),
          packageRootAbsPath: dir,
          worktreeRootAbsPath: dir,
          callerRepoRootAbsPath: dir,
          testTimeoutMs: 5000,
        }),
        'utf8',
      );

      const mod = (await import(pathToFileURL(overlayPath).href)) as {
        default: (env: { command: string; mode: string }) => Promise<{
          test: Record<string, unknown>;
        }>;
      };
      const resolved = await mod.default({ command: 'serve', mode: 'test' });
      // Vitest 4 throws a startup error if `'workspace' in config.test` is true, even if undefined!
      expect('workspace' in resolved.test).toBe(false);
      expect('projects' in resolved.test).toBe(false);
      expect('poolOptions' in resolved.test).toBe(false);
      expect(resolved.test.globals).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('network guard covers dns and udp and can disable loopback', () => {
    const src = generateNetworkGuardSetupSource({ allowLoopback: false });
    expect(src).toContain('const ALLOW_LOOPBACK = false;');
    expect(src).toContain('guardResolver(dns, name)');
    expect(src).toContain('dgram.Socket.prototype.send');
    expect(generateStructuredReporterSource()).toContain('onFinished(files = [], errors = [])');
  });
});

describe('review fixes: access-denied gating, reporter API, realpath redaction', () => {
  it('treats ERR_ACCESS_DENIED from the SUT as ordinary failure when strict-fs is off', () => {
    const sutAuthError = {
      name: 'Error',
      message: 'ERR_ACCESS_DENIED: user lacks role admin',
      code: 'ERR_ACCESS_DENIED',
      stack:
        'Error: ERR_ACCESS_DENIED: user lacks role admin\n    at authorize (/w/head/src/auth.ts:9:11)\n    at /w/head/__ephemeral_catch__/c-r1.test.ts:4:5',
    };
    expect(classifyStructuredError(sutAuthError).classification).toBe('SUT_RUNTIME_CRASH');
    expect(classifyStructuredError(sutAuthError, undefined, true).classification).toBe(
      'SANDBOX_VIOLATION',
    );

    const receipt = classifyVitestExecution({
      revision: 'head',
      sha: 'bbbb',
      runIndex: 1,
      exitCode: 1,
      timedOut: false,
      durationMs: 5,
      stdout: 'log: ERR_ACCESS_DENIED for guest',
      stderr: '',
      report: null,
      candidateCode: 'expect(1)',
      structured: {
        version: 1,
        suiteErrors: [],
        unhandledErrors: [],
        tests: [{ fullName: 'denies guests', state: 'fail', errors: [sutAuthError] }],
      },
    });
    expect(receipt.outcome).toBe('SUT_RUNTIME_CRASH');
  });

  it('structured reporter supports the onTestRunEnd API (TestModule/TestCase)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jt-reporter-'));
    try {
      const reporterFile = path.join(dir, 'reporter.mjs');
      const outFile = path.join(dir, 'out.json');
      await fs.writeFile(reporterFile, generateStructuredReporterSource());
      const mod = (await import(pathToFileURL(reporterFile).href)) as {
        default: new (o: { outputFile: string }) => {
          onTestRunEnd(modules: unknown[], errors: unknown[]): void;
        };
      };
      const reporter = new mod.default({ outputFile: outFile });
      const testCase = {
        fullName: 'suite > fails',
        result: () => ({
          state: 'failed',
          errors: [
            { name: 'AssertionError', message: 'x', actual: 1, expected: 2, showDiff: true },
          ],
        }),
      };
      reporter.onTestRunEnd(
        [
          {
            errors: () => [{ name: 'Error', message: 'hook failed' }],
            children: { allTests: () => [testCase], allSuites: () => [] },
          },
        ],
        [],
      );
      const written = JSON.parse(await fs.readFile(outFile, 'utf8')) as Record<string, unknown>;
      expect(isStructuredVitestReport(written)).toBe(true);
      expect(written).toMatchObject({
        tests: [
          {
            fullName: 'suite > fails',
            state: 'fail',
            errors: [{ name: 'AssertionError', actual: '1', expected: '2', showDiff: true }],
          },
        ],
        suiteErrors: [{ message: 'hook failed' }],
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('adds realpath spellings of redacted paths', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jt-realpath-')));
    try {
      const target = path.join(dir, 'target');
      const link = path.join(dir, 'link');
      await fs.mkdir(target);
      await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      const out = await withRealpathVariants([
        { path: link, placeholder: '<worktree>' },
        { path: 'nonce-abc', placeholder: 'stable' },
      ]);
      expect(out).toContainEqual({ path: target, placeholder: '<worktree>' });
      expect(out).toHaveLength(3);
      const scrub = createPathRedactor(out);
      expect(scrub(`at ${target.replaceAll('\\', '/')}/src/a.ts:1:1`)).toBe(
        'at <worktree>/src/a.ts:1:1',
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
