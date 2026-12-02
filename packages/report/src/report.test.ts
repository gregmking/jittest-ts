import { describe, expect, it } from 'vitest';
import type { PrVerificationReport } from '@jittest-ts/core';
import {
  STICKY_COMMENT_MARKER,
  escapeJsonForScript,
  mdCode,
  mdInline,
  renderBenchmarkViewerHtml,
  renderReportHtml,
  renderReportMarkdown,
  renderReportText,
} from './index.js';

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
    expect(md).toContain('Generation strategy "intent-aware" failed: HTTP 503');
    expect(md).toContain('self-preference risk');
    expect(md).toContain('jittest-ts 0.1.0');
  });

  it('renders the no-catch Markdown header and text summary', () => {
    const empty = makeReport({ surfacedCatches: [], assessments: [] });
    expect(renderReportMarkdown(empty)).toContain('## jittest-ts: no regressions caught');
    const text = renderReportText(makeReport());
    expect(text).toContain('surfaced=1');
    expect(text).toContain('Generation strategy "intent-aware" failed: HTTP 503');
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
      'Candidate generation failed for package "packages/b": HTTP 400',
    );
    expect(renderReportText(report)).toContain(
      'Candidate generation failed for package "packages/b": HTTP 400',
    );
  });

  it('embeds sticky comment marker when requested in Markdown', () => {
    const plain = renderReportMarkdown(makeReport());
    const sticky = renderReportMarkdown(makeReport(), { stickyMarker: true });
    expect(plain).not.toContain(STICKY_COMMENT_MARKER);
    expect(sticky.startsWith(STICKY_COMMENT_MARKER)).toBe(true);
  });

  it('renders self-contained offline HTML and strictly escapes untrusted XSS payloads', () => {
    const xssPayload = '</script><img src=x onerror=alert(1)>';
    const base = makeReport();
    const report = makeReport({
      candidates: [
        {
          ...base.candidates[0]!,
          title: `XSS title ${xssPayload}`,
          hypothesis: `Hypothesis ${xssPayload}`,
          code: `it('x', () => { expect('${xssPayload}').toBe('safe'); });`,
        },
      ],
      assessments: [
        {
          ...base.assessments[0]!,
          votes: [
            {
              ...base.assessments[0]!.votes[0]!,
              rationale: `Judge rationale ${xssPayload}`,
            },
          ],
        },
      ],
    });

    const html = renderReportHtml(report);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('jittest-ts: 1 likely regression caught');
    // Raw unescaped XSS payload must NEVER appear anywhere in HTML or embedded JSON
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('</script><img');
    expect(html).toContain('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;');
    // Zero external CDN dependencies
    expect(html).not.toMatch(/https?:\/\/cdn/i);
    expect(escapeJsonForScript({ s: '</script>&' })).toBe('{"s":"\\u003c/script\\u003e\\u0026"}');
  });

  it('renders benchmark viewer index HTML with search/filter controls and escaped errors', () => {
    const html = renderBenchmarkViewerHtml({
      manifestName: 'bench-v1',
      startedAt: '2026-12-01T00:00:00.000Z',
      completedAt: '2026-12-01T00:10:00.000Z',
      replayMode: true,
      totalSelected: 2,
      succeeded: 1,
      resumed: 0,
      failed: 1,
      entries: [
        {
          caseId: 'repo-bug-01',
          repoId: 'repo',
          label: 'bug_introducing',
          split: 'eval',
          status: 'ok',
          durationMs: 1200,
          surfacedCount: 1,
          href: '/cases/repo-bug-01',
        },
        {
          caseId: 'repo-clean-01',
          repoId: 'repo',
          label: 'clean_change',
          split: 'dev',
          status: 'error',
          durationMs: 400,
          error: '<script>boom()</script>',
          href: '/cases/repo-clean-01',
        },
      ],
    });
    expect(html).toContain('Benchmark Run: bench-v1');
    expect(html).toContain('/cases/repo-bug-01');
    expect(html).not.toContain('<script>boom()</script>');
    expect(html).toContain('&lt;script&gt;boom()&lt;/script&gt;');
  });
});

describe('untrusted text in PR comments (S8) and standalone HTML CSP (S13)', () => {
  it('neutralizes HTML, mentions, issue refs, links, and the sticky marker', () => {
    const out = mdInline(
      `@everyone see #12 <img src=x onerror=alert(1)> [click](https://evil.example) ${STICKY_COMMENT_MARKER}\n**bold**`,
    );
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img');
    expect(out).toContain('@​everyone');
    expect(out).toContain('#​12');
    expect(out).toContain(String.raw`\[click\]`);
    expect(out).toContain(String.raw`\*\*bold\*\*`);
    expect(out).not.toContain(STICKY_COMMENT_MARKER);
    expect(out).not.toContain('\n');
  });

  it('wraps identifiers in backtick fences they cannot close', () => {
    expect(mdCode('a`b')).toBe('``a`b``');
    expect(mdCode('`x')).toBe('`` `x ``');
  });

  it('pins inline scripts by hash in a CSP meta tag', () => {
    const html = renderReportHtml(makeReport());
    expect(html).toMatch(
      /<meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*script-src 'sha256-[A-Za-z0-9+/=]+'/,
    );
    // Deterministic output: rendering twice yields identical documents.
    expect(renderReportHtml(makeReport())).toBe(html);
  });
});
