import type {
  CandidateVerificationReceipt,
  DiffContextBundle,
  PrVerificationReport,
  RubFakeVerdict,
} from '@jittest-ts/core';

export const shortSha = (sha: string): string => sha.slice(0, 7);
export const signed = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;

function lines(...rows: (string | false | undefined)[]): string {
  return `${rows.filter((r): r is string => typeof r === 'string').join('\n')}\n`;
}

export function renderContextSummary(bundle: DiffContextBundle): string {
  const eligible = bundle.changedSymbols.filter((s) => s.eligibleForCatchingTest);
  return lines(
    `DiffContextBundle (${shortSha(bundle.baseSha)}..${shortSha(bundle.headSha)})`,
    `  Owning packages : ${bundle.owningPackages.map((p) => p.relativeRootDir || '.').join(', ') || 'none'}`,
    `  Changed files   : ${bundle.changedFiles.length} (lockfileChanged=${bundle.lockfileChanged})`,
    `  Changed symbols : ${bundle.changedSymbols.length} (${eligible.length} eligible for catching tests)`,
    `  Referenced types: ${bundle.referencedTypes.length}`,
    `  Related tests   : ${bundle.relatedTestFiles.length}`,
    ...bundle.changedSymbols.map(
      (sym) =>
        `    - [${sym.status}] ${sym.qualifiedName} (${sym.kind}, exported=${sym.exported}, sigChanged=${sym.signatureChanged}, eligible=${sym.eligibleForCatchingTest})`,
    ),
  );
}

export function renderReceiptSummary(receipt: CandidateVerificationReceipt): string {
  const runs = (rs: CandidateVerificationReceipt['baseRuns']): string =>
    rs.map((r) => `${r.outcome}(${r.durationMs}ms)`).join(', ');
  const env = receipt.environment;
  return lines(
    `CandidateVerificationReceipt [${receipt.candidateId}]`,
    `  Verdict   : ${receipt.verdict}`,
    `  Reason    : ${receipt.verdictReason}`,
    `  Revisions : ${shortSha(receipt.baseSha)} -> ${shortSha(receipt.headSha)}`,
    `  Base runs : ${runs(receipt.baseRuns)}`,
    `  Head runs : ${receipt.headRuns.length > 0 ? runs(receipt.headRuns) : 'short-circuited'}`,
    env !== undefined &&
      `  Sandbox   : install=${env.installStrategy}, network=${env.isolation.network}, fsWrite=${env.isolation.fsWrite}`,
  );
}

export function renderRubFakeSummary(verdict: RubFakeVerdict): string {
  const m = verdict.metrics;
  return lines(
    `RubFakeVerdict [${verdict.candidateId}]`,
    `  Action     : ${verdict.action} (priorScore=${verdict.priorScore.toFixed(2)}, scoreDelta=${signed(verdict.scoreDelta)})`,
    `  Summary    : ${verdict.summary}`,
    `  Metrics    : tests=${m.activeTestCount}, assertions=${m.assertionCount} (strong=${m.strongAssertionCount}, weak=${m.weakAssertionCount}), mocks=${m.mockCallCount}, escapes=${m.typeEscapeHatchCount}`,
    `  Findings   : ${verdict.findings.length}`,
    ...verdict.findings.map(
      (f) =>
        `    - [${f.severity}] ${f.ruleId}${f.line !== undefined ? ` (line ${f.line})` : ''}: ${f.message}`,
    ),
  );
}

export function renderReportText(report: PrVerificationReport): string {
  const f = report.telemetry.funnel;
  const t = report.telemetry;
  return lines(
    `PrVerificationReport (${shortSha(report.baseSha)}..${shortSha(report.headSha)})`,
    `  Funnel    : generated=${f.generated} (repaired=${f.repairedOnBase}) -> weakCatches=${f.verifiedWeakCatches} -> survivedRubFake=${f.survivedRubFake} -> assessed=${f.assessed} -> surfaced=${f.surfaced}`,
    `  Telemetry : duration=${t.totalDurationMs}ms, tokens=${t.inputTokens}in/${t.outputTokens}out`,
    (t.packageErrors?.length ?? 0) > 0 &&
      `  Warnings  : ${t.packageErrors?.map((e) => `package ${e.packageRelativeDir || '.'} failed: ${e.message}`).join('; ')}`,
    (t.strategyErrors?.length ?? 0) > 0 &&
      `  Warnings  : ${t.strategyErrors?.map((e) => `${e.strategy} failed: ${e.message}`).join('; ')}`,
    report.provenance?.llm.judgeIsGenerator === true &&
      '  Warnings  : a judge uses the same model as the generator (self-preference risk)',
    `  Surfaced  : ${report.surfacedCatches.length}`,
    ...report.surfacedCatches.map(
      (c) =>
        `    - [${c.candidateId}] score=${c.finalScore.toFixed(2)} label=${c.majorityLabel} rubfake=${c.rubFakeAction}(${c.rubFakePriorScore.toFixed(2)})`,
    ),
  );
}
