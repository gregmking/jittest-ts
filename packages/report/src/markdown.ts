import type { CandidateAssessment, PrVerificationReport } from '@jittest-ts/core';
import { shortSha } from './text.js';

/** Hidden HTML marker embedded at the top of sticky GitHub PR comments (ADR-011). */
export const STICKY_COMMENT_MARKER = '<!-- jittest-ts:sticky-comment -->';

export interface RenderMarkdownOptions {
  /** Prepend `STICKY_COMMENT_MARKER` so CI can update the PR comment in place. */
  stickyMarker?: boolean;
}

/** Escapes characters that would break a Markdown table cell. */
function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Picks a fence longer than any backtick run inside `code` so content cannot close it. */
function fence(code: string, lang: string): string {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${lang}\n${code}\n${ticks}`;
}

function renderCatch(report: PrVerificationReport, assessment: CandidateAssessment): string {
  const candidate = report.candidates.find((c) => c.candidateId === assessment.candidateId);
  const receipt = report.receipts.find((r) => r.candidateId === assessment.candidateId);
  const head = receipt?.headRuns[0];
  const err = head?.errors[0];
  const rationale = assessment.votes.find((v) => v.parseStatus === 'OK')?.rationale;

  const parts = [
    `### ${cell(candidate?.title ?? assessment.candidateId)}`,
    '',
    `- **Candidate:** \`${assessment.candidateId}\`${candidate?.targetSymbol ? ` targeting \`${candidate.targetSymbol}\`` : ''}`,
    `- **Score:** ${assessment.finalScore.toFixed(2)} (judges: ${assessment.majorityLabel}, RubFake: ${assessment.rubFakeAction} ${assessment.rubFakePriorScore.toFixed(2)})`,
    receipt
      ? `- **Receipt:** base \`${receipt.baseRuns.map((r) => r.outcome).join(', ')}\` → head \`${receipt.headRuns.map((r) => r.outcome).join(', ')}\``
      : '',
    err ? `- **Head failure:** ${cell(`${err.name}: ${err.message}`)}` : '',
    rationale ? `- **Judge rationale:** ${cell(rationale)}` : '',
  ].filter((p) => p !== '');

  if (candidate) {
    parts.push(
      '',
      '<details><summary>Catching test</summary>',
      '',
      fence(candidate.code, 'ts'),
      '',
      '</details>',
    );
  }
  return parts.join('\n');
}

/**
 * Renders a PR-comment-ready Markdown summary of a verification report: surfaced catches with
 * their reproducible receipts and the funnel/provenance needed to trust them.
 */
export function renderReportMarkdown(
  report: PrVerificationReport,
  options: RenderMarkdownOptions = {},
): string {
  const f = report.telemetry.funnel;
  const header =
    report.surfacedCatches.length > 0
      ? `## jittest-ts: ${report.surfacedCatches.length} likely regression${report.surfacedCatches.length === 1 ? '' : 's'} caught`
      : '## jittest-ts: no regressions caught';

  const sections = [
    ...(options.stickyMarker ? [STICKY_COMMENT_MARKER, ''] : []),
    header,
    '',
    `Compared \`${shortSha(report.baseSha)}\` (base) with \`${shortSha(report.headSha)}\` (head). Every catch below passed on base and failed on head in repeated runs.`,
    '',
    '| Generated | Repaired | Weak catches | Survived RubFake | Assessed | Surfaced |',
    '| ---: | ---: | ---: | ---: | ---: | ---: |',
    `| ${f.generated} | ${f.repairedOnBase} | ${f.verifiedWeakCatches} | ${f.survivedRubFake} | ${f.assessed} | ${f.surfaced} |`,
  ];

  for (const assessment of report.surfacedCatches) {
    sections.push('', renderCatch(report, assessment));
  }

  const borderline = report.assessments.filter((a) => a.decision === 'BORDERLINE_REVIEW');
  if (borderline.length > 0) {
    sections.push(
      '',
      `<details><summary>${borderline.length} borderline candidate(s) for manual review</summary>`,
      '',
      ...borderline.map(
        (a) =>
          `- \`${a.candidateId}\` score ${a.finalScore.toFixed(2)} (${a.majorityLabel}, RubFake ${a.rubFakeAction} prior ${a.rubFakePriorScore.toFixed(2)})`,
      ),
      '',
      '</details>',
    );
  }

  const warnings = [
    ...(report.telemetry.packageErrors ?? []).map(
      (e) =>
        `Candidate generation failed for package \`${e.packageRelativeDir || '.'}\`: ${cell(e.message)}`,
    ),
    ...(report.telemetry.strategyErrors ?? []).map(
      (e) => `Generation strategy \`${e.strategy}\` failed: ${cell(e.message)}`,
    ),
    ...(report.provenance?.llm.judgeIsGenerator
      ? ['A judge uses the same model as the generator (self-preference risk).']
      : []),
    ...(report.provenance?.replay ? ['LLM responses were replayed from a recording.'] : []),
  ];
  if (warnings.length > 0) {
    sections.push('', '**Notes**', '', ...warnings.map((w) => `- ${w}`));
  }

  const p = report.provenance;
  sections.push(
    '',
    `<sub>jittest-ts ${p?.toolVersion ?? 'unknown'}${p ? ` · generator ${p.llm.generator.provider}:${p.llm.generator.model} · ${p.llm.judges.length} judge(s) · Node ${p.nodeVersion}` : ''} · ${report.telemetry.totalDurationMs} ms</sub>`,
  );

  return `${sections.join('\n')}\n`;
}
