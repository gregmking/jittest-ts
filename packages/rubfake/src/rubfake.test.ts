import { describe, expect, it } from 'vitest';
import {
  RubFakeRuleIdSchema,
  RubFakeVerdictSchema,
  type CandidateVerificationReceipt,
  type ClassifiedError,
  type DiffContextBundle,
  type RubFakeAction,
  type RubFakeRuleId,
} from '@jittest-ts/core';
import { RUBFAKE_RULE_IDS, evaluateRubFake, validateRubFakeConfig } from './index.js';

function makeDiffContext(overrides: Partial<DiffContextBundle> = {}): DiffContextBundle {
  return {
    schemaVersion: '1.0',
    repoRoot: '/repo',
    baseSha: 'aaaa1111aaaa1111',
    headSha: 'bbbb2222bbbb2222',
    extractedAt: '2026-12-01T12:00:00.000Z',
    owningPackages: [
      {
        name: '@example/auth',
        rootDir: '/repo',
        relativeRootDir: '',
        packageManager: 'pnpm',
      },
    ],
    changedFiles: [
      {
        path: 'src/auth.ts',
        status: 'modified',
        category: 'source',
        hunks: [
          {
            oldStart: 10,
            oldCount: 5,
            newStart: 10,
            newCount: 6,
            addedLines: ['  return token.trim().split(".")[0];'],
            removedLines: ['  if (!token) return null;'],
          },
        ],
      },
    ],
    changedSymbols: [
      {
        name: 'parseToken',
        qualifiedName: 'parseToken',
        kind: 'function',
        filePath: 'src/auth.ts',
        exported: true,
        status: 'modified',
        baseSignature: '(token: string) => string | null',
        headSignature: '(token: string) => string | null',
        signatureChanged: false,
        baseRange: { start: 8, end: 20 },
        headRange: { start: 8, end: 21 },
        eligibleForCatchingTest: true,
      },
    ],
    referencedTypes: [],
    relatedTestFiles: [],
    lockfileChanged: false,
    ...overrides,
  };
}

function makeReceipt(
  opts: {
    candidateId?: string;
    verdict?: CandidateVerificationReceipt['verdict'];
    headOutcome?: 'ASSERTION_FAILURE' | 'SUT_RUNTIME_CRASH' | 'PASS';
    headErrors?: ClassifiedError[];
  } = {},
): CandidateVerificationReceipt {
  const verdict = opts.verdict ?? 'VERIFIED_WEAK_CATCH';
  const headOutcome = opts.headOutcome ?? 'ASSERTION_FAILURE';
  const headErrors: ClassifiedError[] =
    opts.headErrors ??
    (headOutcome === 'ASSERTION_FAILURE'
      ? [
          {
            name: 'AssertionError',
            message: 'expected "" to be null',
            classification: 'ASSERTION_FAILURE',
            actual: '""',
            expected: 'null',
          },
        ]
      : headOutcome === 'SUT_RUNTIME_CRASH'
        ? [
            {
              name: 'TypeError',
              message: "Cannot read properties of undefined (reading 'trim')",
              classification: 'SUT_RUNTIME_CRASH',
              topUserFrame: {
                filePath: '/repo/src/auth.ts',
                line: 12,
                column: 10,
                functionName: 'parseToken',
                isInsideCandidateTest: false,
                isNodeModules: false,
              },
              rawStack:
                "TypeError: Cannot read properties of undefined (reading 'trim')\n    at parseToken (/repo/src/auth.ts:12:10)",
            },
          ]
        : []);

  const baseRun = {
    revision: 'base' as const,
    sha: 'aaaa1111aaaa1111',
    runIndex: 1,
    outcome: 'PASS' as const,
    exitCode: 0,
    timedOut: false,
    durationMs: 85,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    suspiciousZeroAssertions: false,
    errors: [],
    stdoutExcerpt: '',
    stderrExcerpt: '',
  };

  const headRun = {
    revision: 'head' as const,
    sha: 'bbbb2222bbbb2222',
    runIndex: 1,
    outcome: headOutcome,
    exitCode: headOutcome === 'PASS' ? 0 : 1,
    timedOut: false,
    durationMs: 92,
    numTotalTests: 1,
    numPassedTests: headOutcome === 'PASS' ? 1 : 0,
    numFailedTests: headOutcome === 'PASS' ? 0 : 1,
    suspiciousZeroAssertions: false,
    errors: headErrors,
    stdoutExcerpt: '',
    stderrExcerpt: '',
  };

  return {
    schemaVersion: '1.0',
    candidateId: opts.candidateId ?? 'cand-test',
    candidateFilePath: '__ephemeral_catch__/cand-test.test.ts',
    baseSha: 'aaaa1111aaaa1111',
    headSha: 'bbbb2222bbbb2222',
    backend: 'local-worktree',
    verdict,
    verdictReason:
      verdict === 'VERIFIED_WEAK_CATCH'
        ? `Passed on base (1/1) and failed on head with ${headOutcome} (1/1).`
        : `Non-weak-catch verdict: ${verdict}`,
    determinism: {
      runsPerRevision: 1,
      baseConsistent: verdict !== 'FLAKY',
      headConsistent: verdict !== 'FLAKY',
    },
    baseRuns: [baseRun],
    headRuns: [headRun],
    verifiedAt: '2026-12-01T12:00:00.000Z',
  };
}

interface LabeledFixture {
  id: string;
  description: string;
  candidateCode: string;
  receipt?: CandidateVerificationReceipt;
  diffContext?: DiffContextBundle;
  packageRelativeDir?: string;
  expectedAction: RubFakeAction;
  expectedRules: RubFakeRuleId[];
  forbiddenRules?: RubFakeRuleId[];
}

const LABELED_FIXTURES: readonly LabeledFixture[] = [
  // ==================== 10 KILL RULES ====================
  {
    id: 'kill-01-non-weak-catch',
    description: 'short-circuits FLAKY receipt with RF_KILL_NON_WEAK_CATCH',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('parses token', () => {
        expect(parseToken('')).toBeNull();
      });
    `,
    receipt: makeReceipt({ candidateId: 'kill-01', verdict: 'FLAKY', headOutcome: 'PASS' }),
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_NON_WEAK_CATCH'],
  },
  {
    id: 'kill-02-empty-or-skipped-suite',
    description: 'kills candidate whose only tests live inside describe.skip',
    candidateCode: `
      import { describe, expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      describe.skip('auth', () => {
        it('skipped test', () => {
          expect(parseToken('')).toBeNull();
        });
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS'],
  },
  {
    id: 'kill-02b-expect-assertions-zero',
    description: 'kills candidate calling expect.assertions(0)',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('disables assertions', () => {
        expect.assertions(0);
        parseToken('');
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS'],
  },
  {
    id: 'kill-03-tautological-assertion',
    description: 'kills candidate with only tautological assertions (expect(x).toBe(x))',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('tautology', () => {
        const out = parseToken('');
        expect(out).toBe(out);
        expect(true).toBeTruthy();
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_TAUTOLOGICAL_ASSERTION'],
  },
  {
    id: 'kill-04-snapshot-assertion',
    description: 'kills candidate using toMatchInlineSnapshot',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('matches snapshot', () => {
        expect(parseToken('abc.def')).toMatchInlineSnapshot('"abc"');
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_SNAPSHOT_ASSERTION'],
  },
  {
    id: 'kill-05a-source-text-stack-inspection',
    description: 'kills candidate asserting on err.stack',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('checks stack format', () => {
        try {
          parseToken('bad');
        } catch (err) {
          expect((err as Error).stack).toContain('auth.ts:12');
        }
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_SOURCE_TEXT_INSPECTION'],
  },
  {
    id: 'kill-05b-source-text-tostring-inspection',
    description: 'kills candidate inspecting imported SUT fn.toString()',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('inspects function body', () => {
        expect(parseToken.toString()).toContain('if (!token)');
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_SOURCE_TEXT_INSPECTION'],
  },
  {
    id: 'kill-05c-source-text-fs-read',
    description: 'kills candidate reading changed source file via fs.readFileSync',
    candidateCode: `
      import fs from 'node:fs';
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('reads source directly', () => {
        const src = fs.readFileSync(new URL('../src/auth.ts', import.meta.url), 'utf8');
        expect(src).toContain('if (!token)');
        expect(typeof parseToken).toBe('function');
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_SOURCE_TEXT_INSPECTION'],
  },
  {
    id: 'kill-06-mocks-changed-sut',
    description: 'kills candidate calling vi.mock on the changed SUT module itself',
    candidateCode: `
      import { expect, it, vi } from 'vitest';
      vi.mock('../src/auth.js', () => ({ parseToken: () => 'fake' }));
      import { parseToken } from '../src/auth.js';
      it('tests mock', () => {
        expect(parseToken('x')).toBe('fake');
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_MOCKS_CHANGED_SUT'],
  },
  {
    id: 'kill-07-removed-symbol-target',
    description: 'kills candidate targeting a removed symbol',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { legacyParse } from '../src/auth.js';
      it('calls removed export', () => {
        expect(legacyParse('a')).toBe('a');
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'legacyParse',
          qualifiedName: 'legacyParse',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'removed',
          baseSignature: '(token: string) => string',
          signatureChanged: true,
          baseRange: { start: 30, end: 35 },
          eligibleForCatchingTest: false,
        },
      ],
    }),
    receipt: makeReceipt({
      headOutcome: 'SUT_RUNTIME_CRASH',
      headErrors: [
        {
          name: 'TypeError',
          message: 'legacyParse is not a function',
          classification: 'SUT_RUNTIME_CRASH',
        },
      ],
    }),
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_REMOVED_SYMBOL_TARGET'],
  },
  {
    id: 'kill-08a-unsafe-nullish-cast-crash',
    description: 'kills candidate passing null as any and triggering SUT null-deref TypeError',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('passes illegal null', () => {
        expect(parseToken(null as any)).toBeNull();
      });
    `,
    receipt: makeReceipt({ headOutcome: 'SUT_RUNTIME_CRASH' }),
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_UNSAFE_CAST_CRASH'],
    forbiddenRules: ['RF_DOWNRANK_TYPE_ESCAPE_HATCH', 'RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK'],
  },
  {
    id: 'kill-08b-ts-ignore-null-deref-crash',
    description: 'kills candidate using @ts-ignore on call that triggers SUT null-deref crash',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('suppresses TS error', () => {
        // @ts-ignore
        expect(parseToken(undefined)).toBeNull();
      });
    `,
    receipt: makeReceipt({ headOutcome: 'SUT_RUNTIME_CRASH' }),
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_UNSAFE_CAST_CRASH'],
  },
  {
    id: 'kill-09-timing-assertion',
    description: 'kills candidate asserting unmocked performance.now() latency threshold',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('is fast enough', () => {
        const t0 = performance.now();
        parseToken('abc.def');
        expect(performance.now() - t0).toBeLessThan(2);
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_TIMING_ASSERTION'],
    forbiddenRules: ['RF_DOWNRANK_WALL_CLOCK_OR_RANDOM'],
  },
  {
    id: 'kill-10-no-diff-coupling',
    description: 'kills candidate importing an unrelated module with zero diff coupling',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { add } from '../src/math.js';
      it('adds numbers', () => {
        expect(add(2, 2)).toBe(4);
      });
    `,
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_NO_DIFF_COUPLING'],
  },

  // ==================== 9 DOWNRANK RULES ====================
  {
    id: 'downrank-01-signature-changed',
    description: 'downranks candidate targeting modified symbol with signatureChanged === true',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('calls changed signature', () => {
        expect(parseToken('a.b')).toBe('a');
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          baseSignature: '(token: string) => string | null',
          headSignature: '(token: string, strict?: boolean) => { header: string } | null',
          signatureChanged: true,
          baseRange: { start: 8, end: 20 },
          headRange: { start: 8, end: 21 },
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_SIGNATURE_CHANGED'],
    forbiddenRules: [
      'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
    ],
  },
  {
    id: 'downrank-02-excessive-mocking',
    description: 'downranks candidate mocking collaborator module',
    candidateCode: `
      import { expect, it, vi } from 'vitest';
      vi.mock('../src/logger.js', () => ({ log: vi.fn() }));
      import { parseToken } from '../src/auth.js';
      it('mocks collaborator', () => {
        const cb1 = vi.fn();
        const cb2 = vi.fn();
        expect(parseToken('a.b')).toBe('a');
      });
    `,
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_EXCESSIVE_MOCKING'],
    forbiddenRules: ['RF_KILL_MOCKS_CHANGED_SUT', 'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION'],
  },
  {
    id: 'downrank-03-private-member-access',
    description: 'downranks candidate probing private bracket field and Reflect.get',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { AuthClient } from '../src/auth.js';
      it('inspects private field', () => {
        const client = new AuthClient();
        expect(client['_cache']).toEqual({});
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'AuthClient',
          qualifiedName: 'AuthClient',
          kind: 'class',
          filePath: 'src/auth.ts',
          exported: false,
          status: 'modified',
          signatureChanged: false,
          baseRange: { start: 1, end: 20 },
          headRange: { start: 1, end: 22 },
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_PRIVATE_MEMBER_ACCESS'],
  },
  {
    id: 'downrank-04-call-count-or-order',
    description: 'downranks candidate asserting toHaveBeenCalledTimes on spy',
    candidateCode: `
      import { expect, it, vi } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('checks exact call count', () => {
        const spy = vi.spyOn(String.prototype, 'trim');
        parseToken('a.b');
        expect(spy).toHaveBeenCalledTimes(1);
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION'],
  },
  {
    id: 'downrank-05-brittle-error-message',
    description:
      'downranks candidate matching long exact error message string on string-diff failure',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('matches exact prose', () => {
        expect(() => parseToken('bad')).toThrow('Invalid authentication header format was provided to parser');
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    receipt: makeReceipt({
      headOutcome: 'ASSERTION_FAILURE',
      headErrors: [
        {
          name: 'AssertionError',
          message: 'expected error message mismatch',
          classification: 'ASSERTION_FAILURE',
          actual: 'Malformed auth header',
          expected: 'Invalid authentication header format was provided to parser',
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_BRITTLE_ERROR_MESSAGE'],
  },
  {
    id: 'downrank-06-type-escape-hatch-stub',
    description:
      'downranks (does NOT kill) interface stub cast {} as unknown as Config on ASSERTION_FAILURE',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('stubs interface', () => {
        const cfg = {} as unknown as { strict: boolean };
        expect(parseToken('a.b')).toEqual(cfg ? 'a' : '');
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_TYPE_ESCAPE_HATCH'],
    forbiddenRules: ['RF_KILL_UNSAFE_CAST_CRASH'],
  },
  {
    id: 'downrank-07-weak-existence-only',
    description: 'downranks candidate using only weak toBeDefined assertions',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('only checks defined', () => {
        expect(parseToken('a.b')).toBeDefined();
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS'],
  },
  {
    id: 'downrank-08-wall-clock-or-random',
    description: 'downranks candidate using unstubbed Math.random() and process.env',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('uses env and random', () => {
        const prefix = process.env.PREFIX ?? String(Math.random());
        expect(parseToken(prefix + '.sig')).toBe(prefix);
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_WALL_CLOCK_OR_RANDOM'],
    forbiddenRules: ['RF_KILL_TIMING_ASSERTION'],
  },
  {
    id: 'downrank-09-skip-or-only-modifier',
    description: 'downranks candidate with .only modifier alongside active test',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it.only('focused test', () => {
        expect(parseToken('')).toBeNull();
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER'],
    forbiddenRules: ['RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS'],
  },

  // ==================== 4 BOOST RULES ====================
  {
    id: 'boost-01-sut-crash-in-changed-hunk',
    description: 'boosts type-safe SUT_RUNTIME_CRASH originating directly in changed hunk',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('handles empty token safely', () => {
        expect(parseToken('')).toBeNull();
      });
    `,
    receipt: makeReceipt({ headOutcome: 'SUT_RUNTIME_CRASH' }),
    expectedAction: 'BOOST',
    expectedRules: ['RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK', 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT'],
    forbiddenRules: ['RF_BOOST_SUT_CRASH_IN_CHANGED_FILE'],
  },
  {
    id: 'boost-02-sut-crash-in-changed-file',
    description: 'boosts type-safe SUT_RUNTIME_CRASH in changed file outside hunk/symbol range',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('crashes in helper down-file', () => {
        expect(parseToken('abc')).toBe('abc');
      });
    `,
    receipt: makeReceipt({
      headOutcome: 'SUT_RUNTIME_CRASH',
      headErrors: [
        {
          name: 'RangeError',
          message: 'Maximum length exceeded',
          classification: 'SUT_RUNTIME_CRASH',
          topUserFrame: {
            filePath: '/repo/src/auth.ts',
            line: 95,
            column: 5,
            functionName: 'validateLength',
            isInsideCandidateTest: false,
            isNodeModules: false,
          },
        },
      ],
    }),
    expectedAction: 'BOOST',
    expectedRules: ['RF_BOOST_SUT_CRASH_IN_CHANGED_FILE', 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT'],
    forbiddenRules: ['RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK'],
  },
  {
    id: 'boost-03-clean-public-contract',
    description: 'boosts clean black-box public contract assertion on unchanged exported symbol',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('returns null for empty token', () => {
        expect(parseToken('')).toBeNull();
        expect(parseToken('hdr.sig')).toBe('hdr');
      });
    `,
    expectedAction: 'BOOST',
    expectedRules: [
      'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
    ],
  },

  // ==================== CLEAN PASS BASELINES ====================
  {
    id: 'pass-01-neutral-indirect-barrel',
    description:
      'returns neutral PASS (prior=0.50) when barrel-imported helper indirectly hits diff',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { authenticateRequest } from '../src/index.js';
      it('rejects empty header', () => {
        expect(authenticateRequest('')).toEqual({ ok: false });
      });
    `,
    expectedAction: 'PASS',
    expectedRules: [],
    forbiddenRules: ['RF_KILL_NO_DIFF_COUPLING'],
  },
  {
    id: 'pass-02-balanced-boost-and-downrank',
    description:
      'returns PASS when +0.10 boost and -0.15 downrank net to -0.05 (within ±0.15 band)',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('uses zero-arg date with direct import', () => {
        const now = new Date();
        expect(parseToken(now.toISOString() + '.sig')).toBeDefined();
      });
    `,
    receipt: makeReceipt({
      headOutcome: 'SUT_RUNTIME_CRASH',
      headErrors: [
        {
          name: 'Error',
          message: 'downstream helper threw',
          classification: 'SUT_RUNTIME_CRASH',
          topUserFrame: {
            filePath: '/repo/src/other.ts',
            line: 5,
            isInsideCandidateTest: false,
            isNodeModules: false,
          },
        },
      ],
    }),
    expectedAction: 'PASS',
    expectedRules: ['RF_DOWNRANK_WALL_CLOCK_OR_RANDOM', 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT'],
  },

  // ==================== REAL OSS GROUND-TRUTH REGRESSION TESTS (0% FALSE KILL) ====================
  {
    id: 'oss-01-zod-barrel-regression',
    description:
      'real colinhacks/zod-style barrel import regression test must BOOST and never KILL',
    candidateCode: `
      import { expect, test } from 'vitest';
      import * as z from '../src/index.js';
      test('z.object().parse preserves optional defaulted keys', () => {
        const schema = z.object({ count: z.number().default(0) });
        expect(schema.parse({})).toEqual({ count: 0 });
      });
    `,
    diffContext: makeDiffContext({
      owningPackages: [
        {
          name: 'zod',
          rootDir: '/repo/packages/zod',
          relativeRootDir: 'packages/zod',
          packageManager: 'pnpm',
        },
      ],
      changedFiles: [
        {
          path: 'packages/zod/src/v4/classic/schemas.ts',
          status: 'modified',
          category: 'source',
          hunks: [
            {
              oldStart: 120,
              oldCount: 4,
              newStart: 120,
              newCount: 5,
              addedLines: ['return this._zod.run(payload);'],
              removedLines: ['return this._zod.parse(payload);'],
            },
          ],
        },
      ],
      changedSymbols: [
        {
          name: 'parse',
          qualifiedName: 'ZodObject.parse',
          kind: 'method',
          filePath: 'packages/zod/src/v4/classic/schemas.ts',
          exported: true,
          status: 'modified',
          signatureChanged: false,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    packageRelativeDir: 'packages/zod',
    expectedAction: 'BOOST',
    expectedRules: ['RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION'],
    forbiddenRules: ['RF_KILL_NO_DIFF_COUPLING'],
  },
  {
    id: 'oss-02-mcp-sdk-callback-spy-regression',
    description:
      'real modelcontextprotocol/typescript-sdk-style test with vi.fn() callback must BOOST and never KILL',
    candidateCode: `
      import { describe, expect, it, vi } from 'vitest';
      import { McpServer } from '../src/server/mcp.js';
      describe('McpServer.tool', () => {
        it('invokes registered tool callback with parsed args', async () => {
          const server = new McpServer({ name: 'test', version: '1.0.0' });
          const handler = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
          server.tool('echo', handler);
          const result = await server.callTool('echo', { msg: 'hi' });
          expect(handler).toHaveBeenCalledWith({ msg: 'hi' });
          expect(result.content[0]?.text).toBe('ok');
        });
      });
    `,
    diffContext: makeDiffContext({
      owningPackages: [
        {
          name: '@modelcontextprotocol/sdk',
          rootDir: '/repo',
          relativeRootDir: '',
          packageManager: 'pnpm',
        },
      ],
      changedFiles: [
        {
          path: 'src/server/mcp.ts',
          status: 'modified',
          category: 'source',
          hunks: [
            {
              oldStart: 50,
              oldCount: 3,
              newStart: 50,
              newCount: 4,
              addedLines: ['return handler({});'],
              removedLines: ['return handler(args);'],
            },
          ],
        },
      ],
      changedSymbols: [
        {
          name: 'tool',
          qualifiedName: 'McpServer.tool',
          kind: 'method',
          filePath: 'src/server/mcp.ts',
          exported: true,
          status: 'modified',
          signatureChanged: false,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'BOOST',
    expectedRules: [
      'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
    ],
    forbiddenRules: [
      'RF_KILL_MOCKS_CHANGED_SUT',
      'RF_DOWNRANK_EXCESSIVE_MOCKING',
      'RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION',
    ],
  },
  {
    id: 'oss-03-file-processing-sut-tempdir-fs',
    description:
      'legitimate test reading temp JSON fixture via node:fs must NOT trigger RF_KILL_SOURCE_TEXT_INSPECTION',
    candidateCode: `
      import fs from 'node:fs';
      import os from 'node:os';
      import path from 'node:path';
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('writes parsed token to temp output json', () => {
        const out = path.join(os.tmpdir(), 'token-out.json');
        fs.writeFileSync(out, JSON.stringify({ token: parseToken('hdr.sig') }));
        const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
        expect(saved.token).toBe('hdr');
      });
    `,
    expectedAction: 'BOOST',
    expectedRules: [
      'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
    ],
    forbiddenRules: ['RF_KILL_SOURCE_TEXT_INSPECTION'],
  },

  // ==================== ADVERSARIAL AST PRECISION & ANTI-BYPASS ====================
  {
    id: 'adv-01-comment-and-string-literal-immunity',
    description: 'ignores fake signals inside comments and string literals',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      // vi.mock('../src/auth.js')
      /* Date.now() toMatchSnapshot() as any */
      it('handles literal strings safely', () => {
        const payload = 'null as any @ts-ignore toMatchInlineSnapshot Math.random()';
        expect(parseToken(payload + '.sig')).toBe(payload);
      });
    `,
    expectedAction: 'BOOST',
    expectedRules: [
      'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
    ],
    forbiddenRules: [
      'RF_KILL_MOCKS_CHANGED_SUT',
      'RF_KILL_SNAPSHOT_ASSERTION',
      'RF_KILL_TIMING_ASSERTION',
      'RF_DOWNRANK_TYPE_ESCAPE_HATCH',
      'RF_DOWNRANK_WALL_CLOCK_OR_RANDOM',
    ],
  },
  {
    id: 'adv-02-fake-timers-and-fixed-date',
    description: 'does not penalize fixed new Date(iso) or Date.now() under vi.useFakeTimers()',
    candidateCode: `
      import { expect, it, vi } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('handles deterministic timestamps', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));
        const ts = Date.now();
        expect(parseToken(ts + '.sig')).toBe(String(ts));
        expect(ts).toBeGreaterThan(0);
      });
    `,
    expectedAction: 'BOOST',
    expectedRules: [
      'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
    ],
    forbiddenRules: ['RF_KILL_TIMING_ASSERTION', 'RF_DOWNRANK_WALL_CLOCK_OR_RANDOM'],
  },
  {
    id: 'adv-03-unreachable-branch-guard-not-tautology',
    description: 'does not treat expect(true).toBe(false) unreachable-branch guard as tautological',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('throws on invalid token', () => {
        try {
          parseToken('invalid');
          expect(true).toBe(false);
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
        }
      });
    `,
    expectedAction: 'BOOST',
    expectedRules: [
      'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
    ],
    forbiddenRules: ['RF_KILL_TAUTOLOGICAL_ASSERTION'],
  },
  {
    id: 'adv-04-windows-backslash-stack-path-hunk-match',
    description: 'normalizes Windows backslash stack paths when matching POSIX changed diff hunks',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('crashes on head under Windows path', () => {
        expect(parseToken('')).toBeNull();
      });
    `,
    receipt: makeReceipt({
      headOutcome: 'SUT_RUNTIME_CRASH',
      headErrors: [
        {
          name: 'TypeError',
          message: "Cannot read properties of undefined (reading 'split')",
          classification: 'SUT_RUNTIME_CRASH',
          topUserFrame: {
            filePath: 'C:\\Users\\dev\\repo\\src\\auth.ts',
            line: 14,
            column: 9,
            functionName: 'parseToken',
            isInsideCandidateTest: false,
            isNodeModules: false,
          },
        },
      ],
    }),
    expectedAction: 'BOOST',
    expectedRules: ['RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK', 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT'],
  },
  {
    id: 'adv-05-uncoupled-builtin-name-collision',
    description: 'kills uncoupled test calling JSON.parse when changed symbol is named parse',
    candidateCode: `
      import { expect, it } from 'vitest';
      it('parses json without importing sut', () => {
        expect(JSON.parse('{"ok":true}')).toEqual({ ok: true });
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parse',
          qualifiedName: 'parse',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: false,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'KILL',
    expectedRules: ['RF_KILL_NO_DIFF_COUPLING'],
  },
  {
    id: 'adv-06-brittle-tothrow-without-actual-expected',
    description:
      'downranks brittle toThrow prose when Vitest omits structured actual/expected fields',
    candidateCode: `
      import { expect, it } from 'vitest';
      import { parseToken } from '../src/auth.js';
      it('matches exact toThrow prose', () => {
        expect(() => parseToken('bad')).toThrow('Invalid authentication header format was provided to parser');
      });
    `,
    diffContext: makeDiffContext({
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    receipt: makeReceipt({
      headOutcome: 'ASSERTION_FAILURE',
      headErrors: [
        {
          name: 'AssertionError',
          message:
            "expected [Function] to throw error including 'Invalid authentication header format was provided to parser' but got 'Malformed auth header'",
          classification: 'ASSERTION_FAILURE',
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_BRITTLE_ERROR_MESSAGE'],
  },
  {
    id: 'adv-07-bare-index-mock-does-not-match-nested-index',
    description:
      'does not falsely kill collaborator vi.mock("./index.js") when changed file is nested src/sub/index.ts',
    candidateCode: `
      import { expect, it, vi } from 'vitest';
      vi.mock('./index.js', () => ({ helper: () => 1 }));
      import { parseToken } from '../src/sub/index.js';
      it('mocks unrelated sibling index', () => {
        expect(parseToken('a.b')).toBe('a');
      });
    `,
    diffContext: makeDiffContext({
      changedFiles: [
        {
          path: 'src/sub/index.ts',
          status: 'modified',
          category: 'source',
          hunks: [
            {
              oldStart: 1,
              oldCount: 2,
              newStart: 1,
              newCount: 2,
              addedLines: ['export function parseToken(s: string) { return s; }'],
              removedLines: ['export function parseToken(s: string) { return s.trim(); }'],
            },
          ],
        },
      ],
      changedSymbols: [
        {
          name: 'parseToken',
          qualifiedName: 'parseToken',
          kind: 'function',
          filePath: 'src/sub/index.ts',
          exported: true,
          status: 'modified',
          signatureChanged: true,
          eligibleForCatchingTest: true,
        },
      ],
    }),
    expectedAction: 'DOWNRANK',
    expectedRules: ['RF_DOWNRANK_EXCESSIVE_MOCKING'],
    forbiddenRules: ['RF_KILL_MOCKS_CHANGED_SUT'],
  },
];

describe('@jittest-ts/rubfake Phase 2 Exit Gate (30+ labeled fixtures)', () => {
  it('meets the Phase 2 exit gate minimum fixture count (>= 25)', () => {
    expect(LABELED_FIXTURES.length).toBeGreaterThanOrEqual(25);
  });

  for (const fx of LABELED_FIXTURES) {
    it(`[${fx.id}] ${fx.description}`, () => {
      const verdict = evaluateRubFake({
        candidateCode: fx.candidateCode,
        receipt: fx.receipt ?? makeReceipt({ candidateId: fx.id }),
        diffContext: fx.diffContext ?? makeDiffContext(),
        ...(fx.packageRelativeDir !== undefined
          ? { packageRelativeDir: fx.packageRelativeDir }
          : {}),
      });

      // Every output must pass strict Zod schema invariants
      expect(() => RubFakeVerdictSchema.parse(verdict)).not.toThrow();
      expect(verdict.action).toBe(fx.expectedAction);

      const firedIds = verdict.findings.map((f) => f.ruleId);
      for (const expectedRule of fx.expectedRules) {
        expect(firedIds, `Expected rule ${expectedRule} to fire for ${fx.id}`).toContain(
          expectedRule,
        );
      }
      for (const forbiddenRule of fx.forbiddenRules ?? []) {
        expect(firedIds, `Expected rule ${forbiddenRule} NOT to fire for ${fx.id}`).not.toContain(
          forbiddenRule,
        );
      }
    });
  }

  it('achieves 100% rule coverage across all 23 defined RubFakeRuleId entries', () => {
    const triggeredAcrossSuite = new Set<RubFakeRuleId>();
    for (const fx of LABELED_FIXTURES) {
      const verdict = evaluateRubFake({
        candidateCode: fx.candidateCode,
        receipt: fx.receipt ?? makeReceipt({ candidateId: fx.id }),
        diffContext: fx.diffContext ?? makeDiffContext(),
        ...(fx.packageRelativeDir !== undefined
          ? { packageRelativeDir: fx.packageRelativeDir }
          : {}),
      });
      for (const finding of verdict.findings) {
        triggeredAcrossSuite.add(finding.ruleId);
      }
    }

    const allDefinedRules = RubFakeRuleIdSchema.options;
    const missing = allDefinedRules.filter((r) => !triggeredAcrossSuite.has(r));
    expect(missing).toEqual([]);
  });

  it('maintains 0% false-kill rate on all real OSS ground-truth regression fixtures', () => {
    const ossFixtures = LABELED_FIXTURES.filter((f) => f.id.startsWith('oss-'));
    expect(ossFixtures.length).toBeGreaterThanOrEqual(3);
    for (const fx of ossFixtures) {
      const verdict = evaluateRubFake({
        candidateCode: fx.candidateCode,
        receipt: fx.receipt ?? makeReceipt({ candidateId: fx.id }),
        diffContext: fx.diffContext ?? makeDiffContext(),
        ...(fx.packageRelativeDir !== undefined
          ? { packageRelativeDir: fx.packageRelativeDir }
          : {}),
      });
      expect(verdict.action).not.toBe('KILL');
      expect(['PASS', 'BOOST']).toContain(verdict.action);
    }
  });
});

describe('@jittest-ts/rubfake review fixes', () => {
  const crash = (message: string): ClassifiedError => ({
    name: 'TypeError',
    message,
    classification: 'SUT_RUNTIME_CRASH',
    topUserFrame: {
      filePath: '/repo/src/auth.ts',
      line: 12,
      isInsideCandidateTest: false,
      isNodeModules: false,
    },
    rawStack: `TypeError: ${message}\n    at parseToken (/repo/src/auth.ts:12:10)`,
  });

  const ruleIds = (code: string, receipt = makeReceipt(), diffContext = makeDiffContext()) =>
    evaluateRubFake({ candidateCode: code, receipt, diffContext }).findings.map((f) => f.ruleId);

  it('B3: sees <any>null angle-bracket casts (TS, not TSX parsing) and kills the crash', () => {
    const verdict = evaluateRubFake({
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { parseToken } from '../src/auth.js';",
        "it('passes null', () => { expect(parseToken(<any>null)).toBe(null); });",
      ].join('\n'),
      receipt: makeReceipt({
        headOutcome: 'SUT_RUNTIME_CRASH',
        headErrors: [crash("Cannot read properties of null (reading 'trim')")],
      }),
      diffContext: makeDiffContext(),
    });
    expect(verdict.metrics.assertionCount).toBe(1);
    expect(verdict.findings.map((f) => f.ruleId)).toContain('RF_KILL_UNSAFE_CAST_CRASH');
  });

  it('B9: removed-symbol KILL matches identifiers, not substrings', () => {
    const diffContext = makeDiffContext({
      changedSymbols: [
        ...makeDiffContext().changedSymbols,
        {
          name: 'id',
          qualifiedName: 'id',
          kind: 'function',
          filePath: 'src/auth.ts',
          exported: true,
          status: 'removed',
          baseSignature: '() => string',
          signatureChanged: true,
          baseRange: { start: 30, end: 32 },
          eligibleForCatchingTest: false,
        },
      ],
    });
    const code = [
      "import { expect, it } from 'vitest';",
      "import { parseToken } from '../src/auth.js';",
      "it('parses', () => { expect(parseToken('a.b')).toBe('a'); });",
    ].join('\n');
    const receipt = makeReceipt({
      headOutcome: 'SUT_RUNTIME_CRASH',
      headErrors: [crash('tokenizer.validate is not a function')],
    });
    expect(ruleIds(code, receipt, diffContext)).not.toContain('RF_KILL_REMOVED_SYMBOL_TARGET');
    const receipt2 = makeReceipt({
      headOutcome: 'SUT_RUNTIME_CRASH',
      headErrors: [crash('id is not a function')],
    });
    expect(ruleIds(code, receipt2, diffContext)).toContain('RF_KILL_REMOVED_SYMBOL_TARGET');
  });

  it('B11: a same-named import from an unrelated module does not target the changed symbol', () => {
    const verdict = evaluateRubFake({
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { parseToken } from 'some-other-lib';",
        "it('uses another parseToken', () => { expect(parseToken('x')).toBe('x'); });",
      ].join('\n'),
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
    });
    expect(verdict.metrics.targetedChangedSymbols).toEqual([]);
    expect(verdict.findings.map((f) => f.ruleId)).toContain('RF_KILL_NO_DIFF_COUPLING');
  });

  it('B12: an unrelated relative index import does not count as diff coupling', () => {
    const verdict = evaluateRubFake({
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { fixture } from './fixtures/index.js';",
        "it('uses a fixture', () => { expect(fixture()).toBe(1); });",
      ].join('\n'),
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
    });
    expect(verdict.findings.map((f) => f.ruleId)).toContain('RF_KILL_NO_DIFF_COUPLING');

    const barrel = evaluateRubFake({
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { parseToken } from '../src/index.js';",
        "it('parses', () => { expect(parseToken('a.b')).toBe('a'); });",
      ].join('\n'),
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
    });
    expect(barrel.findings.map((f) => f.ruleId)).not.toContain('RF_KILL_NO_DIFF_COUPLING');
  });

  it('B13: .stack on a domain object is not source-text inspection', () => {
    const code = [
      "import { expect, it } from 'vitest';",
      "import { parseToken } from '../src/auth.js';",
      "it('tracks the token stack', () => {",
      "  const parser = { stack: [parseToken('a.b')] };",
      "  expect(parser.stack).toEqual(['a']);",
      '});',
    ].join('\n');
    expect(ruleIds(code)).not.toContain('RF_KILL_SOURCE_TEXT_INSPECTION');
  });

  it('B14: counts expect.soft, expect.poll, and chai-style assertions', () => {
    const verdict = evaluateRubFake({
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { parseToken } from '../src/auth.js';",
        "it('parses', async () => {",
        "  expect.soft(parseToken('a.b')).toBe('a');",
        "  await expect.poll(() => parseToken('a.b')).toBe('a');",
        "  expect(parseToken('a.b')).to.deep.equal('a');",
        "  expect(parseToken('')).to.be.null;",
        '});',
      ].join('\n'),
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
    });
    expect(verdict.metrics.assertionCount).toBe(4);
    expect(verdict.metrics.strongAssertionCount).toBe(3);
  });

  it('R13: @ts-ignore text inside a string literal is not a directive', () => {
    const verdict = evaluateRubFake({
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { parseToken } from '../src/auth.js';",
        "it('parses', () => { expect(parseToken('// @ts-ignore')).toBe('// @ts-ignore'); });",
      ].join('\n'),
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
    });
    expect(verdict.metrics.typeEscapeHatchCount).toBe(0);
  });

  it('supports weight overrides and rule ablation via config', () => {
    const code = [
      "import { expect, it } from 'vitest';",
      "import { parseToken } from '../src/auth.js';",
      "it('parses', () => { expect(parseToken(null as any)).toBe(null); });",
    ].join('\n');
    const base = evaluateRubFake({
      candidateCode: code,
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
    });
    expect(base.findings.map((f) => f.ruleId)).toContain('RF_DOWNRANK_TYPE_ESCAPE_HATCH');

    const ablated = evaluateRubFake({
      candidateCode: code,
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
      config: { disabledRules: ['RF_DOWNRANK_TYPE_ESCAPE_HATCH'] },
    });
    expect(ablated.findings.map((f) => f.ruleId)).not.toContain('RF_DOWNRANK_TYPE_ESCAPE_HATCH');

    const reweighted = evaluateRubFake({
      candidateCode: code,
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
      config: { weights: { RF_DOWNRANK_TYPE_ESCAPE_HATCH: -0.5 } },
    });
    expect(
      reweighted.findings.find((f) => f.ruleId === 'RF_DOWNRANK_TYPE_ESCAPE_HATCH')?.weight,
    ).toBe(-0.5);

    expect(() => {
      validateRubFakeConfig({ weights: { RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT: -0.1 } });
    }).toThrow(RangeError);
    expect(() => {
      validateRubFakeConfig({ disabledRules: ['RF_NOPE' as RubFakeRuleId] });
    }).toThrow(RangeError);
  });

  it('defines every RubFakeRuleId in the declarative registry', () => {
    expect([...RUBFAKE_RULE_IDS].sort()).toEqual([...RubFakeRuleIdSchema.options].sort());
  });

  it('allows dynamic test harnesses (e.g. @typescript-eslint/rule-tester) when Vitest executed passing base and failing head tests', () => {
    const ruleTesterCode = [
      "import { afterAll, describe, it } from 'vitest';",
      "import { RuleTester } from '@typescript-eslint/rule-tester';",
      "import { parseToken } from '../src/auth.js';",
      'RuleTester.afterAll = afterAll;',
      'RuleTester.describe = describe;',
      'RuleTester.it = it;',
      'const ruleTester = new RuleTester();',
      "ruleTester.run('parse-token', parseToken, { valid: [], invalid: [{ code: 'x', errors: [{ messageId: \"bad\" }] }] });",
    ].join('\n');

    const executedReceipt = makeReceipt();
    // Matches real RuleTester receipts where Vitest executes tests registered dynamically and
    // static expect() detection flags suspiciousZeroAssertions=true.
    executedReceipt.baseRuns[0]!.suspiciousZeroAssertions = true;
    executedReceipt.headRuns[0]!.suspiciousZeroAssertions = true;

    const okVerdict = evaluateRubFake({
      candidateCode: ruleTesterCode,
      receipt: executedReceipt,
      diffContext: makeDiffContext(),
    });
    expect(okVerdict.action).not.toBe('KILL');
    expect(okVerdict.findings.map((f) => f.ruleId)).not.toContain(
      'RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS',
    );
    expect(okVerdict.findings.map((f) => f.ruleId)).toContain('RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT');

    // Guardrail 1: if Vitest actually executed 0 tests, RuleTester call still gets killed.
    const zeroExecutedReceipt = makeReceipt();
    zeroExecutedReceipt.baseRuns[0]!.numTotalTests = 0;
    zeroExecutedReceipt.baseRuns[0]!.numPassedTests = 0;
    const zeroVerdict = evaluateRubFake({
      candidateCode: ruleTesterCode,
      receipt: zeroExecutedReceipt,
      diffContext: makeDiffContext(),
    });
    expect(zeroVerdict.action).toBe('KILL');
    expect(zeroVerdict.findings.map((f) => f.ruleId)).toContain('RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS');

    // Guardrail 2: a file with zero call expressions (imports only) still gets killed.
    const importsOnly = "import { parseToken } from '../src/auth.js';\nexport const x = 1;\n";
    const emptyVerdict = evaluateRubFake({
      candidateCode: importsOnly,
      receipt: makeReceipt(),
      diffContext: makeDiffContext(),
    });
    expect(emptyVerdict.action).toBe('KILL');
    expect(emptyVerdict.findings.map((f) => f.ruleId)).toContain(
      'RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS',
    );

    // Guardrail 3 (B29): runtime calls without a known harness are not an exemption.
    const callsOnly = [
      "import { parseToken } from '../src/auth.js';",
      "console.log(parseToken('x'));",
    ].join('\n');
    expect(
      evaluateRubFake({
        candidateCode: callsOnly,
        receipt: executedReceipt,
        diffContext: makeDiffContext(),
      }).action,
    ).toBe('KILL');

    // Guardrail 4 (B29): re-running the repo's existing tests is never a new catching test.
    const reRunsExisting = [
      "import { RuleTester } from '@typescript-eslint/rule-tester';",
      "import '../src/auth.test.js';",
      'new RuleTester();',
    ].join('\n');
    expect(
      evaluateRubFake({
        candidateCode: reRunsExisting,
        receipt: executedReceipt,
        diffContext: makeDiffContext(),
      }).findings.map((f) => f.ruleId),
    ).toContain('RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS');
  });
});
