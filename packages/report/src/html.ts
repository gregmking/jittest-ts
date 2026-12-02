import type {
  CandidateAssessment,
  CandidateVerificationReceipt,
  GeneratedCandidate,
  PrVerificationReport,
  RevisionExecutionReceipt,
  RubFakeVerdict,
} from '@jittest-ts/core';
import { createHash } from 'node:crypto';
import { collectReportNotices } from './notices.js';
import { shortSha } from './text.js';

/**
 * Adds a `Content-Security-Policy` meta tag allowing exactly this document's inline scripts (by
 * SHA-256 hash) and nothing else, so the standalone HTML artifact keeps the viewer's protections
 * when opened from disk (S13). Hashes keep the output deterministic, unlike nonces.
 */
export function withContentSecurityPolicy(html: string): string {
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) =>
      `'sha256-${createHash('sha256')
        .update(m[1] ?? '', 'utf8')
        .digest('base64')}'`,
  );
  const policy = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src ${hashes.length > 0 ? hashes.join(' ') : "'none'"}`,
    "img-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return html.replace(
    '<meta charset="utf-8">',
    `<meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${policy}">`,
  );
}

/** Escapes arbitrary untrusted text for safe HTML body and attribute interpolation. */
export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Serializes JSON for embedding inside `<script type="application/json">` without allowing
 * `</script>` breakouts or JS line-separator syntax issues.
 */
export function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export interface RenderHtmlOptions {
  /** Optional custom page title. */
  title?: string;
  /** Optional back-link URL (e.g. `/` when viewing a case inside a benchmark run). */
  backHref?: string;
}

export interface BenchmarkViewerCaseEntry {
  caseId: string;
  repoId: string;
  label: string;
  split: string;
  status: string;
  durationMs: number;
  surfacedCount?: number | undefined;
  error?: string | undefined;
  href: string;
}

export interface BenchmarkViewerIndex {
  manifestName: string;
  startedAt: string;
  completedAt: string;
  replayMode: boolean;
  totalSelected: number;
  succeeded: number;
  resumed: number;
  failed: number;
  entries: readonly BenchmarkViewerCaseEntry[];
}

const SHARED_CSS = `
:root {
  --bg: #ffffff; --surface: #f6f8fa; --border: #d0d7de; --text: #1f2328; --muted: #59636e;
  --accent: #0969da; --ok: #1a7f37; --ok-bg: #dafbe1; --warn: #9a6700; --warn-bg: #fff8c5;
  --err: #cf222e; --err-bg: #ffebe9; --code-bg: #f6f8fa;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117; --surface: #161b22; --border: #30363d; --text: #e6edf3; --muted: #8b949e;
    --accent: #58a6ff; --ok: #3fb950; --ok-bg: #12261e; --warn: #d29922; --warn-bg: #2b2111;
    --err: #f85149; --err-bg: #2d1417; --code-bg: #161b22;
  }
}
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; background: var(--bg); color: var(--text); }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.wrap { max-width: 1180px; margin: 0 auto; padding: 20px 24px 64px; }
header { border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; }
h1 { margin: 0 0 6px; font-size: 22px; }
h2 { margin: 24px 0 12px; font-size: 16px; }
h3 { margin: 14px 0 8px; font-size: 14px; }
.meta { display: flex; flex-wrap: wrap; gap: 8px; color: var(--muted); font-size: 12px; margin-top: 8px; }
.badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--border); background: var(--surface); color: var(--text); }
.badge.ok { background: var(--ok-bg); color: var(--ok); border-color: transparent; }
.badge.warn { background: var(--warn-bg); color: var(--warn); border-color: transparent; }
.badge.err { background: var(--err-bg); color: var(--err); border-color: transparent; }
.funnel { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; margin: 16px 0; }
.stat { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
.stat .num { font-size: 20px; font-weight: 700; }
.stat .lbl { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.filters { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0; align-items: center; }
.btn { cursor: pointer; font: inherit; font-size: 12px; padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); }
.btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
.card { border: 1px solid var(--border); border-radius: 10px; margin-bottom: 16px; overflow: hidden; background: var(--bg); }
.card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding: 12px 16px; background: var(--surface); border-bottom: 1px solid var(--border); }
.card-body { padding: 14px 16px; }
.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
pre { margin: 8px 0; padding: 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--code-bg); overflow-x: auto; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
table { width: 100%; border-collapse: collapse; font-size: 12px; margin: 8px 0; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; background: var(--surface); }
.notice { background: var(--warn-bg); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; margin: 12px 0; font-size: 13px; }
.muted { color: var(--muted); }
details { margin-top: 8px; }
summary { cursor: pointer; font-weight: 600; font-size: 12px; color: var(--accent); }
input.search { padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit; font-size: 12px; min-width: 220px; }
`;

function decisionBadgeClass(decision: CandidateAssessment['decision'] | undefined): string {
  if (decision === 'SURFACE_CATCH') return 'err';
  if (decision === 'BORDERLINE_REVIEW') return 'warn';
  return '';
}

function outcomeBadgeClass(outcome: RevisionExecutionReceipt['outcome']): string {
  if (outcome === 'PASS') return 'ok';
  if (outcome === 'ASSERTION_FAILURE' || outcome === 'SUT_RUNTIME_CRASH') return 'err';
  return 'warn';
}

function renderRunRows(runs: readonly RevisionExecutionReceipt[]): string {
  if (runs.length === 0) {
    return '<tr><td colspan="5" class="muted">Not executed (short-circuited)</td></tr>';
  }
  return runs
    .map((run) => {
      const firstErr = run.errors[0];
      const errSummary = firstErr
        ? `${escapeHtml(firstErr.name)}: ${escapeHtml(firstErr.message)}${
            firstErr.actual !== undefined || firstErr.expected !== undefined
              ? `<br><span class="muted">actual: <code>${escapeHtml(firstErr.actual ?? '')}</code> · expected: <code>${escapeHtml(firstErr.expected ?? '')}</code></span>`
              : ''
          }${
            firstErr.topUserFrame
              ? `<br><span class="muted">frame: <code>${escapeHtml(firstErr.topUserFrame.filePath)}${firstErr.topUserFrame.line ? `:${firstErr.topUserFrame.line}` : ''}</code></span>`
              : ''
          }`
        : '<span class="muted">—</span>';
      return `<tr>
        <td>#${run.runIndex}</td>
        <td><span class="badge ${outcomeBadgeClass(run.outcome)}">${escapeHtml(run.outcome)}</span></td>
        <td>${run.numPassedTests}/${run.numTotalTests}</td>
        <td>${run.durationMs} ms</td>
        <td>${errSummary}</td>
      </tr>`;
    })
    .join('\n');
}

function renderRubFakeSection(rf: RubFakeVerdict | undefined): string {
  if (!rf) return '<p class="muted">No RubFake verdict recorded.</p>';
  const cls =
    rf.action === 'KILL'
      ? 'err'
      : rf.action === 'BOOST'
        ? 'ok'
        : rf.action === 'DOWNRANK'
          ? 'warn'
          : '';
  const rows =
    rf.findings.length === 0
      ? '<tr><td colspan="4" class="muted">No rules triggered.</td></tr>'
      : rf.findings
          .map(
            (f) => `<tr>
            <td><code>${escapeHtml(f.ruleId)}</code></td>
            <td><span class="badge ${f.severity === 'KILL' ? 'err' : f.severity === 'BOOST' ? 'ok' : 'warn'}">${escapeHtml(f.severity)}</span></td>
            <td>${f.weight >= 0 ? `+${f.weight.toFixed(2)}` : f.weight.toFixed(2)}</td>
            <td>${escapeHtml(f.message)}${f.evidence ? `<br><code class="muted">${escapeHtml(f.evidence)}</code>` : ''}</td>
          </tr>`,
          )
          .join('\n');
  return `
    <p><span class="badge ${cls}">${escapeHtml(rf.action)}</span> prior <strong>${rf.priorScore.toFixed(2)}</strong> · ${escapeHtml(rf.summary)}</p>
    <table>
      <thead><tr><th>Rule</th><th>Severity</th><th>Weight</th><th>Detail</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderVotesSection(assessment: CandidateAssessment | undefined): string {
  if (!assessment) return '<p class="muted">Not assessed.</p>';
  if (assessment.votes.length === 0) {
    return `<p class="muted">Ensemble status: <code>${escapeHtml(assessment.ensembleStatus)}</code> (no judge votes).</p>`;
  }
  const rows = assessment.votes
    .map(
      (v) => `<tr>
      <td><code>${escapeHtml(v.judgeId)}</code></td>
      <td><span class="badge ${v.label === 'TRUE_REGRESSION' ? 'err' : ''}">${escapeHtml(v.label)}</span></td>
      <td>${(v.regressionProbability * 100).toFixed(0)}%</td>
      <td>${escapeHtml(v.severity)}</td>
      <td>${escapeHtml(v.rationale)}</td>
      <td>${v.latencyMs} ms</td>
    </tr>`,
    )
    .join('\n');
  return `
    <p>
      Majority: <strong>${escapeHtml(assessment.majorityLabel)}</strong> ·
      Mean prob: <strong>${assessment.meanJudgeProbability !== undefined ? `${(assessment.meanJudgeProbability * 100).toFixed(1)}%` : '—'}</strong> ·
      Spread: <strong>${assessment.voteSpread.toFixed(2)}</strong> ·
      Final score: <strong>${assessment.finalScore.toFixed(2)}</strong>
    </p>
    <table>
      <thead><tr><th>Judge</th><th>Label</th><th>Prob</th><th>Severity</th><th>Rationale</th><th>Latency</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function renderCandidateCard(
  candidate: GeneratedCandidate,
  receipt: CandidateVerificationReceipt | undefined,
  rubFake: RubFakeVerdict | undefined,
  assessment: CandidateAssessment | undefined,
): string {
  const decision = assessment?.decision ?? 'SUPPRESS';
  const strategies = (candidate.generatedByStrategies ?? [candidate.strategy]).join(', ');
  const logs = [...(receipt?.baseRuns ?? []), ...(receipt?.headRuns ?? [])]
    .filter((r) => r.stdoutExcerpt || r.stderrExcerpt)
    .map(
      (r) =>
        `[${r.revision} #${r.runIndex} ${r.outcome}]\n${[r.stdoutExcerpt, r.stderrExcerpt].filter(Boolean).join('\n')}`,
    )
    .join('\n\n');

  return `<section class="card" data-decision="${escapeHtml(decision)}">
    <div class="card-head">
      <div>
        <strong>${escapeHtml(candidate.title)}</strong>
        <span class="muted"> · <code>${escapeHtml(candidate.candidateId)}</code></span>
        ${candidate.targetSymbol ? `<span class="muted"> · symbol <code>${escapeHtml(candidate.targetSymbol)}</code></span>` : ''}
      </div>
      <div class="meta" style="margin:0">
        <span class="badge ${decisionBadgeClass(decision)}">${escapeHtml(decision)}</span>
        ${assessment ? `<span class="badge">score ${assessment.finalScore.toFixed(2)}</span>` : ''}
        ${receipt ? `<span class="badge ${receipt.verdict === 'VERIFIED_WEAK_CATCH' ? 'ok' : 'warn'}">${escapeHtml(receipt.verdict)}</span>` : ''}
        <span class="badge">${escapeHtml(strategies)}</span>
      </div>
    </div>
    <div class="card-body">
      <p class="muted" style="margin-top:0">${escapeHtml(candidate.hypothesis)}</p>
      <div style="display:flex;justify-content:space-between;align-items:center">
        <h3 style="margin:4px 0">Ephemeral Catching Test</h3>
        <button class="btn copy-btn" type="button" data-code="${escapeHtml(candidate.code)}">Copy test</button>
      </div>
      <pre><code>${escapeHtml(candidate.code)}</code></pre>

      ${
        receipt
          ? `<div class="grid2">
              <div>
                <h3>Base Runs (<code>${escapeHtml(shortSha(receipt.baseSha))}</code>)</h3>
                <table>
                  <thead><tr><th>Run</th><th>Outcome</th><th>Tests</th><th>Time</th><th>Error</th></tr></thead>
                  <tbody>${renderRunRows(receipt.baseRuns)}</tbody>
                </table>
              </div>
              <div>
                <h3>Head Runs (<code>${escapeHtml(shortSha(receipt.headSha))}</code>)</h3>
                <table>
                  <thead><tr><th>Run</th><th>Outcome</th><th>Tests</th><th>Time</th><th>Error</th></tr></thead>
                  <tbody>${renderRunRows(receipt.headRuns)}</tbody>
                </table>
              </div>
            </div>`
          : '<p class="muted">No execution receipt recorded.</p>'
      }

      <div class="grid2">
        <div>
          <h3>RubFake Deterministic Filter</h3>
          ${renderRubFakeSection(rubFake)}
        </div>
        <div>
          <h3>Judge Ensemble</h3>
          ${renderVotesSection(assessment)}
        </div>
      </div>

      ${
        logs
          ? `<details><summary>Redacted stdout / stderr excerpts</summary><pre>${escapeHtml(logs)}</pre></details>`
          : ''
      }
    </div>
  </section>`;
}

/**
 * Renders a self-contained, offline, CSP-safe HTML execution receipt report (ADR-011).
 * Contains zero external network assets and escapes all untrusted PR/LLM/test strings.
 */
export function renderReportHtml(
  report: PrVerificationReport,
  options: RenderHtmlOptions = {},
): string {
  const f = report.telemetry.funnel;
  const p = report.provenance;
  const firstEnv = report.receipts.find((r) => r.environment !== undefined)?.environment;
  const backend = report.receipts[0]?.backend ?? 'unknown';
  const pageTitle =
    options.title ??
    `jittest-ts receipt · ${shortSha(report.baseSha)}..${shortSha(report.headSha)}`;

  const receiptById = new Map(report.receipts.map((r) => [r.candidateId, r]));
  const rfById = new Map(report.rubFakeVerdicts.map((v) => [v.candidateId, v]));
  const assessmentById = new Map(report.assessments.map((a) => [a.candidateId, a]));

  // Sort candidates: surfaced first, then finalScore desc, then candidateId asc
  const orderedCandidates = [...report.candidates].sort((a, b) => {
    const aa = assessmentById.get(a.candidateId);
    const ab = assessmentById.get(b.candidateId);
    return (
      (ab?.finalScore ?? -1) - (aa?.finalScore ?? -1) || a.candidateId.localeCompare(b.candidateId)
    );
  });

  const warnings = collectReportNotices(report).map((n) => n.message);

  const surfacedCount = report.surfacedCatches.length;
  const borderlineCount = report.assessments.filter(
    (a) => a.decision === 'BORDERLINE_REVIEW',
  ).length;
  const suppressedCount = Math.max(0, orderedCandidates.length - surfacedCount - borderlineCount);

  return withContentSecurityPolicy(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(pageTitle)}</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <div class="wrap">
    <header>
      ${options.backHref ? `<p style="margin:0 0 8px"><a href="${escapeHtml(options.backHref)}">← Back to benchmark index</a></p>` : ''}
      <h1>${
        surfacedCount > 0
          ? `jittest-ts: ${surfacedCount} likely regression${surfacedCount === 1 ? '' : 's'} caught`
          : 'jittest-ts: no regressions caught'
      }</h1>
      <div class="meta">
        <span class="badge">base ${escapeHtml(shortSha(report.baseSha))} → head ${escapeHtml(shortSha(report.headSha))}</span>
        <span class="badge">sandbox: ${escapeHtml(backend)}</span>
        ${
          firstEnv
            ? `<span class="badge">net: ${escapeHtml(firstEnv.isolation.network)}</span>
               <span class="badge">fs: ${escapeHtml(firstEnv.isolation.fsWrite)}</span>
               <span class="badge">install: ${escapeHtml(firstEnv.installStrategy)}</span>`
            : ''
        }
        ${p ? `<span class="badge">gen: ${escapeHtml(`${p.llm.generator.provider}:${p.llm.generator.model}`)}</span>` : ''}
        ${p ? `<span class="badge">${p.llm.judges.length} judge(s)</span>` : ''}
        ${p?.replay ? '<span class="badge warn">REPLAY</span>' : ''}
        <span class="badge">${report.telemetry.totalDurationMs} ms</span>
        <span class="badge">${report.telemetry.inputTokens} in / ${report.telemetry.outputTokens} out tok</span>
      </div>
    </header>

    <div class="funnel">
      <div class="stat"><div class="num">${f.generated}</div><div class="lbl">Generated</div></div>
      <div class="stat"><div class="num">${f.repairedOnBase}</div><div class="lbl">Repaired</div></div>
      <div class="stat"><div class="num">${f.verifiedWeakCatches}</div><div class="lbl">Weak Catches</div></div>
      <div class="stat"><div class="num">${f.survivedRubFake}</div><div class="lbl">Survived RubFake</div></div>
      <div class="stat"><div class="num">${f.assessed}</div><div class="lbl">Assessed</div></div>
      <div class="stat"><div class="num">${f.surfaced}</div><div class="lbl">Surfaced</div></div>
    </div>

    ${
      warnings.length > 0
        ? `<div class="notice"><strong>Notes:</strong><ul style="margin:6px 0 0;padding-left:18px">${warnings
            .map((w) => `<li>${escapeHtml(w)}</li>`)
            .join('')}</ul></div>`
        : ''
    }

    <div class="filters" role="group" aria-label="Filter candidates by decision">
      <button class="btn active" type="button" data-filter="ALL">All (${orderedCandidates.length})</button>
      <button class="btn" type="button" data-filter="SURFACE_CATCH">Surfaced (${surfacedCount})</button>
      <button class="btn" type="button" data-filter="BORDERLINE_REVIEW">Borderline (${borderlineCount})</button>
      <button class="btn" type="button" data-filter="SUPPRESS">Suppressed (${suppressedCount})</button>
    </div>

    <main id="candidates">
      ${
        orderedCandidates.length === 0
          ? '<p class="muted">No test candidates were generated for this pull request.</p>'
          : orderedCandidates
              .map((c) =>
                renderCandidateCard(
                  c,
                  receiptById.get(c.candidateId),
                  rfById.get(c.candidateId),
                  assessmentById.get(c.candidateId),
                ),
              )
              .join('\n')
      }
    </main>

    <script id="jittest-report-data" type="application/json">${escapeJsonForScript({
      schemaVersion: report.schemaVersion,
      baseSha: report.baseSha,
      headSha: report.headSha,
      surfacedCount,
    })}</script>
    <script>
      document.querySelectorAll('[data-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-filter');
          document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b === btn));
          document.querySelectorAll('section.card[data-decision]').forEach((card) => {
            const dec = card.getAttribute('data-decision');
            card.style.display = target === 'ALL' || dec === target ? '' : 'none';
          });
        });
      });
      document.querySelectorAll('.copy-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const code = btn.getAttribute('data-code') || '';
          try {
            await navigator.clipboard.writeText(code);
            const prev = btn.textContent;
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = prev; }, 1200);
          } catch {}
        });
      });
    </script>
  </div>
</body>
</html>
`);
}

/**
 * Renders a self-contained HTML index page for browsing a benchmark run directory (`jittest-ts view <dir>`).
 */
export function renderBenchmarkViewerHtml(index: BenchmarkViewerIndex): string {
  const rows = index.entries
    .map((e) => {
      const statusCls =
        e.status === 'error' ? 'err' : e.status === 'ok' || e.status === 'resumed' ? 'ok' : '';
      const surfText = e.surfacedCount !== undefined ? String(e.surfacedCount) : '—';
      const searchText = `${e.caseId} ${e.repoId} ${e.label} ${e.split} ${e.status}`.toLowerCase();
      return `<tr data-search="${escapeHtml(searchText)}" data-label="${escapeHtml(e.label)}">
        <td>${e.status === 'error' ? escapeHtml(e.caseId) : `<a href="${escapeHtml(e.href)}">${escapeHtml(e.caseId)}</a>`}</td>
        <td><code>${escapeHtml(e.repoId)}</code></td>
        <td><span class="badge ${e.label === 'bug_introducing' ? 'err' : 'ok'}">${escapeHtml(e.label)}</span></td>
        <td>${escapeHtml(e.split)}</td>
        <td><span class="badge ${statusCls}">${escapeHtml(e.status)}</span></td>
        <td>${surfText}</td>
        <td>${e.durationMs} ms</td>
        <td class="muted">${e.error ? escapeHtml(e.error) : ''}</td>
      </tr>`;
    })
    .join('\n');

  return withContentSecurityPolicy(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>jittest-ts benchmark · ${escapeHtml(index.manifestName)}</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>Benchmark Run: ${escapeHtml(index.manifestName)}</h1>
      <div class="meta">
        <span class="badge">selected: ${index.totalSelected}</span>
        <span class="badge ok">ok: ${index.succeeded}</span>
        <span class="badge">resumed: ${index.resumed}</span>
        <span class="badge ${index.failed > 0 ? 'err' : ''}">failed: ${index.failed}</span>
        ${index.replayMode ? '<span class="badge warn">REPLAY</span>' : ''}
      </div>
    </header>

    <div class="filters">
      <input class="search" id="search" type="search" placeholder="Filter by case, repo, split, status...">
      <button class="btn active" type="button" data-label-filter="ALL">All</button>
      <button class="btn" type="button" data-label-filter="bug_introducing">bug_introducing</button>
      <button class="btn" type="button" data-label-filter="clean_change">clean_change</button>
    </div>

    <table>
      <thead><tr><th>Case ID</th><th>Repo</th><th>Label</th><th>Split</th><th>Status</th><th>Surfaced</th><th>Duration</th><th>Error</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>

    <script>
      let activeLabel = 'ALL';
      const searchEl = document.getElementById('search');
      function applyFilters() {
        const q = (searchEl && searchEl.value || '').trim().toLowerCase();
        document.querySelectorAll('tbody tr').forEach((tr) => {
          const okLabel = activeLabel === 'ALL' || tr.getAttribute('data-label') === activeLabel;
          const okQuery = !q || (tr.getAttribute('data-search') || '').includes(q);
          tr.style.display = okLabel && okQuery ? '' : 'none';
        });
      }
      if (searchEl) searchEl.addEventListener('input', applyFilters);
      document.querySelectorAll('[data-label-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeLabel = btn.getAttribute('data-label-filter') || 'ALL';
          document.querySelectorAll('[data-label-filter]').forEach((b) => b.classList.toggle('active', b === btn));
          applyFilters();
        });
      });
    </script>
  </div>
</body>
</html>
`);
}
