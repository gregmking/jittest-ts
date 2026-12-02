import type { PrVerificationReport } from '@jittest-ts/core';

/** A run-level caveat shown by every renderer (text, Markdown, HTML). */
export interface ReportNotice {
  kind: 'package-error' | 'strategy-error' | 'repair-error' | 'self-judge' | 'replay';
  message: string;
}

/**
 * Single source of the run-level warnings every renderer shows, so the wording and coverage of
 * text, Markdown, and HTML output can never drift apart (D26). Messages are raw text; each
 * renderer applies its own escaping.
 */
export function collectReportNotices(report: PrVerificationReport): ReportNotice[] {
  const t = report.telemetry;
  return [
    ...(t.packageErrors ?? []).map((e): ReportNotice => ({
      kind: 'package-error',
      message: `Candidate generation failed for package "${e.packageRelativeDir || '.'}": ${e.message}`,
    })),
    ...(t.strategyErrors ?? []).map((e): ReportNotice => ({
      kind: 'strategy-error',
      message: `Generation strategy "${e.strategy}" failed: ${e.message}`,
    })),
    ...(t.repairErrors ?? []).map((e): ReportNotice => ({
      kind: 'repair-error',
      message: `Base-only repair of "${e.candidateId}" failed: ${e.message}`,
    })),
    ...(report.provenance?.llm.judgeIsGenerator
      ? [
          {
            kind: 'self-judge',
            message: 'A judge uses the same model as the generator (self-preference risk).',
          } satisfies ReportNotice,
        ]
      : []),
    ...(report.provenance?.replay
      ? [
          {
            kind: 'replay',
            message: 'LLM responses were replayed deterministically from a recording.',
          } satisfies ReportNotice,
        ]
      : []),
  ];
}
