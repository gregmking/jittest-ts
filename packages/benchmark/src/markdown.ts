import type { AblationSuiteResult, CalibrationResult } from './ablation.js';
import type { WilsonInterval } from './metrics.js';

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function fmtCi(ci: WilsonInterval): string {
  if (ci.total === 0) return 'n/a';
  return `${pct(ci.estimate)} [${pct(ci.lower)}, ${pct(ci.upper)}]`;
}

function fmtSignedPct(delta: number): string {
  const sign = delta > 0 ? '+' : '';
  return `${sign}${(delta * 100).toFixed(1)}pp`;
}

/**
 * Renders an `AblationSuiteResult` as a publication-ready Markdown report (ADR-010).
 */
export function renderAblationMarkdown(suite: AblationSuiteResult): string {
  const lines: string[] = [
    `# jittest-ts Benchmark & Ablation Report — ${suite.manifestName}`,
    '',
    `- **Split:** \`${suite.split}\``,
    `- **Evaluated cases:** ${suite.evaluatedCases}${suite.missingCaseIds.length > 0 ? ` (${suite.missingCaseIds.length} missing)` : ''}`,
    `- **Baseline arm:** \`${suite.baselineArmId}\``,
    '',
    '## Ablation Matrix (PR-Level Metrics with Wilson 95% CIs)',
    '',
    'Brier and ECE are computed on the top fused score per PR, a ranking score rather than a calibrated probability. Single-strategy arms reuse candidates generated under the shared budget, so they are a lower bound for a dedicated single-strategy run. p-values are exact McNemar; "Holm" adjusts across every arm in this table. Tokens per arm are attributed by role when reports carry `usageByRole` (schema 1.2); latency is always the full captured run.',
    '',
    '| Arm | Precision (95% CI) | Recall (95% CI) | F1 | FPR (95% CI) | PR-AUC | Brier | ECE | Tokens in/out | McNemar p (Holm) vs full |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const arm of suite.arms) {
    const m = arm.metrics;
    const tag = arm.judgeIsGenerator ? ' _(self-judge)_' : '';
    const pStr =
      arm.vsBaselineMcNemar !== undefined
        ? `${arm.vsBaselineMcNemar.pValue.toFixed(4)} (${arm.vsBaselineMcNemar.pValueHolm?.toFixed(4) ?? '—'}) [${arm.vsBaselineMcNemar.bBaselineOnlyCorrect}/${arm.vsBaselineMcNemar.cArmOnlyCorrect}]`
        : '—';
    const tok = `${m.tokens.totalInput}/${m.tokens.totalOutput}${m.tokens.attributedCases < m.totalCases ? '*' : ''}`;
    lines.push(
      `| \`${arm.armId}\`${tag} | ${fmtCi(m.precision)} | ${fmtCi(m.recall)} | ${m.f1.toFixed(3)} | ${fmtCi(m.falsePositiveRate)} | ${m.prAuc.toFixed(3)} | ${m.brierScore.toFixed(3)} | ${m.ece.toFixed(3)} | ${tok} | ${pStr} |`,
    );
  }

  if (suite.arms.some((a) => a.metrics.tokens.attributedCases < a.metrics.totalCases)) {
    lines.push(
      '',
      String.raw`\* Some reports predate schema 1.2, so their tokens are full-run totals.`,
    );
  }

  const baseline = suite.arms.find((a) => a.armId === suite.baselineArmId);
  if (baseline) {
    const bm = baseline.metrics;
    lines.push(
      '',
      '## Baseline Stratified Breakdown (`full`)',
      '',
      '### By Construction Method',
      '',
      '| Construction Method | N | TP | FP | TN | FN | Recall | FPR |',
      '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    );
    for (const [method, cm] of Object.entries(bm.byMethod)) {
      lines.push(
        `| \`${method}\` | ${cm.totalCases} | ${cm.confusion.tp} | ${cm.confusion.fp} | ${cm.confusion.tn} | ${cm.confusion.fn} | ${cm.positives > 0 ? pct(cm.recall.estimate) : '—'} | ${cm.negatives > 0 ? pct(cm.falsePositiveRate.estimate) : '—'} |`,
      );
    }

    lines.push(
      '',
      '### By Repository',
      '',
      '| Repository | N | Precision | Recall | F1 | FPR |',
      '| :--- | :---: | :---: | :---: | :---: | :---: |',
    );
    for (const [repo, cm] of Object.entries(bm.byRepo)) {
      lines.push(
        `| \`${repo}\` | ${cm.totalCases} | ${pct(cm.precision.estimate)} | ${pct(cm.recall.estimate)} | ${cm.f1.toFixed(3)} | ${pct(cm.falsePositiveRate.estimate)} |`,
      );
    }

    const f = bm.funnel;
    const costStr =
      bm.tokens.estimatedCostUsd !== undefined
        ? `, est. cost=$${bm.tokens.estimatedCostUsd.toFixed(4)}`
        : '';
    lines.push(
      '',
      '### Funnel & Efficiency (`full`)',
      '',
      `- **Funnel:** generated=${f.generated} (repaired=${f.repairedOnBase}) → weakCatches=${f.verifiedWeakCatches} → survivedRubFake=${f.survivedRubFake} → assessed=${f.assessed} → surfaced=${f.surfaced}`,
      `- **Latency:** median=${bm.latency.medianMs}ms, p95=${bm.latency.p95Ms}ms`,
      `- **Tokens:** ${bm.tokens.totalInput}in / ${bm.tokens.totalOutput}out (mean ${bm.tokens.meanInputPerCase}in / ${bm.tokens.meanOutputPerCase}out per PR${costStr})`,
    );
  }

  if (suite.loroRubFakeRules.length > 0) {
    lines.push(
      '',
      '## RubFake Leave-One-Rule-Out (LORO) Impact',
      '',
      '| Rule ID | Hits (Pos) | Hits (Neg) | Δ Precision (if disabled) | Δ Recall (if disabled) | Δ FPR (if disabled) |',
      '| :--- | :---: | :---: | :---: | :---: | :---: |',
    );
    for (const r of suite.loroRubFakeRules) {
      lines.push(
        `| \`${r.ruleId}\` | ${r.triggeredOnPositives} | ${r.triggeredOnNegatives} | ${fmtSignedPct(r.precisionDeltaWhenDisabled)} | ${fmtSignedPct(r.recallDeltaWhenDisabled)} | ${fmtSignedPct(r.fprDeltaWhenDisabled)} |`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function renderAblationText(suite: AblationSuiteResult): string {
  const lines: string[] = [
    `Benchmark Ablation Suite [${suite.manifestName}] (split=${suite.split}, cases=${suite.evaluatedCases})`,
  ];
  for (const arm of suite.arms) {
    const m = arm.metrics;
    const mc =
      arm.vsBaselineMcNemar !== undefined ? ` p=${arm.vsBaselineMcNemar.pValue.toFixed(4)}` : '';
    lines.push(
      `  - ${arm.armId.padEnd(26)} P=${pct(m.precision.estimate)} R=${pct(m.recall.estimate)} F1=${m.f1.toFixed(3)} FPR=${pct(m.falsePositiveRate.estimate)} PR-AUC=${m.prAuc.toFixed(3)} ECE=${m.ece.toFixed(3)}${mc}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function renderCalibrationMarkdown(cal: CalibrationResult): string {
  const lines: string[] = [
    `# jittest-ts Fusion Calibration Report — ${cal.manifestName}`,
    '',
    `- **Grid points evaluated on \`dev\`:** ${cal.gridEvaluated}`,
    `- **FPR constraint on \`dev\`:** <= ${pct(cal.maxFprConstraint)} (satisfied=${cal.constraintSatisfied})`,
    `- **Default params:** \`rubFakeWeight=${cal.defaultParams.rubFakeWeight}\`, \`surfaceThreshold=${cal.defaultParams.surfaceThreshold}\`, \`disagreementPenalty=${cal.defaultParams.disagreementPenalty}\``,
    `- **Calibrated params:** \`rubFakeWeight=${cal.calibratedParams.rubFakeWeight}\`, \`surfaceThreshold=${cal.calibratedParams.surfaceThreshold}\`, \`disagreementPenalty=${cal.calibratedParams.disagreementPenalty}\``,
    `- **Held-out \`eval\` McNemar p-value (default vs calibrated):** ${cal.evalMcNemar.pValue.toFixed(4)} (discordant ${cal.evalMcNemar.bBaselineOnlyCorrect}/${cal.evalMcNemar.cArmOnlyCorrect})`,
    '',
    '| Split / Config | Precision (95% CI) | Recall (95% CI) | F1 | FPR (95% CI) | Brier | ECE |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
    `| \`dev\` (default) | ${fmtCi(cal.devDefault.precision)} | ${fmtCi(cal.devDefault.recall)} | ${cal.devDefault.f1.toFixed(3)} | ${fmtCi(cal.devDefault.falsePositiveRate)} | ${cal.devDefault.brierScore.toFixed(3)} | ${cal.devDefault.ece.toFixed(3)} |`,
    `| \`dev\` (calibrated) | ${fmtCi(cal.devCalibrated.precision)} | ${fmtCi(cal.devCalibrated.recall)} | ${cal.devCalibrated.f1.toFixed(3)} | ${fmtCi(cal.devCalibrated.falsePositiveRate)} | ${cal.devCalibrated.brierScore.toFixed(3)} | ${cal.devCalibrated.ece.toFixed(3)} |`,
    `| \`eval\` (default) | ${fmtCi(cal.evalDefault.precision)} | ${fmtCi(cal.evalDefault.recall)} | ${cal.evalDefault.f1.toFixed(3)} | ${fmtCi(cal.evalDefault.falsePositiveRate)} | ${cal.evalDefault.brierScore.toFixed(3)} | ${cal.evalDefault.ece.toFixed(3)} |`,
    `| \`eval\` (calibrated) | ${fmtCi(cal.evalCalibrated.precision)} | ${fmtCi(cal.evalCalibrated.recall)} | ${cal.evalCalibrated.f1.toFixed(3)} | ${fmtCi(cal.evalCalibrated.falsePositiveRate)} | ${cal.evalCalibrated.brierScore.toFixed(3)} | ${cal.evalCalibrated.ece.toFixed(3)} |`,
    '',
    '## Recommended `jittest.config.json` Snippet',
    '',
    '```json',
    JSON.stringify(cal.jittestConfigSnippet, null, 2),
    '```',
  ];
  return `${lines.join('\n')}\n`;
}

export function renderCalibrationText(cal: CalibrationResult): string {
  return [
    `Fusion Calibration [${cal.manifestName}] (grid=${cal.gridEvaluated}, maxFpr=${pct(cal.maxFprConstraint)}, satisfied=${cal.constraintSatisfied})`,
    `  Default    : alpha=${cal.defaultParams.rubFakeWeight}, tau=${cal.defaultParams.surfaceThreshold}, beta=${cal.defaultParams.disagreementPenalty}`,
    `  Calibrated : alpha=${cal.calibratedParams.rubFakeWeight}, tau=${cal.calibratedParams.surfaceThreshold}, beta=${cal.calibratedParams.disagreementPenalty}`,
    `  Dev  F1    : ${cal.devDefault.f1.toFixed(3)} -> ${cal.devCalibrated.f1.toFixed(3)} (FPR ${pct(cal.devDefault.falsePositiveRate.estimate)} -> ${pct(cal.devCalibrated.falsePositiveRate.estimate)}, ECE ${cal.devDefault.ece.toFixed(3)} -> ${cal.devCalibrated.ece.toFixed(3)})`,
    `  Eval F1    : ${cal.evalDefault.f1.toFixed(3)} -> ${cal.evalCalibrated.f1.toFixed(3)} (FPR ${pct(cal.evalDefault.falsePositiveRate.estimate)} -> ${pct(cal.evalCalibrated.falsePositiveRate.estimate)}, p=${cal.evalMcNemar.pValue.toFixed(4)})`,
    '',
  ].join('\n');
}
