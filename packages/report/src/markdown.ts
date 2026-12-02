import type { CandidateAssessment, PrVerificationReport } from '@jittest-ts/core';
import { collectReportNotices } from './notices.js';
import { shortSha } from './text.js';

/** Hidden HTML marker embedded at the top of sticky GitHub PR comments (ADR-011). */
export const STICKY_COMMENT_MARKER = '<!-- jittest-ts:sticky-comment -->';

export interface RenderMarkdownOptions {
  /** Prepend `STICKY_COMMENT_MARKER` so CI can update the PR comment in place. */
  stickyMarker?: boolean;
}

const MD_INLINE_MAX = 600;

/**
 * Renders untrusted text (LLM titles and rationales, runtime error messages, PR-derived strings)
 * as inert inline Markdown for a comment posted under the repository's bot identity (S8):
 * Markdown/HTML punctuation is backslash-escaped (so `<img>`, links, emphasis, and tables become
 * literal text), `@mentions` and `#123` references are broken with a zero-width space so they
 * notify or cross-link nobody, the sticky marker is removed, newlines are collapsed, and the
 * length is capped.
 */
export function mdInline(text: string, maxLength = MD_INLINE_MAX): string {
  let s = text
    .replaceAll(STICKY_COMMENT_MARKER, '')
    .replace(/\s*\r?\n\s*/g, ' ')
    .trim();
  if (s.length > maxLength) s = `${s.slice(0, maxLength - 1)}…`;
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]!|~]/g, (c) => `\\${c}`)
    .replace(/@(?=[A-Za-z0-9_-])/g, '@​')
    .replace(/#(?=\d)/g, '#​');
}

/** Inline code span whose fence is longer than any backtick run inside (no breakout). */
export function mdCode(text: string): string {
  const s = text.replaceAll(STICKY_COMMENT_MARKER, '').replace(/\r?\n/g, ' ');
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${s}${pad}${ticks}`;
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
    `### ${mdInline(candidate?.title ?? assessment.candidateId, 200)}`,
    '',
    `- **Candidate:** ${mdCode(assessment.candidateId)}${candidate?.targetSymbol ? ` targeting ${mdCode(candidate.targetSymbol)}` : ''}`,
    `- **Score:** ${assessment.finalScore.toFixed(2)} (judges: ${assessment.majorityLabel}, RubFake: ${assessment.rubFakeAction} ${assessment.rubFakePriorScore.toFixed(2)})`,
    receipt
      ? `- **Receipt:** base ${mdCode(receipt.baseRuns.map((r) => r.outcome).join(', '))} → head ${mdCode(receipt.headRuns.map((r) => r.outcome).join(', '))}`
      : '',
    err ? `- **Head failure:** ${mdInline(`${err.name}: ${err.message}`)}` : '',
    rationale ? `- **Judge rationale:** ${mdInline(rationale)}` : '',
  ].filter((p) => p !== '');

  if (candidate) {
    parts.push(
      '',
      '<details><summary>Catching test</summary>',
      '',
      fence(candidate.code.replaceAll(STICKY_COMMENT_MARKER, ''), 'ts'),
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
          `- ${mdCode(a.candidateId)} score ${a.finalScore.toFixed(2)} (${a.majorityLabel}, RubFake ${a.rubFakeAction} prior ${a.rubFakePriorScore.toFixed(2)})`,
      ),
      '',
      '</details>',
    );
  }

  const notices = collectReportNotices(report);
  if (notices.length > 0) {
    sections.push('', '**Notes**', '', ...notices.map((n) => `- ${mdInline(n.message)}`));
  }

  const p = report.provenance;
  const modelRef = p ? `${p.llm.generator.provider}:${p.llm.generator.model}` : '';
  sections.push(
    '',
    `<sub>jittest-ts ${mdInline(p?.toolVersion ?? 'unknown')}${p ? ` · generator ${mdInline(modelRef)} · ${p.llm.judges.length} judge(s) · Node ${mdInline(p.nodeVersion)}` : ''} · ${report.telemetry.totalDurationMs} ms</sub>`,
  );

  return `${sections.join('\n')}\n`;
}
