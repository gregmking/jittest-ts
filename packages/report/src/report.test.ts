import { describe, expect, it } from 'vitest';
import type { PrVerificationReport } from '@jittest-ts/core';
import { renderReportMarkdown, renderReportText } from './index.js';

function makeReport(overrides: Partial<PrVerificationReport> = {}): PrVerificationReport {
  const assessment = {
    schemaVersion: '1.0' as const,
    candidateId: 'dodgy-diff-01',
    decision: 'SURFACE_CATCH' as const,
    finalScore: 0.88,
    meanJudgeProbability: 0.9,
    voteSpread: 0.04,
    majorityLabel: 'TRUE_REGRESSION' as const,
    ensembleStatus: 'OK' as const,
    rubFakeAction: 'BOOST' as const,
    rubFakePriorScore: 0.8,
    votes: [
      {
        judgeId: 'j1',
        provider: 'mock',
        model: 'm',
        label: 'TRUE_REGRESSION' as const,
        regressionProbability: 0.9,
        severity: 'HIGH' as const,
        rationale: 'Lower bound | dropped',
        citedRubFakeRules: [],
        parseStatus: 'OK' as const,
        latencyMs: 1,
      },
    ],
    assessedAt: '2026-12-01T00:00:00.000Z',
  };
  return {
    schemaVersion: '1.1',
    provenance: {
      toolVersion: '0.1.0',
      nodeVersion: 'v24.0.0',
      platform: 'linux-x64',
      config: {},
      llm: {
        generator: { provider: 'mock', model: 'm' },
        judges: [{ judgeId: 'j1', provider: 'mock', model: 'm' }],
        judgeIsGenerator: true,
      },
      replay: false,
    },
    repoRoot: '/repo',
    baseSha: 'aaaaaaaaaaaa',
    headSha: 'bbbbbbbbbbbb',
    diffContext: {
      schemaVersion: '1.0',
      repoRoot: '/repo',
      baseSha: 'aaaaaaaaaaaa',
      headSha: 'bbbbbbbbbbbb',
      extractedAt: '2026-12-01T00:00:00.000Z',
      owningPackages: [],
      changedFiles: [],
      changedSymbols: [],
      referencedTypes: [],
      relatedTestFiles: [],
      lockfileChanged: false,
    },
    candidates: [
      {
        schemaVersion: '1.0',
        candidateId: 'dodgy-diff-01',
        strategy: 'dodgy-diff',
        provider: 'mock',
        model: 'm',
        title: 'clamps below min',
        targetSymbol: 'clamp',
        hypothesis: 'h',
        code: "it('x', () => { expect(`a`).toBe('```'); });",
        repairAttempts: 0,
        generatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    receipts: [],
    rubFakeVerdicts: [],
    assessments: [assessment],
    surfacedCatches: [assessment],
    telemetry: {
      totalDurationMs: 1234,
      inputTokens: 10,
      outputTokens: 5,
      funnel: {
        generated: 1,
        repairedOnBase: 0,
        verifiedWeakCatches: 1,
        survivedRubFake: 1,
        assessed: 1,
        surfaced: 1,
      },
      strategyErrors: [{ strategy: 'intent-aware', message: 'HTTP 503' }],
    },
    completedAt: '2026-12-01T00:00:01.000Z',
    ...overrides,
  };
}

describe('report renderers', () => {
  it('renders PR-comment Markdown with catches, escaping, and warnings', () => {
    const md = renderReportMarkdown(makeReport());
    expect(md).toContain('## jittest-ts: 1 likely regression caught');
    expect(md).toContain('| 1 | 0 | 1 | 1 | 1 | 1 |');
    expect(md).toContain('Lower bound \\| dropped');
    // Fence must be longer than the triple backticks inside the candidate code.
    expect(md).toContain('````ts');
    expect(md).toContain('Generation strategy `intent-aware` failed: HTTP 503');
    expect(md).toContain('self-preference risk');
    expect(md).toContain('jittest-ts 0.1.0');
  });

  it('renders the no-catch Markdown header and text summary', () => {
    const empty = makeReport({ surfacedCatches: [], assessments: [] });
    expect(renderReportMarkdown(empty)).toContain('## jittest-ts: no regressions caught');
    const text = renderReportText(makeReport());
    expect(text).toContain('surfaced=1');
    expect(text).toContain('intent-aware failed: HTTP 503');
  });
});

describe('package-level generation failures', () => {
  it('surfaces packageErrors in Markdown and text', () => {
    const base = makeReport();
    const report = makeReport({
      telemetry: {
        ...base.telemetry,
        packageErrors: [{ packageRelativeDir: 'packages/b', message: 'HTTP 400' }],
      },
    });
    expect(renderReportMarkdown(report)).toContain(
      'Candidate generation failed for package `packages/b`: HTTP 400',
    );
    expect(renderReportText(report)).toContain('package packages/b failed: HTTP 400');
  });
});
