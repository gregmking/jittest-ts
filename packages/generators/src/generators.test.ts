import { describe, expect, it } from 'vitest';
import {
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type GeneratedCandidate,
} from '@jittest-ts/core';
import { MockLlmClient } from '@jittest-ts/llm';
import {
  buildGenerationPrompt,
  computeEphemeralImportHints,
  deduplicateCandidates,
  generateCandidates,
  parseGeneratedCandidatesResponse,
  parseRepairedCodeResponse,
  verifyCandidateWithBaseRepair,
} from './index.js';

function makeDiffContext(): DiffContextBundle {
  return {
    schemaVersion: '1.0',
    repoRoot: '/repo',
    baseSha: '1111111',
    headSha: '2222222',
    extractedAt: '2026-12-01T12:00:00.000Z',
    changeMetadata: {
      prTitle: 'SECRET_PR_TITLE_REFACTOR_CLAMP',
      prBody: 'SECRET_PR_BODY_INTENT_ONLY',
      commitMessages: ['SECRET_COMMIT_MSG_123'],
    },
    owningPackages: [
      {
        name: '@demo/math',
        rootDir: '/repo/packages/math',
        relativeRootDir: 'packages/math',
        packageManager: 'pnpm',
      },
    ],
    changedFiles: [
      {
        path: 'packages/math/src/clamp.ts',
        status: 'modified',
        category: 'source',
        hunks: [
          {
            oldStart: 1,
            oldCount: 3,
            newStart: 1,
            newCount: 3,
            addedLines: ['  if (val > max) return max;', '  return val;'],
            removedLines: ['  return Math.min(max, Math.max(min, val));'],
          },
        ],
      },
    ],
    changedSymbols: [
      {
        name: 'clamp',
        qualifiedName: 'clamp',
        kind: 'function',
        filePath: 'packages/math/src/clamp.ts',
        exported: true,
        status: 'modified',
        baseSignature: '(val: number, min: number, max: number) => number',
        headSignature: '(val: number, min: number, max: number) => number',
        signatureChanged: false,
        baseRange: { start: 1, end: 3 },
        headRange: { start: 1, end: 4 },
        eligibleForCatchingTest: true,
      },
    ],
    referencedTypes: [],
    relatedTestFiles: [],
    lockfileChanged: false,
  };
}

function makeReceipt(
  baseOutcome: CandidateVerificationReceipt['baseRuns'][0]['outcome'],
  headOutcome?: CandidateVerificationReceipt['headRuns'][0]['outcome'],
  baseErrMsg = 'Cannot find module "../src/clmp.js"',
): CandidateVerificationReceipt {
  const verdict =
    baseOutcome === 'PASS' && headOutcome === 'ASSERTION_FAILURE'
      ? 'VERIFIED_WEAK_CATCH'
      : baseOutcome === 'PASS' && headOutcome === 'PASS'
        ? 'NO_CATCH'
        : 'INVALID_CANDIDATE';

  return {
    schemaVersion: '1.0',
    candidateId: 'cand-1',
    candidateFilePath: '__ephemeral_catch__/cand-1.test.ts',
    baseSha: '1111111',
    headSha: '2222222',
    backend: 'local-worktree',
    verdict,
    verdictReason: `base=${baseOutcome}`,
    determinism: { runsPerRevision: 1, baseConsistent: true, headConsistent: true },
    baseRuns: [
      {
        revision: 'base',
        sha: '1111111',
        runIndex: 1,
        outcome: baseOutcome,
        exitCode: baseOutcome === 'PASS' ? 0 : 1,
        timedOut: false,
        durationMs: 20,
        numTotalTests: baseOutcome === 'COLLECTION_OR_SETUP_ERROR' ? 0 : 1,
        numPassedTests: baseOutcome === 'PASS' ? 1 : 0,
        numFailedTests:
          baseOutcome === 'PASS' || baseOutcome === 'COLLECTION_OR_SETUP_ERROR' ? 0 : 1,
        suspiciousZeroAssertions: false,
        errors:
          baseOutcome === 'PASS'
            ? []
            : [
                {
                  name: 'Error',
                  message: baseErrMsg,
                  classification:
                    baseOutcome === 'COLLECTION_OR_SETUP_ERROR'
                      ? 'COLLECTION_OR_SETUP_ERROR'
                      : 'ASSERTION_FAILURE',
                },
              ],
        stdoutExcerpt: '',
        stderrExcerpt: baseOutcome === 'PASS' ? '' : baseErrMsg,
      },
    ],
    headRuns:
      headOutcome === undefined
        ? []
        : [
            {
              revision: 'head',
              sha: '2222222',
              runIndex: 1,
              outcome: headOutcome,
              exitCode: headOutcome === 'PASS' ? 0 : 1,
              timedOut: false,
              durationMs: 25,
              numTotalTests: 1,
              numPassedTests: headOutcome === 'PASS' ? 1 : 0,
              numFailedTests: headOutcome === 'PASS' ? 0 : 1,
              suspiciousZeroAssertions: false,
              errors:
                headOutcome === 'PASS'
                  ? []
                  : [
                      {
                        name: 'AssertionError',
                        message: 'SECRET_HEAD_FAILURE_MUST_NEVER_LEAK',
                        classification: 'ASSERTION_FAILURE',
                      },
                    ],
              stdoutExcerpt: 'SECRET_HEAD_STDOUT_MUST_NEVER_LEAK',
              stderrExcerpt: 'SECRET_HEAD_STDERR_MUST_NEVER_LEAK',
            },
          ],
    verifiedAt: '2026-12-01T12:00:00.000Z',
  };
}

describe('@jittest-ts/generators', () => {
  it('computes accurate relative import hints for monorepo packages', () => {
    const ctx = makeDiffContext();
    const hints = computeEphemeralImportHints(ctx, 'packages/math');
    expect(hints).toEqual([
      {
        sourcePath: 'packages/math/src/clamp.ts',
        importSpecifier: '../src/clamp.js',
      },
    ]);
  });

  it('strictly withholds changeMetadata in dodgy-diff prompts and includes it in intent-aware prompts', () => {
    const ctx = makeDiffContext();
    const dodgy = buildGenerationPrompt({
      strategy: 'dodgy-diff',
      diffContext: ctx,
      maxCandidates: 2,
      packageRelativeDir: 'packages/math',
    });
    const intent = buildGenerationPrompt({
      strategy: 'intent-aware',
      diffContext: ctx,
      maxCandidates: 2,
      packageRelativeDir: 'packages/math',
    });

    expect(dodgy.userPrompt).not.toContain('SECRET_PR_TITLE_REFACTOR_CLAMP');
    expect(dodgy.userPrompt).not.toContain('SECRET_PR_BODY_INTENT_ONLY');
    expect(dodgy.userPrompt).not.toContain('SECRET_COMMIT_MSG_123');
    expect(dodgy.userPrompt).toContain('../src/clamp.js');

    expect(intent.userPrompt).toContain('SECRET_PR_TITLE_REFACTOR_CLAMP');
    expect(intent.userPrompt).toContain('SECRET_PR_BODY_INTENT_ONLY');
    expect(intent.userPrompt).toContain('SECRET_COMMIT_MSG_123');
  });

  it('parses strict JSON and falls back cleanly to fenced TS blocks', () => {
    const jsonOut = parseGeneratedCandidatesResponse(
      JSON.stringify({
        candidates: [
          {
            title: 'clamps below min',
            targetSymbol: 'clamp',
            hypothesis: 'head dropped lower bound',
            code: "import { expect, it } from 'vitest';\nit('a', () => { expect(1).toBe(1); });",
          },
        ],
      }),
    );
    expect(jsonOut).toHaveLength(1);
    expect(jsonOut[0]?.targetSymbol).toBe('clamp');

    const fencedOut = parseGeneratedCandidatesResponse(
      "Here is a test:\n```ts\nimport { expect, it } from 'vitest';\nit('fenced', () => { expect(2).toBe(2); });\n```",
    );
    expect(fencedOut).toHaveLength(1);
    expect(fencedOut[0]?.code).toContain("it('fenced'");

    expect(
      parseRepairedCodeResponse('{"code":"it(\'x\', () => { expect(1).toBe(1); })"}'),
    ).toContain("it('x'");
    expect(
      parseRepairedCodeResponse("```typescript\nit('fixed', () => { expect(1).toBe(1); });\n```"),
    ).toContain("it('fixed'");

    // Prose before/after a ```json block containing braces in trailing text must still parse
    const wrappedJson = [
      'Here are the catching candidates:',
      '```json',
      JSON.stringify({
        candidates: [
          {
            title: 'wrapped json test',
            targetSymbol: 'clamp',
            hypothesis: 'min guard dropped',
            code: "import { expect, it } from 'vitest';\nit('wrapped', () => { expect(1).toBe(1); });",
          },
        ],
      }),
      '```',
      'Note: targets `{ clamp }` from `src/clamp.ts`.',
    ].join('\n');
    const wrappedOut = parseGeneratedCandidatesResponse(wrappedJson);
    expect(wrappedOut).toHaveLength(1);
    expect(wrappedOut[0]?.title).toBe('wrapped json test');
  });

  it('runs both strategies and deduplicates identical candidates across strategies', async () => {
    const dupCode =
      "import { expect, it } from 'vitest';\nimport { clamp } from '../src/clamp.js';\nit('min', () => { expect(clamp(-5, 0, 10)).toBe(0); });";
    const uniqueCode =
      "import { expect, it } from 'vitest';\nimport { clamp } from '../src/clamp.js';\nit('max', () => { expect(clamp(50, 0, 10)).toBe(10); });";

    const client = new MockLlmClient((req) => {
      if (req.systemPrompt.includes('DODGY-DIFF')) {
        return JSON.stringify({
          candidates: [{ title: 't1', targetSymbol: 'clamp', hypothesis: 'h1', code: dupCode }],
        });
      }
      return JSON.stringify({
        candidates: [
          // Whitespace/comment duplicate of dupCode -> must be deduped!
          {
            title: 't1-dup',
            targetSymbol: 'clamp',
            hypothesis: 'h1',
            code: `// comment\n${dupCode}  `,
          },
          { title: 't2', targetSymbol: 'clamp', hypothesis: 'h2', code: uniqueCode },
        ],
      });
    });

    const result = await generateCandidates({
      diffContext: makeDiffContext(),
      client,
      strategyMode: 'both',
      maxCandidates: 4,
      packageRelativeDir: 'packages/math',
    });

    expect(client.calls).toHaveLength(2);
    expect(result.candidates).toHaveLength(2);
    expect(deduplicateCandidates(result.candidates)).toHaveLength(2);
    // Deduplicated candidate produced by both strategies retains full provenance for Phase 4 ablation
    expect(result.candidates[0]?.generatedByStrategies).toEqual(['dodgy-diff', 'intent-aware']);
    expect(result.usage.inputTokens).toBeGreaterThan(0);

    // Partial-strategy resilience: if one strategy throws, the other still succeeds
    const partialClient = new MockLlmClient((req) => {
      if (req.systemPrompt.includes('INTENT-AWARE')) {
        throw new Error('transient provider length error');
      }
      return JSON.stringify({
        candidates: [
          { title: 'survived', targetSymbol: 'clamp', hypothesis: 'h', code: uniqueCode },
        ],
      });
    });
    const partialRes = await generateCandidates({
      diffContext: makeDiffContext(),
      client: partialClient,
      strategyMode: 'both',
      maxCandidates: 2,
      packageRelativeDir: 'packages/math',
    });
    expect(partialRes.candidates).toHaveLength(1);
    expect(partialRes.candidates[0]?.strategy).toBe('dodgy-diff');
  });

  it('repairs BASE COLLECTION_OR_SETUP_ERROR at most once without leaking any HEAD data', async () => {
    const brokenCode =
      "import { expect, it } from 'vitest';\nimport { clamp } from '../src/clmp.js';\nit('min', () => { expect(clamp(-5, 0, 10)).toBe(0); });";
    const fixedCode =
      "import { expect, it } from 'vitest';\nimport { clamp } from '../src/clamp.js';\nit('min', () => { expect(clamp(-5, 0, 10)).toBe(0); });";

    const candidate: GeneratedCandidate = {
      schemaVersion: '1.0',
      candidateId: 'dodgy-diff-01',
      strategy: 'dodgy-diff',
      provider: 'mock',
      model: 'mock-v1',
      title: 'clamps min',
      targetSymbol: 'clamp',
      hypothesis: 'head dropped min clamp',
      code: brokenCode,
      repairAttempts: 0,
      generatedAt: '2026-12-01T12:00:00.000Z',
    };

    const client = new MockLlmClient(() => JSON.stringify({ code: fixedCode }));
    let verifyCalls = 0;

    const res = await verifyCandidateWithBaseRepair({
      candidate,
      client,
      importHints: [
        { sourcePath: 'packages/math/src/clamp.ts', importSpecifier: '../src/clamp.js' },
      ],
      maxBaseRepairAttempts: 1,
      verify: async (_id, code) => {
        verifyCalls += 1;
        if (code.includes('clmp.js')) {
          return makeReceipt(
            'COLLECTION_OR_SETUP_ERROR',
            undefined,
            'Cannot find module "../src/clmp.js"',
          );
        }
        return makeReceipt('PASS', 'ASSERTION_FAILURE');
      },
    });

    expect(verifyCalls).toBe(2);
    expect(client.calls).toHaveLength(1);
    expect(res.repaired).toBe(true);
    expect(res.candidate.repairAttempts).toBe(1);
    expect(res.receipt.verdict).toBe('VERIFIED_WEAK_CATCH');

    // Anti-leakage check: repair prompt must contain base error and ZERO head strings
    const repairPrompt = client.calls[0]!.userPrompt;
    expect(repairPrompt).toContain('Cannot find module "../src/clmp.js"');
    expect(repairPrompt).not.toContain('SECRET_HEAD_FAILURE_MUST_NEVER_LEAK');
    expect(repairPrompt).not.toContain('SECRET_HEAD_STDOUT_MUST_NEVER_LEAK');
  });

  it('never repairs BASE ASSERTION_FAILURE and caps COLLECTION_OR_SETUP_ERROR repair at 1 shot', async () => {
    const candidate: GeneratedCandidate = {
      schemaVersion: '1.0',
      candidateId: 'cand-no-repair',
      strategy: 'intent-aware',
      provider: 'mock',
      model: 'mock-v1',
      title: 'wrong base oracle',
      hypothesis: 'bad expectation',
      code: "import { expect, it } from 'vitest';\nit('x', () => { expect(1).toBe(2); });",
      repairAttempts: 0,
      generatedAt: '2026-12-01T12:00:00.000Z',
    };

    const assertionClient = new MockLlmClient(() => JSON.stringify({ code: 'should not run' }));
    const assertRes = await verifyCandidateWithBaseRepair({
      candidate,
      client: assertionClient,
      importHints: [],
      verify: async () => makeReceipt('ASSERTION_FAILURE', undefined, 'expected 1 to be 2'),
    });
    expect(assertionClient.calls).toHaveLength(0);
    expect(assertRes.repaired).toBe(false);

    // Still broken after 1 repair attempt -> must stop at repairAttempts === 1
    let attempt = 0;
    const stillBrokenClient = new MockLlmClient(() =>
      JSON.stringify({ code: `// attempt ${++attempt}\nit('x', () => { expect(1).toBe(1); });` }),
    );
    const capRes = await verifyCandidateWithBaseRepair({
      candidate,
      client: stillBrokenClient,
      importHints: [],
      maxBaseRepairAttempts: 1,
      verify: async () => makeReceipt('COLLECTION_OR_SETUP_ERROR', undefined, 'SyntaxError'),
    });
    expect(stillBrokenClient.calls).toHaveLength(1);
    expect(capRes.candidate.repairAttempts).toBe(1);
    expect(capRes.receipt.verdict).toBe('INVALID_CANDIDATE');
  });

  it('keeps the original receipt when optional base-repair fails with a non-abort LLM error', async () => {
    const candidate: GeneratedCandidate = {
      schemaVersion: '1.0',
      candidateId: 'cand-repair-error',
      strategy: 'dodgy-diff',
      provider: 'mock',
      model: 'mock-v1',
      title: 'broken import',
      hypothesis: 'bad path',
      code: "import { expect, it } from 'vitest';\nit('x', () => { expect(1).toBe(1); });",
      repairAttempts: 0,
      generatedAt: '2026-12-01T12:00:00.000Z',
    };

    const throwingClient = new MockLlmClient(() => {
      throw new Error('Empty or missing string content (finish_reason=length)');
    });
    const res = await verifyCandidateWithBaseRepair({
      candidate,
      client: throwingClient,
      importHints: [],
      maxBaseRepairAttempts: 1,
      verify: async () => makeReceipt('COLLECTION_OR_SETUP_ERROR', undefined, 'Cannot find module'),
    });
    expect(res.repaired).toBe(false);
    expect(res.candidate.repairAttempts).toBe(0);
    expect(res.receipt.verdict).toBe('INVALID_CANDIDATE');

    // Aborts must still propagate
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      verifyCandidateWithBaseRepair({
        candidate,
        client: throwingClient,
        importHints: [],
        maxBaseRepairAttempts: 1,
        signal: controller.signal,
        verify: async () =>
          makeReceipt('COLLECTION_OR_SETUP_ERROR', undefined, 'Cannot find module'),
      }),
    ).rejects.toThrow();
  });
});

describe('base-only repair error handling (B28)', () => {
  const candidate: GeneratedCandidate = {
    schemaVersion: '1.0',
    candidateId: 'cand-repair-err',
    strategy: 'dodgy-diff',
    provider: 'mock',
    model: 'mock-v1',
    title: 't',
    hypothesis: 'h',
    code: "import { it } from 'vitest';\nit('x', () => {});",
    repairAttempts: 0,
    generatedAt: '2026-12-01T12:00:00.000Z',
  };
  const broken = async () =>
    makeReceipt('COLLECTION_OR_SETUP_ERROR', undefined, 'Cannot find module "x"');

  it('keeps the original receipt and records why when the LLM call fails', async () => {
    const client = new MockLlmClient(() => {
      throw new Error('[mock:m] LLM request failed after 5ms: HTTP 503');
    });
    const res = await verifyCandidateWithBaseRepair({
      candidate,
      client,
      importHints: [],
      verify: broken,
    });
    expect(res.repaired).toBe(false);
    expect(res.repairError).toContain('HTTP 503');
  });

  it('records adapter bugs with their error type instead of aborting the whole run', async () => {
    const client = new MockLlmClient(() => {
      throw new TypeError('Cannot read properties of undefined');
    });
    const res = await verifyCandidateWithBaseRepair({
      candidate,
      client,
      importHints: [],
      verify: broken,
    });
    expect(res.repaired).toBe(false);
    expect(res.repairError).toBe('TypeError: Cannot read properties of undefined');
  });
});
