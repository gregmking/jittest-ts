import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REPORT_SCHEMA_VERSION,
  type CandidateAssessment,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type GeneratedCandidate,
  type JudgeVote,
  type PrVerificationReport,
  type RubFakeVerdict,
} from '@jittest-ts/core';
import {
  BenchmarkManifestSchema,
  LegacyCheckpointError,
  calibrateFusion,
  caseFileStem,
  computeAveragePrecision,
  computeBrierScore,
  computeExpectedCalibrationError,
  evaluateArmOutcomes,
  exactMcNemarPValue,
  filterManifestCases,
  holmAdjust,
  loadBenchmarkManifest,
  loadBenchmarkRunReports,
  renderAblationMarkdown,
  renderAblationText,
  renderCalibrationMarkdown,
  renderCalibrationText,
  rescoreReportOffline,
  runAblationSuite,
  runBenchmark,
  summarizeManifest,
  wilsonInterval,
  type BenchmarkCase,
  type BenchmarkManifest,
  type ScoredCaseOutcome,
} from './index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeManifest(): BenchmarkManifest {
  return BenchmarkManifestSchema.parse({
    schemaVersion: '1.0',
    name: 'unit-bench-v1',
    description: 'Synthetic balanced manifest for unit tests',
    repos: [
      { id: 'repo-a', url: 'https://example.com/repo-a.git', defaultPackage: '' },
      { id: 'repo-b', url: 'https://example.com/repo-b.git', defaultPackage: 'packages/core' },
    ],
    cases: [
      {
        id: 'dev-pos-1',
        repoId: 'repo-a',
        baseSha: '1111aaa',
        headSha: '1111bbb',
        label: 'bug_introducing',
        constructionMethod: 'true_historical_bug',
        split: 'dev',
        prTitle: 'refactor: simplify auth parser',
      },
      {
        id: 'dev-pos-2',
        repoId: 'repo-b',
        baseSha: '2222aaa',
        headSha: '2222bbb',
        label: 'bug_introducing',
        constructionMethod: 'reverted_fix_proxy',
        split: 'dev',
        prTitle: 'refactor: clean up cache key',
      },
      {
        id: 'dev-neg-1',
        repoId: 'repo-a',
        baseSha: '3333aaa',
        headSha: '3333bbb',
        label: 'clean_change',
        constructionMethod: 'intentional_bugfix',
        split: 'dev',
        prTitle: 'fix: reject empty tokens',
      },
      {
        id: 'dev-neg-2',
        repoId: 'repo-b',
        baseSha: '4444aaa',
        headSha: '4444bbb',
        label: 'clean_change',
        constructionMethod: 'clean_refactor',
        split: 'dev',
        prTitle: 'refactor: extract helper',
      },
      {
        id: 'eval-pos-1',
        repoId: 'repo-a',
        baseSha: '5555aaa',
        headSha: '5555bbb',
        label: 'bug_introducing',
        constructionMethod: 'true_historical_bug',
        split: 'eval',
        prTitle: 'perf: optimize clamp',
      },
      {
        id: 'eval-neg-1',
        repoId: 'repo-b',
        baseSha: '6666aaa',
        headSha: '6666bbb',
        label: 'clean_change',
        constructionMethod: 'clean_feature',
        split: 'eval',
        prTitle: 'feat: add strict flag',
      },
    ],
  });
}

function makeDiffContext(baseSha: string, headSha: string): DiffContextBundle {
  return {
    schemaVersion: '1.0',
    repoRoot: '/repo',
    baseSha,
    headSha,
    extractedAt: '2026-12-01T12:00:00.000Z',
    owningPackages: [
      { name: 'pkg', rootDir: '/repo', relativeRootDir: '', packageManager: 'pnpm' },
    ],
    changedFiles: [
      {
        path: 'src/auth.ts',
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
        filePath: 'src/auth.ts',
        exported: true,
        status: 'modified',
        signatureChanged: false,
        eligibleForCatchingTest: true,
      },
    ],
    referencedTypes: [],
    relatedTestFiles: [],
    lockfileChanged: false,
  };
}

function makeReportForCase(
  spec: BenchmarkCase,
  opts: {
    candidates: {
      id: string;
      strategy: 'dodgy-diff' | 'intent-aware';
      generatedByStrategies?: ('dodgy-diff' | 'intent-aware')[];
      code: string;
      rubFake: RubFakeVerdict;
      votes: JudgeVote[];
      decision: CandidateAssessment['decision'];
      finalScore: number;
    }[];
  },
): PrVerificationReport {
  const candidates: GeneratedCandidate[] = opts.candidates.map((c) => ({
    schemaVersion: '1.0',
    candidateId: c.id,
    strategy: c.strategy,
    ...(c.generatedByStrategies ? { generatedByStrategies: c.generatedByStrategies } : {}),
    provider: 'openai',
    model: 'gpt-gen',
    title: `Test ${c.id}`,
    targetSymbol: 'parseToken',
    hypothesis: 'h',
    code: c.code,
    repairAttempts: 0,
    generatedAt: '2026-12-01T12:00:00.000Z',
  }));

  const receipts: CandidateVerificationReceipt[] = opts.candidates.map((c) => ({
    schemaVersion: '1.0',
    candidateId: c.id,
    candidateFilePath: `__ephemeral_catch__/${c.id}.test.ts`,
    baseSha: spec.baseSha,
    headSha: spec.headSha,
    backend: 'local-worktree',
    verdict: 'VERIFIED_WEAK_CATCH',
    verdictReason: 'base=PASS head=ASSERTION_FAILURE',
    determinism: { runsPerRevision: 2, baseConsistent: true, headConsistent: true },
    baseRuns: [
      {
        revision: 'base',
        sha: spec.baseSha,
        runIndex: 1,
        outcome: 'PASS',
        exitCode: 0,
        timedOut: false,
        durationMs: 20,
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
        suspiciousZeroAssertions: false,
        errors: [],
        stdoutExcerpt: '',
        stderrExcerpt: '',
      },
      {
        revision: 'base',
        sha: spec.baseSha,
        runIndex: 2,
        outcome: 'PASS',
        exitCode: 0,
        timedOut: false,
        durationMs: 20,
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
        suspiciousZeroAssertions: false,
        errors: [],
        stdoutExcerpt: '',
        stderrExcerpt: '',
      },
    ],
    headRuns: [
      {
        revision: 'head',
        sha: spec.headSha,
        runIndex: 1,
        outcome: 'ASSERTION_FAILURE',
        exitCode: 1,
        timedOut: false,
        durationMs: 22,
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 1,
        suspiciousZeroAssertions: false,
        errors: [
          {
            name: 'AssertionError',
            message: 'expected a to be b',
            classification: 'ASSERTION_FAILURE',
            actual: 'a',
            expected: 'b',
          },
        ],
        stdoutExcerpt: '',
        stderrExcerpt: '',
      },
      {
        revision: 'head',
        sha: spec.headSha,
        runIndex: 2,
        outcome: 'ASSERTION_FAILURE',
        exitCode: 1,
        timedOut: false,
        durationMs: 22,
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 1,
        suspiciousZeroAssertions: false,
        errors: [
          {
            name: 'AssertionError',
            message: 'expected a to be b',
            classification: 'ASSERTION_FAILURE',
            actual: 'a',
            expected: 'b',
          },
        ],
        stdoutExcerpt: '',
        stderrExcerpt: '',
      },
    ],
    verifiedAt: '2026-12-01T12:00:00.000Z',
  }));

  const assessments: CandidateAssessment[] = opts.candidates.map((c) => ({
    schemaVersion: '1.0',
    candidateId: c.id,
    decision: c.decision,
    finalScore: c.finalScore,
    ...(c.votes.length > 0
      ? {
          meanJudgeProbability:
            c.votes.reduce((a, v) => a + v.regressionProbability, 0) / c.votes.length,
        }
      : {}),
    voteSpread: 0,
    majorityLabel: c.votes[0]?.label ?? 'UNCERTAIN',
    ensembleStatus: c.votes.length > 0 ? 'OK' : 'GATED',
    rubFakeAction: c.rubFake.action,
    rubFakePriorScore: c.rubFake.priorScore,
    votes: c.votes,
    assessedAt: '2026-12-01T12:00:00.000Z',
  }));

  const surfacedCatches = assessments.filter((a) => a.decision === 'SURFACE_CATCH');

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    provenance: {
      toolVersion: '0.1.0',
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      config: {},
      llm: {
        generator: { provider: 'openai', model: 'gpt-gen' },
        judges: [
          { judgeId: 'openai:gpt-gen', provider: 'openai', model: 'gpt-gen' },
          { judgeId: 'anthropic:claude-judge', provider: 'anthropic', model: 'claude-judge' },
        ],
        judgeIsGenerator: true,
      },
      replay: false,
    },
    repoRoot: '/repo',
    baseSha: spec.baseSha,
    headSha: spec.headSha,
    diffContext: makeDiffContext(spec.baseSha, spec.headSha),
    candidates,
    receipts,
    rubFakeVerdicts: opts.candidates.map((c) => c.rubFake),
    assessments,
    surfacedCatches,
    telemetry: {
      totalDurationMs: 1200,
      inputTokens: 1000,
      outputTokens: 500,
      funnel: {
        generated: candidates.length,
        repairedOnBase: 0,
        verifiedWeakCatches: receipts.length,
        survivedRubFake: opts.candidates.filter((c) => c.rubFake.action !== 'KILL').length,
        assessed: assessments.length,
        surfaced: surfacedCatches.length,
      },
    },
    completedAt: '2026-12-01T12:00:00.000Z',
  };
}

function makeVote(judgeId: string, label: JudgeVote['label'], prob: number): JudgeVote {
  const [provider = 'mock', model = judgeId] = judgeId.split(':');
  return {
    judgeId,
    provider,
    model,
    label,
    regressionProbability: prob,
    severity: 'HIGH',
    rationale: `Judge ${judgeId} voted ${label}`,
    citedRubFakeRules: [],
    parseStatus: 'OK',
    latencyMs: 50,
  };
}

const CLEAN_CODE = [
  "import { expect, it } from 'vitest';",
  "import { parseToken } from '../src/auth.js';",
  "it('trims token', () => { expect(parseToken(' a ')).toBe('a'); });",
].join('\n');

const SNAPSHOT_KILL_CODE = [
  "import { expect, it } from 'vitest';",
  "import { parseToken } from '../src/auth.js';",
  "it('snapshot', () => { expect(parseToken(' a ')).toMatchInlineSnapshot('\"a\"'); });",
].join('\n');

function makeBoostRubFake(id: string): RubFakeVerdict {
  return {
    schemaVersion: '1.0',
    candidateId: id,
    action: 'BOOST',
    priorScore: 0.8,
    scoreDelta: 0.3,
    summary: 'BOOST',
    findings: [
      {
        ruleId: 'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
        severity: 'BOOST',
        weight: 0.2,
        message: 'clean',
      },
      {
        ruleId: 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
        severity: 'BOOST',
        weight: 0.1,
        message: 'direct',
      },
    ],
    metrics: {
      activeTestCount: 1,
      skippedOrOnlyCount: 0,
      assertionCount: 1,
      strongAssertionCount: 1,
      weakAssertionCount: 0,
      mockCallCount: 0,
      typeEscapeHatchCount: 0,
      targetedChangedSymbols: ['parseToken'],
      matchedChangedFiles: ['src/auth.ts'],
    },
  };
}

function makeSnapshotKillRubFake(id: string): RubFakeVerdict {
  return {
    schemaVersion: '1.0',
    candidateId: id,
    action: 'KILL',
    priorScore: 0,
    scoreDelta: 0,
    summary: 'KILL snapshot',
    findings: [
      {
        ruleId: 'RF_KILL_SNAPSHOT_ASSERTION',
        severity: 'KILL',
        weight: 0,
        message: 'snapshot killed',
      },
    ],
    metrics: {
      activeTestCount: 1,
      skippedOrOnlyCount: 0,
      assertionCount: 1,
      strongAssertionCount: 0,
      weakAssertionCount: 0,
      mockCallCount: 0,
      typeEscapeHatchCount: 0,
      targetedChangedSymbols: ['parseToken'],
      matchedChangedFiles: ['src/auth.ts'],
    },
  };
}

describe('@jittest-ts/benchmark manifest validation', () => {
  it('validates a balanced manifest and summarizes splits, labels, and repos', async () => {
    const manifest = makeManifest();
    const summary = summarizeManifest(manifest);
    expect(summary.totalCases).toBe(6);
    expect(summary.byLabel).toEqual({ bug_introducing: 3, clean_change: 3 });
    expect(summary.bySplit).toEqual({ dev: 4, eval: 2 });
    expect(summary.warnings).toEqual([]);
    expect(filterManifestCases(manifest, { split: 'dev', pattern: 'repo-a' })).toHaveLength(2);

    const dir = await makeTempDir('jittest-bench-manifest-');
    const file = path.join(dir, 'manifest.json');
    await fs.writeFile(file, JSON.stringify(manifest), 'utf8');
    const loaded = await loadBenchmarkManifest(file);
    expect(loaded.name).toBe('unit-bench-v1');
  });

  it('validates the committed benchmarks/v1/manifest.json corpus (>= 50 balanced cases, zero warnings)', async () => {
    const manifestPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../benchmarks/v1/manifest.json',
    );
    const loaded = await loadBenchmarkManifest(manifestPath);
    const summary = summarizeManifest(loaded);
    expect(summary.totalCases).toBeGreaterThanOrEqual(50);
    expect(summary.warnings).toEqual([]);
    expect(summary.byLabel.bug_introducing).toBeGreaterThanOrEqual(20);
    expect(summary.byLabel.clean_change).toBeGreaterThanOrEqual(20);
    expect(summary.bySplit.dev).toBeGreaterThanOrEqual(15);
    expect(summary.bySplit.eval).toBeGreaterThanOrEqual(15);
  });

  it('rejects label/method mismatch, duplicate IDs, unknown repoId, and dev/eval commit-pair leakage', () => {
    const base = makeManifest();

    // Label/constructionMethod mismatch
    expect(
      BenchmarkManifestSchema.safeParse({
        ...base,
        cases: [{ ...base.cases[0]!, constructionMethod: 'clean_refactor' }],
      }).success,
    ).toBe(false);

    // Duplicate case ID
    expect(
      BenchmarkManifestSchema.safeParse({
        ...base,
        cases: [base.cases[0]!, { ...base.cases[1]!, id: base.cases[0]!.id }],
      }).success,
    ).toBe(false);

    // Dev/eval leakage (even when the same commit pair is reversed across splits!)
    expect(
      BenchmarkManifestSchema.safeParse({
        ...base,
        cases: [
          base.cases[0]!, // dev: 1111aaa -> 1111bbb
          {
            ...base.cases[2]!,
            id: 'eval-leaked-reverse',
            repoId: 'repo-a',
            baseSha: '1111bbb',
            headSha: '1111aaa',
            split: 'eval',
          },
        ],
      }).success,
    ).toBe(false);
  });
});

describe('@jittest-ts/benchmark statistical primitives', () => {
  it('computes accurate Wilson 95% intervals and handles zero total gracefully', () => {
    const ci = wilsonInterval(8, 10);
    expect(ci.estimate).toBe(0.8);
    expect(ci.lower).toBeCloseTo(0.4902, 3);
    expect(ci.upper).toBeCloseTo(0.9433, 3);
    expect(wilsonInterval(0, 0)).toEqual({
      estimate: 0,
      lower: 0,
      upper: 0,
      successes: 0,
      total: 0,
    });
  });

  it('computes exact two-sided McNemar p-values matching analytical binomial reference values', () => {
    expect(exactMcNemarPValue(0, 0)).toBe(1);
    expect(exactMcNemarPValue(5, 5)).toBe(1);
    // 2 * (1 / 2^10) = 2 / 1024 = 0.001953125 -> 0.0020
    expect(exactMcNemarPValue(10, 0)).toBe(0.002);
    // 2 * ((1 + 7) / 128) = 16 / 128 = 0.125
    expect(exactMcNemarPValue(6, 1)).toBe(0.125);
  });

  it('computes PR-AUC, Brier score, ECE, and stratified arm metrics accurately', () => {
    const makeOutcome = (
      id: string,
      label: BenchmarkCase['label'],
      pred: boolean,
      score: number,
    ): ScoredCaseOutcome => ({
      caseId: id,
      label,
      constructionMethod: label === 'bug_introducing' ? 'true_historical_bug' : 'clean_refactor',
      repoId: 'repo-a',
      split: 'eval',
      predictedPositive: pred,
      topScore: score,
      durationMs: 1000,
      inputTokens: 1000,
      outputTokens: 500,
      funnel: {
        generated: 2,
        repairedOnBase: 0,
        verifiedWeakCatches: 1,
        survivedRubFake: 1,
        assessed: 1,
        surfaced: pred ? 1 : 0,
      },
    });

    const perfect = [
      makeOutcome('p1', 'bug_introducing', true, 1.0),
      makeOutcome('p2', 'bug_introducing', true, 1.0),
      makeOutcome('n1', 'clean_change', false, 0.0),
      makeOutcome('n2', 'clean_change', false, 0.0),
    ];
    expect(computeAveragePrecision(perfect)).toBe(1);
    expect(computeBrierScore(perfect)).toBe(0);
    expect(computeExpectedCalibrationError(perfect)).toBe(0);

    const arm = evaluateArmOutcomes(perfect, { inputUsd: 1, outputUsd: 2 });
    expect(arm.f1).toBe(1);
    expect(arm.tokens.estimatedCostUsd).toBe(0.008);
    expect(arm.byMethod.true_historical_bug?.recall.estimate).toBe(1);
    expect(arm.byRepo['repo-a']?.falsePositiveRate.estimate).toBe(0);
  });
});

describe('@jittest-ts/benchmark offline ablation, calibration & renderers', () => {
  it('runs strategy, RubFake, LORO, single-judge vs ensemble ablations and dev->eval calibration', () => {
    const manifest = makeManifest();
    const reports = new Map<string, PrVerificationReport>();

    for (const spec of manifest.cases) {
      if (spec.id === 'dev-pos-1' || spec.id === 'eval-pos-1') {
        // Caught by deduplicated candidate produced by BOTH strategies
        reports.set(
          spec.id,
          makeReportForCase(spec, {
            candidates: [
              {
                id: `${spec.id}-c1`,
                strategy: 'dodgy-diff',
                generatedByStrategies: ['dodgy-diff', 'intent-aware'],
                code: CLEAN_CODE,
                rubFake: makeBoostRubFake(`${spec.id}-c1`),
                votes: [
                  makeVote('openai:gpt-gen', 'TRUE_REGRESSION', 0.9),
                  makeVote('anthropic:claude-judge', 'TRUE_REGRESSION', 0.85),
                ],
                decision: 'SURFACE_CATCH',
                finalScore: 0.8563,
              },
            ],
          }),
        );
      } else if (spec.id === 'dev-pos-2') {
        // Caught ONLY by dodgy-diff, moderately high score (0.64) -> benefits from calibration
        reports.set(
          spec.id,
          makeReportForCase(spec, {
            candidates: [
              {
                id: `${spec.id}-c1`,
                strategy: 'dodgy-diff',
                generatedByStrategies: ['dodgy-diff'],
                code: CLEAN_CODE,
                rubFake: makeBoostRubFake(`${spec.id}-c1`),
                votes: [
                  makeVote('openai:gpt-gen', 'TRUE_REGRESSION', 0.62),
                  makeVote('anthropic:claude-judge', 'TRUE_REGRESSION', 0.6),
                ],
                decision: 'BORDERLINE_REVIEW',
                finalScore: 0.6575,
              },
            ],
          }),
        );
      } else if (spec.id === 'dev-neg-1') {
        // RubFake KILL candidate whose recorded judge votes would have caused a false positive if RubFake were disabled!
        reports.set(
          spec.id,
          makeReportForCase(spec, {
            candidates: [
              {
                id: `${spec.id}-c1`,
                strategy: 'dodgy-diff',
                generatedByStrategies: ['dodgy-diff'],
                code: SNAPSHOT_KILL_CODE,
                rubFake: makeSnapshotKillRubFake(`${spec.id}-c1`),
                votes: [
                  makeVote('openai:gpt-gen', 'TRUE_REGRESSION', 0.85),
                  makeVote('anthropic:claude-judge', 'TRUE_REGRESSION', 0.8),
                ],
                decision: 'SUPPRESS',
                finalScore: 0,
              },
            ],
          }),
        );
      } else {
        // Clean negative suppressed by judges
        reports.set(
          spec.id,
          makeReportForCase(spec, {
            candidates: [
              {
                id: `${spec.id}-c1`,
                strategy: 'intent-aware',
                generatedByStrategies: ['intent-aware'],
                code: CLEAN_CODE,
                rubFake: makeBoostRubFake(`${spec.id}-c1`),
                votes: [
                  makeVote('openai:gpt-gen', 'INTENTIONAL_CHANGE', 0.1),
                  makeVote('anthropic:claude-judge', 'INTENTIONAL_CHANGE', 0.1),
                ],
                decision: 'SUPPRESS',
                finalScore: 0.275,
              },
            ],
          }),
        );
      }
    }

    const suite = runAblationSuite(manifest, reports);
    expect(suite.evaluatedCases).toBe(6);

    const armById = new Map(suite.arms.map((a) => [a.armId, a]));
    const full = armById.get('full')!;
    const noRubFake = armById.get('rubfake:none')!;
    const selfJudge = armById.get('judge:openai:gpt-gen')!;
    const crossJudge = armById.get('judge:anthropic:claude-judge')!;
    const intentOnly = armById.get('strategy:intent-aware')!;

    // Full has 0% FPR because RubFake killed dev-neg-1; disabling RubFake increases FPR!
    expect(full.metrics.falsePositiveRate.estimate).toBe(0);
    expect(noRubFake.metrics.falsePositiveRate.estimate).toBeGreaterThan(0);

    // Self-judge tagging works from report provenance
    expect(selfJudge.judgeIsGenerator).toBe(true);
    expect(crossJudge.judgeIsGenerator).toBe(false);

    // Strategy provenance credits shared deduplicated candidates to intent-aware too
    expect(intentOnly.metrics.confusion.tp).toBe(2);

    // LORO table captures RF_KILL_SNAPSHOT_ASSERTION's positive FPR delta when disabled
    const snapLoro = suite.loroRubFakeRules.find((r) => r.ruleId === 'RF_KILL_SNAPSHOT_ASSERTION');
    expect(snapLoro?.triggeredOnNegatives).toBe(1);
    expect(snapLoro?.fprDeltaWhenDisabled).toBeGreaterThan(0);

    // Offline single-case rescore sanity check
    const single = rescoreReportOffline(manifest.cases[0]!, reports.get('dev-pos-1')!, {
      strategyMode: 'dodgy-diff',
    });
    expect(single.predictedPositive).toBe(true);

    // Calibration on dev lowers surfaceThreshold to recover dev-pos-2 while keeping dev FPR <= 0.10
    const cal = calibrateFusion(manifest, reports, { maxFpr: 0.1 });
    expect(cal.constraintSatisfied).toBe(true);
    expect(cal.devCalibrated.f1).toBeGreaterThan(cal.devDefault.f1);
    expect(cal.devCalibrated.falsePositiveRate.estimate).toBeLessThanOrEqual(0.1);
    expect(cal.evalCalibrated.falsePositiveRate.estimate).toBe(0);

    // Markdown & text renderers produce well-formed tables
    const md = renderAblationMarkdown(suite);
    expect(md).toContain('Ablation Matrix');
    expect(md).toContain('RF_KILL_SNAPSHOT_ASSERTION');
    expect(md).toContain('_(self-judge)_');
    expect(renderAblationText(suite)).toContain('full');
    expect(renderCalibrationMarkdown(cal)).toContain('Recommended `jittest.config.json` Snippet');
    expect(renderCalibrationText(cal)).toContain('Fusion Calibration');
  });
});

describe('@jittest-ts/benchmark resumable runner', () => {
  it('resumes completed cases, isolates per-case errors, and serializes same-repo work', async () => {
    const manifest = makeManifest();
    const reposDir = await makeTempDir('jittest-bench-repos-');
    const outDir = await makeTempDir('jittest-bench-out-');
    await fs.mkdir(path.join(reposDir, 'repo-a'));
    await fs.mkdir(path.join(reposDir, 'repo-b'));

    const activeByRepo = new Map<string, number>();
    let maxRepoOverlap = 0;
    const executedIds: string[] = [];

    const first = await runBenchmark({
      manifest,
      reposDir,
      outDir,
      split: 'dev',
      concurrency: 4,
      executeCase: async (spec) => {
        const cur = (activeByRepo.get(spec.repoId) ?? 0) + 1;
        activeByRepo.set(spec.repoId, cur);
        maxRepoOverlap = Math.max(maxRepoOverlap, cur);
        executedIds.push(spec.id);
        await new Promise((r) => setTimeout(r, 15));
        activeByRepo.set(spec.repoId, cur - 1);

        if (spec.id === 'dev-neg-2') {
          throw new Error('simulated transient repo error');
        }
        return makeReportForCase(spec, { candidates: [] });
      },
    });

    expect(maxRepoOverlap).toBe(1);
    expect(first.summary.succeeded).toBe(3);
    expect(first.summary.failed).toBe(1);
    expect(first.summary.resumed).toBe(0);

    // Second run resumes the 3 succeeded cases and retries only the failed case
    const secondExecuted: string[] = [];
    const second = await runBenchmark({
      manifest,
      reposDir,
      outDir,
      split: 'dev',
      executeCase: async (spec) => {
        secondExecuted.push(spec.id);
        return makeReportForCase(spec, { candidates: [] });
      },
    });

    expect(second.summary.resumed).toBe(3);
    expect(second.summary.succeeded).toBe(1);
    expect(second.summary.failed).toBe(0);
    expect(secondExecuted).toEqual(['dev-neg-2']);

    const reloaded = await loadBenchmarkRunReports(manifest, outDir);
    expect(reloaded.size).toBe(4);
  });

  it('runs distinct repos concurrently even when earlier manifest entries share one repo', async () => {
    const manifest: BenchmarkManifest = {
      schemaVersion: '1.0',
      name: 'concurrency-test',
      repos: [
        { id: 'repo-a', url: 'https://example.com/a.git' },
        { id: 'repo-b', url: 'https://example.com/b.git' },
      ],
      cases: [
        {
          id: 'a-1',
          repoId: 'repo-a',
          baseSha: '1111aaa',
          headSha: '1111bbb',
          label: 'bug_introducing',
          constructionMethod: 'reverted_fix_proxy',
          split: 'dev',
          prTitle: 'a-1',
        },
        {
          id: 'a-2',
          repoId: 'repo-a',
          baseSha: '2222aaa',
          headSha: '2222bbb',
          label: 'bug_introducing',
          constructionMethod: 'reverted_fix_proxy',
          split: 'dev',
          prTitle: 'a-2',
        },
        {
          id: 'a-3',
          repoId: 'repo-a',
          baseSha: '3333aaa',
          headSha: '3333bbb',
          label: 'bug_introducing',
          constructionMethod: 'reverted_fix_proxy',
          split: 'dev',
          prTitle: 'a-3',
        },
        {
          id: 'a-4',
          repoId: 'repo-a',
          baseSha: '4444aaa',
          headSha: '4444bbb',
          label: 'bug_introducing',
          constructionMethod: 'reverted_fix_proxy',
          split: 'dev',
          prTitle: 'a-4',
        },
        {
          id: 'b-1',
          repoId: 'repo-b',
          baseSha: '5555aaa',
          headSha: '5555bbb',
          label: 'clean_change',
          constructionMethod: 'clean_refactor',
          split: 'dev',
          prTitle: 'b-1',
        },
      ],
    };

    const reposDir = await makeTempDir('jittest-bench-conc-repos-');
    const outDir = await makeTempDir('jittest-bench-conc-out-');
    await fs.mkdir(path.join(reposDir, 'repo-a'));
    await fs.mkdir(path.join(reposDir, 'repo-b'));

    let globalActive = 0;
    let maxGlobalOverlap = 0;
    const activeByRepo = new Map<string, number>();
    let maxRepoOverlap = 0;
    let firstRepoACaseSawRepoB = false;
    let firstRepoAId: string | null = null;
    let releaseFirstRepoA!: () => void;
    const firstRepoACanFinish = new Promise<void>((resolve) => {
      releaseFirstRepoA = resolve;
    });

    await runBenchmark({
      manifest,
      reposDir,
      outDir,
      force: true,
      concurrency: 2,
      executeCase: async (spec) => {
        globalActive += 1;
        maxGlobalOverlap = Math.max(maxGlobalOverlap, globalActive);
        const repoCount = (activeByRepo.get(spec.repoId) ?? 0) + 1;
        activeByRepo.set(spec.repoId, repoCount);
        maxRepoOverlap = Math.max(maxRepoOverlap, repoCount);

        if (spec.repoId === 'repo-a' && firstRepoAId === null) {
          firstRepoAId = spec.id;
          const winner = await Promise.race([
            firstRepoACanFinish.then(() => 'repo-b-overlapped' as const),
            new Promise<'timed-out'>((r) =>
              setTimeout(() => {
                r('timed-out');
              }, 200),
            ),
          ]);
          firstRepoACaseSawRepoB = winner === 'repo-b-overlapped';
        } else if (spec.repoId === 'repo-b') {
          releaseFirstRepoA();
          await new Promise((r) => setTimeout(r, 15));
        } else {
          await new Promise((r) => setTimeout(r, 10));
        }

        activeByRepo.set(spec.repoId, (activeByRepo.get(spec.repoId) ?? 1) - 1);
        globalActive -= 1;
        return makeReportForCase(spec, { candidates: [] });
      },
    });

    expect(maxRepoOverlap).toBe(1);
    expect(maxGlobalOverlap).toBe(2);
    // The first repo-a case must overlap with repo-b immediately (not starve behind queued repo-a cases)
    expect(firstRepoACaseSawRepoB).toBe(true);
  });
});

describe('@jittest-ts/benchmark validity fixes (post-Phase-5 review)', () => {
  it('Holm-adjusts p-values monotonically in input order (V5)', () => {
    expect(holmAdjust([0.01, 0.04, 0.03])).toEqual([0.03, 0.06, 0.06]);
    expect(holmAdjust([0.5, 0.9])).toEqual([1, 1]);
    expect(holmAdjust([])).toEqual([]);
  });

  it('attributes arm tokens by role when reports carry usageByRole (V1)', () => {
    const spec = makeManifest().cases[0]!;
    const report = makeReportForCase(spec, { candidates: [] });
    report.telemetry.inputTokens = 1000;
    report.telemetry.outputTokens = 100;
    report.telemetry.usageByRole = {
      generation: {
        'dodgy-diff': { inputTokens: 300, outputTokens: 30 },
        'intent-aware': { inputTokens: 200, outputTokens: 20 },
      },
      repair: { inputTokens: 100, outputTokens: 10 },
      judges: {
        'a:j1': { inputTokens: 250, outputTokens: 25 },
        'b:j2': { inputTokens: 150, outputTokens: 15 },
      },
    };
    const full = rescoreReportOffline(spec, report);
    expect([full.inputTokens, full.outputTokens, full.tokensAttributed]).toEqual([1000, 100, true]);
    const dodgyOneJudge = rescoreReportOffline(spec, report, {
      strategyMode: 'dodgy-diff',
      judgeIds: ['a:j1'],
    });
    expect([dodgyOneJudge.inputTokens, dodgyOneJudge.outputTokens]).toEqual([650, 65]);
    const zeroJudge = rescoreReportOffline(spec, report, { judgeIds: [] });
    expect(zeroJudge.inputTokens).toBe(600);

    delete report.telemetry.usageByRole;
    const legacy = rescoreReportOffline(spec, report, { judgeIds: [] });
    expect([legacy.inputTokens, legacy.tokensAttributed]).toEqual([1000, false]);
  });

  it('rejects case ids that collide on checkpoint file stems (B32)', () => {
    const manifest = makeManifest();
    const first = manifest.cases[0]!;
    const collision = {
      ...manifest.cases[1]!,
      id: first.id.replace(/-/g, '/'),
    };
    const parsed = BenchmarkManifestSchema.safeParse({
      ...manifest,
      cases: [...manifest.cases.slice(0, 1), { ...first, id: 'x/y' }, { ...collision, id: 'x_y' }],
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain('same file stem');
  });

  it('only resumes checkpoints whose configuration fingerprint matches (V4)', async () => {
    const manifest = makeManifest();
    const reposDir = await makeTempDir('jittest-bench-fp-repos-');
    const outDir = await makeTempDir('jittest-bench-fp-out-');
    await fs.mkdir(path.join(reposDir, 'repo-a'));
    await fs.mkdir(path.join(reposDir, 'repo-b'));
    const run = (fingerprint: string, resumeAny = false) => {
      const executed: string[] = [];
      return runBenchmark({
        manifest,
        reposDir,
        outDir,
        split: 'dev',
        fingerprint: () => fingerprint,
        resumeAny,
        executeCase: async (spec) => {
          executed.push(spec.id);
          return makeReportForCase(spec, { candidates: [] });
        },
      }).then((r) => ({ ...r, executed }));
    };

    const first = await run('cfg-A');
    expect(first.executed).toHaveLength(4);
    const same = await run('cfg-A');
    expect(same.executed).toHaveLength(0);
    expect(same.summary.entries.every((e) => e.fingerprint === 'cfg-A')).toBe(true);
    const changed = await run('cfg-B');
    expect(changed.executed).toHaveLength(4);
    const mixed = await run('cfg-C', true);
    expect(mixed.executed).toHaveLength(0);
    expect(mixed.summary.mixedConfig).toBe(true);
  });

  it('refuses pre-fingerprint checkpoints and only flags mixedConfig for reused ones', async () => {
    const manifest = makeManifest();
    const reposDir = await makeTempDir('jittest-bench-legacy-repos-');
    const outDir = await makeTempDir('jittest-bench-legacy-out-');
    await fs.mkdir(path.join(reposDir, 'repo-a'));
    await fs.mkdir(path.join(reposDir, 'repo-b'));
    const exec = async (spec: BenchmarkCase) => makeReportForCase(spec, { candidates: [] });

    // A run from before fingerprints existed leaves reports without .fingerprint files.
    await runBenchmark({ manifest, reposDir, outDir, split: 'dev', executeCase: exec });
    await expect(
      runBenchmark({
        manifest,
        reposDir,
        outDir,
        split: 'dev',
        fingerprint: () => 'cfg',
        executeCase: () => Promise.reject(new Error('must not re-execute')),
      }),
    ).rejects.toBeInstanceOf(LegacyCheckpointError);

    // A corrupt mismatched checkpoint is re-executed under --resume-any, not counted as mixed.
    const firstDev = filterManifestCases(manifest, { split: 'dev' })[0]!;
    await fs.writeFile(
      path.join(outDir, 'cases', `${caseFileStem(firstDev.id)}.report.json`),
      '{ truncated',
    );
    const stale: string[] = [];
    const mixed = await runBenchmark({
      manifest,
      reposDir,
      outDir,
      split: 'dev',
      fingerprint: () => 'cfg',
      resumeAny: true,
      onStaleCheckpoint: (id) => stale.push(id),
      executeCase: exec,
    });
    expect(mixed.summary.succeeded).toBe(1);
    expect(mixed.summary.resumed).toBe(3);
    expect(mixed.summary.mixedConfig).toBe(true);
    expect(stale).toEqual([]);

    // Now every checkpoint is either fingerprinted 'cfg' or legacy; a corrupt-only resume is clean.
    const outDir2 = await makeTempDir('jittest-bench-legacy-out2-');
    await runBenchmark({
      manifest,
      reposDir,
      outDir: outDir2,
      split: 'dev',
      fingerprint: () => 'old',
      executeCase: exec,
    });
    for (const spec of filterManifestCases(manifest, { split: 'dev' })) {
      await fs.writeFile(
        path.join(outDir2, 'cases', `${caseFileStem(spec.id)}.report.json`),
        '{ truncated',
      );
    }
    const clean = await runBenchmark({
      manifest,
      reposDir,
      outDir: outDir2,
      split: 'dev',
      fingerprint: () => 'new',
      resumeAny: true,
      executeCase: exec,
    });
    expect(clean.summary.mixedConfig).toBeUndefined();
  });

  it('includes the calibrated disagreementPenalty in the config snippet (V3)', () => {
    const manifest = makeManifest();
    const reports = new Map(
      manifest.cases.map((c) => [c.id, makeReportForCase(c, { candidates: [] })] as const),
    );
    const cal = calibrateFusion(manifest, reports, {
      grid: { rubFakeWeights: [0.25], surfaceThresholds: [0.7], disagreementPenalties: [0.1] },
    });
    expect(cal.jittestConfigSnippet).toEqual({
      rubfakeWeight: 0.25,
      surfaceThreshold: 0.7,
      disagreementPenalty: 0.1,
    });
  });
});
