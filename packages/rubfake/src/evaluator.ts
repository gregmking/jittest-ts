import {
  LIMITS,
  RUBFAKE_ACTION_THRESHOLD,
  RubFakeVerdictSchema,
  SCHEMA_VERSION,
  clamp,
  normalizeFilePath,
  round4,
  truncate,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type RubFakeAction,
  type RubFakeFinding,
  type RubFakeRuleId,
  type RubFakeRuleSeverity,
  type RubFakeVerdict,
} from '@jittest-ts/core';
import { analyzeCandidateAst } from './ast-analyzer.js';
import {
  analyzeDiffCoupling,
  framePathMatchesChangedFile,
  isLineInChangedHunkOrSymbol,
} from './coupling.js';
import {
  RUBFAKE_RULES,
  RUBFAKE_RULE_IDS,
  type RuleContext,
  type RuleDefinition,
  type RuleHit,
} from './rules.js';

/** Tunable rule weights and per-rule ablation switches (Phase 4 calibration). */
export interface RubFakeConfig {
  /** Weight overrides. DOWNRANK weights must be in [-1, 0); BOOST in (0, 1]; KILL is fixed at 0. */
  weights?: Partial<Record<RubFakeRuleId, number>>;
  /** Rules to skip entirely (e.g. for ablation studies). */
  disabledRules?: readonly RubFakeRuleId[];
}

export interface EvaluateRubFakeInput {
  candidateCode: string;
  receipt: CandidateVerificationReceipt;
  diffContext: DiffContextBundle;
  /** Optional relative path of the owning package (used for import coupling checks). */
  packageRelativeDir?: string;
  config?: RubFakeConfig;
}

const SEVERITY_ORDER: Record<RubFakeRuleSeverity, number> = {
  KILL: 0,
  DOWNRANK: 1,
  BOOST: 2,
};

function ruleWeight(
  id: RubFakeRuleId,
  def: RuleDefinition,
  config: RubFakeConfig | undefined,
): number {
  const override = config?.weights?.[id];
  if (override === undefined) return def.weight;
  const valid =
    def.severity === 'KILL'
      ? override === 0
      : def.severity === 'DOWNRANK'
        ? override < 0 && override >= -1
        : override > 0 && override <= 1;
  if (!valid) {
    throw new RangeError(
      `Invalid RubFake weight ${override} for ${def.severity} rule ${id} (KILL = 0, DOWNRANK in [-1, 0), BOOST in (0, 1]).`,
    );
  }
  return override;
}

/** Validates a RubFake config eagerly (throws RangeError on invalid weights or unknown ids). */
export function validateRubFakeConfig(config: RubFakeConfig): void {
  for (const id of [...Object.keys(config.weights ?? {}), ...(config.disabledRules ?? [])]) {
    if (!(id in RUBFAKE_RULES)) throw new RangeError(`Unknown RubFake rule id "${id}".`);
  }
  for (const id of RUBFAKE_RULE_IDS) ruleWeight(id, RUBFAKE_RULES[id], config);
}

function toFinding(
  id: RubFakeRuleId,
  def: RuleDefinition,
  weight: number,
  hit: RuleHit,
): RubFakeFinding {
  return {
    ruleId: id,
    severity: def.severity,
    weight,
    message: hit.message,
    ...(hit.line !== undefined ? { line: hit.line } : {}),
    ...(hit.evidence !== undefined
      ? { evidence: truncate(hit.evidence, LIMITS.findingEvidence) }
      : {}),
  };
}

/**
 * Pure, deterministic RubFake false-positive filter & true-positive booster (ADR-006).
 * Runs in <10ms with zero LLM calls and zero disk I/O. Rules are declared in `RUBFAKE_RULES`.
 */
export function evaluateRubFake(input: EvaluateRubFakeInput): RubFakeVerdict {
  const { candidateCode, receipt, diffContext, packageRelativeDir, config } = input;
  const ast = analyzeCandidateAst(candidateCode);
  const coupling = analyzeDiffCoupling(ast, receipt, diffContext, packageRelativeDir);

  const strongAssertionCount = ast.assertions.filter((a) => a.isStrong).length;
  const typeEscapeHatchCount = ast.typeEscapeHatches.length + ast.tsDirectiveComments.length;
  const metrics = {
    activeTestCount: ast.activeTestCount,
    skippedOrOnlyCount: ast.skippedOrOnlyCount,
    assertionCount: ast.assertions.length,
    strongAssertionCount,
    weakAssertionCount: ast.assertions.filter((a) => a.isWeak && !a.isStrong).length,
    mockCallCount: ast.mockCallCount,
    typeEscapeHatchCount,
    targetedChangedSymbols: coupling.targetedSymbols.map((s) => s.qualifiedName).sort(),
    matchedChangedFiles: coupling.matchedChangedFiles,
  };

  const headRun = receipt.headRuns[0];
  const headOutcome = headRun?.outcome;

  // Precompute whether head is a diff-grounded SUT runtime crash
  let topFrameInChangedFile = false;
  let topFrameInChangedHunk = false;
  let topFrameEvidence: string | undefined;
  if (headOutcome === 'SUT_RUNTIME_CRASH') {
    for (const err of headRun?.errors ?? []) {
      const top = err.topUserFrame;
      if (!top || top.isInsideCandidateTest || top.isNodeModules) continue;
      for (const file of coupling.changedSourceFiles) {
        if (!framePathMatchesChangedFile(top.filePath, file.path)) continue;
        topFrameInChangedFile = true;
        topFrameEvidence = `${normalizeFilePath(top.filePath)}${top.line ? `:${top.line}` : ''}`;
        if (
          top.line !== undefined &&
          isLineInChangedHunkOrSymbol(file, top.line, diffContext.changedSymbols)
        ) {
          topFrameInChangedHunk = true;
        }
      }
    }
  }

  const disabled = new Set(config?.disabledRules ?? []);
  const fired = new Set<RubFakeRuleId>();
  const ctx: RuleContext = {
    ast,
    coupling,
    receipt,
    diffContext,
    packageRelativeDir,
    headRun,
    headOutcome,
    topFrameInChangedFile,
    topFrameInChangedHunk,
    topFrameEvidence,
    typeEscapeHatchCount,
    strongAssertionCount,
    fired,
  };

  const findings: RubFakeFinding[] = [];
  const runRule = (id: RubFakeRuleId): void => {
    if (disabled.has(id)) return;
    const def: RuleDefinition = RUBFAKE_RULES[id];
    if (def.suppressedBy?.some((s) => fired.has(s))) return;
    const hit = def.evaluate(ctx);
    if (!hit) return;
    fired.add(id);
    findings.push(toFinding(id, def, ruleWeight(id, def, config), hit));
  };

  // 1. Receipt gate short-circuit: nothing else is meaningful without a verified weak catch.
  runRule('RF_KILL_NON_WEAK_CATCH');
  if (!fired.has('RF_KILL_NON_WEAK_CATCH')) {
    for (const id of RUBFAKE_RULE_IDS) {
      if (id !== 'RF_KILL_NON_WEAK_CATCH') runRule(id);
    }
  } else {
    return RubFakeVerdictSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      candidateId: receipt.candidateId,
      action: 'KILL',
      priorScore: 0,
      scoreDelta: 0,
      summary: `Killed: candidate receipt verdict is "${receipt.verdict}" (expected "VERIFIED_WEAK_CATCH").`,
      findings,
      metrics,
    });
  }

  // Deterministic ordering: KILL -> DOWNRANK -> BOOST, then ruleId
  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.ruleId.localeCompare(b.ruleId),
  );

  const scoreDelta = round4(findings.reduce((acc, f) => acc + f.weight, 0));
  const killFindings = findings.filter((f) => f.severity === 'KILL');

  let action: RubFakeAction;
  let priorScore: number;
  if (killFindings.length > 0) {
    action = 'KILL';
    priorScore = 0;
  } else {
    priorScore = clamp(round4(0.5 + scoreDelta), 0.05, 0.95);
    action =
      scoreDelta <= -RUBFAKE_ACTION_THRESHOLD
        ? 'DOWNRANK'
        : scoreDelta >= RUBFAKE_ACTION_THRESHOLD
          ? 'BOOST'
          : 'PASS';
  }

  const signed = (n: number): string => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;
  const summary =
    action === 'KILL'
      ? `KILL (prior=0): vetoed by ${killFindings.map((f) => f.ruleId).join(', ')}.`
      : findings.length > 0
        ? `${action} (prior=${priorScore.toFixed(2)}, delta=${signed(scoreDelta)}): ${findings.map((f) => f.ruleId).join(', ')}.`
        : `PASS (prior=${priorScore.toFixed(2)}, delta=0.00): no false-positive or boost rules triggered.`;

  return RubFakeVerdictSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    candidateId: receipt.candidateId,
    action,
    priorScore,
    scoreDelta,
    summary,
    findings,
    metrics,
  });
}
