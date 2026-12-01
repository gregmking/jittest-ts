import { describe, expect, it } from 'vitest';
import { SANDBOX_NET_BLOCKED_CODE } from '@jittest-ts/core';
import {
  buildSanitizedEnv,
  classifyVitestExecution,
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
