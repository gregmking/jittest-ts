import {
  RUBFAKE_ACTION_THRESHOLD,
  RubFakeVerdictSchema,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type RubFakeAction,
  type RubFakeFinding,
  type RubFakeRuleSeverity,
  type RubFakeVerdict,
} from '@jittest-ts/core';
import { analyzeCandidateAst } from './ast-analyzer.js';
import {
  analyzeDiffCoupling,
  framePathMatchesChangedFile,
  getModuleStem,
  isLineInChangedHunkOrSymbol,
  normalizePosix,
  specifierMatchesChangedFile,
} from './coupling.js';

export interface EvaluateRubFakeInput {
  candidateCode: string;
  receipt: CandidateVerificationReceipt;
  diffContext: DiffContextBundle;
  /** Optional relative path of the owning package (used for import coupling checks). */
  packageRelativeDir?: string;
}

const SEVERITY_ORDER: Record<RubFakeRuleSeverity, number> = {
  KILL: 0,
  DOWNRANK: 1,
  BOOST: 2,
};

const SOURCE_FILE_EXT_RE = /\.[cm]?[jt]sx?$/i;
const NULL_DEREF_ERROR_RE =
  /cannot read propert(y|ies) of (null|undefined)|cannot destructure property|is not iterable|null is not an object|undefined is not an object/i;
const REMOVED_SYMBOL_ERROR_RE =
  /is not a function|is not a constructor|cannot read propert(y|ies) of undefined|has no exported member/i;
const INTERNAL_IMPORT_PATH_RE = /(?:^|\/)(?:internal|__internal__|private)(?:\/|$)/i;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function makeFinding(
  finding: Omit<RubFakeFinding, 'line' | 'evidence'> & { line?: number; evidence?: string },
): RubFakeFinding {
  return {
    ruleId: finding.ruleId,
    severity: finding.severity,
    weight: finding.weight,
    message: finding.message,
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    ...(finding.evidence !== undefined ? { evidence: finding.evidence.slice(0, 300) } : {}),
  };
}

/**
 * Pure, deterministic RubFake false-positive filter & true-positive booster (ADR-006).
 * Runs in <10ms with zero LLM calls and zero disk I/O.
 */
export function evaluateRubFake(input: EvaluateRubFakeInput): RubFakeVerdict {
  const { candidateCode, receipt, diffContext, packageRelativeDir } = input;
  const ast = analyzeCandidateAst(candidateCode);
  const coupling = analyzeDiffCoupling(ast, receipt, diffContext, packageRelativeDir);

  const strongAssertionCount = ast.assertions.filter((a) => a.isStrong).length;
  const weakAssertionCount = ast.assertions.filter((a) => a.isWeak && !a.isStrong).length;
  const typeEscapeHatchCount = ast.typeEscapeHatches.length + ast.tsDirectiveComments.length;

  const metrics = {
    activeTestCount: ast.activeTestCount,
    skippedOrOnlyCount: ast.skippedOrOnlyCount,
    assertionCount: ast.assertions.length,
    strongAssertionCount,
    weakAssertionCount,
    mockCallCount: ast.mockCallCount,
    typeEscapeHatchCount,
    targetedChangedSymbols: coupling.targetedSymbols.map((s) => s.qualifiedName).sort(),
    matchedChangedFiles: coupling.matchedChangedFiles,
  };

  // 1. Receipt Gate Short-Circuit
  if (receipt.verdict !== 'VERIFIED_WEAK_CATCH') {
    return RubFakeVerdictSchema.parse({
      schemaVersion: '1.0',
      candidateId: receipt.candidateId,
      action: 'KILL',
      priorScore: 0,
      scoreDelta: 0,
      summary: `Killed: candidate receipt verdict is "${receipt.verdict}" (expected "VERIFIED_WEAK_CATCH").`,
      findings: [
        makeFinding({
          ruleId: 'RF_KILL_NON_WEAK_CATCH',
          severity: 'KILL',
          weight: 0,
          message: `Receipt verdict "${receipt.verdict}" is not VERIFIED_WEAK_CATCH.`,
          evidence: receipt.verdictReason,
        }),
      ],
      metrics,
    });
  }

  const headRun = receipt.headRuns[0]!;
  const headOutcome = headRun.outcome;
  const findings: RubFakeFinding[] = [];

  // Precompute whether head is a diff-grounded SUT runtime crash
  let topFrameInChangedFile = false;
  let topFrameInChangedHunk = false;
  let topFrameEvidence: string | undefined;
  if (headOutcome === 'SUT_RUNTIME_CRASH') {
    for (const err of headRun.errors) {
      const top = err.topUserFrame;
      if (!top || top.isInsideCandidateTest || top.isNodeModules) continue;
      for (const file of coupling.changedSourceFiles) {
        if (!framePathMatchesChangedFile(top.filePath, file.path)) continue;
        topFrameInChangedFile = true;
        topFrameEvidence = `${normalizePosix(top.filePath)}${top.line ? `:${top.line}` : ''}`;
        if (
          top.line !== undefined &&
          isLineInChangedHunkOrSymbol(file, top.line, diffContext.changedSymbols)
        ) {
          topFrameInChangedHunk = true;
        }
      }
    }
  }

  // ==================== A. KILL RULES ====================

  // RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS
  if (ast.activeTestCount === 0 || ast.hasExpectAssertionsZero) {
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS',
        severity: 'KILL',
        weight: 0,
        message: ast.hasExpectAssertionsZero
          ? 'Candidate calls expect.assertions(0), disabling assertion checks.'
          : 'Candidate contains zero active it()/test() blocks.',
        ...(ast.expectAssertionsZeroLine !== undefined
          ? { line: ast.expectAssertionsZeroLine }
          : {}),
      }),
    );
  }

  // RF_KILL_TAUTOLOGICAL_ASSERTION
  if (
    ast.assertions.length > 0 &&
    ast.assertions.every((a) => a.isTautological) &&
    !(headOutcome === 'SUT_RUNTIME_CRASH' && topFrameInChangedFile)
  ) {
    const first = ast.assertions[0]!;
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_TAUTOLOGICAL_ASSERTION',
        severity: 'KILL',
        weight: 0,
        message: 'Every assertion in candidate is syntactically tautological.',
        line: first.line,
        evidence: first.evidence,
      }),
    );
  }

  // RF_KILL_SNAPSHOT_ASSERTION
  const snapshotAssertion = ast.assertions.find((a) => a.isSnapshot);
  if (snapshotAssertion) {
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_SNAPSHOT_ASSERTION',
        severity: 'KILL',
        weight: 0,
        message: `Snapshot matcher "${snapshotAssertion.matcherName}" is invalid for ephemeral dual-revision catching tests.`,
        line: snapshotAssertion.line,
        evidence: snapshotAssertion.evidence,
      }),
    );
  }

  // RF_KILL_SOURCE_TEXT_INSPECTION
  const changedStems = new Set(
    coupling.changedSourceFiles.map((f) => getModuleStem(f.path).toLowerCase()),
  );
  const changedPathsLower = coupling.changedSourceFiles.map((f) =>
    normalizePosix(f.path).toLowerCase(),
  );
  const suspiciousFsRead = ast.fsReadSignals.find((sig) =>
    sig.pathLiterals.some((lit) => {
      const normLit = normalizePosix(lit).toLowerCase();
      if (
        changedPathsLower.some(
          (cp) => normLit.endsWith(cp) || cp.endsWith(normLit.replace(/^(?:\.\.?\/)+/, '')),
        )
      ) {
        return true;
      }
      if (SOURCE_FILE_EXT_RE.test(normLit)) {
        const stem = getModuleStem(normLit).toLowerCase();
        if (changedStems.has(stem) || sig.usesSourceDirAnchor || normLit.includes('src/')) {
          return true;
        }
      }
      return false;
    }),
  );

  const stackOrToStringSignal = ast.sourceTextInspectionSignals[0];
  if (stackOrToStringSignal || suspiciousFsRead) {
    const site = stackOrToStringSignal ?? suspiciousFsRead!;
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_SOURCE_TEXT_INSPECTION',
        severity: 'KILL',
        weight: 0,
        message: stackOrToStringSignal
          ? 'Candidate asserts on volatile error stack traces or SUT function source text (.toString()).'
          : 'Candidate reads repository source files directly via fs instead of testing runtime behavior.',
        line: site.line,
        evidence: site.evidence,
      }),
    );
  }

  // RF_KILL_MOCKS_CHANGED_SUT
  const changedSutMock = ast.moduleMocks.find((m) =>
    coupling.changedSourceFiles.some((f) =>
      specifierMatchesChangedFile(m.specifier, f.path, packageRelativeDir),
    ),
  );
  if (changedSutMock) {
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_MOCKS_CHANGED_SUT',
        severity: 'KILL',
        weight: 0,
        message: `Candidate mocks changed SUT module "${changedSutMock.specifier}".`,
        line: changedSutMock.line,
        evidence: `vi.mock('${changedSutMock.specifier}')`,
      }),
    );
  }

  // RF_KILL_REMOVED_SYMBOL_TARGET
  const removedSymbols = diffContext.changedSymbols.filter((s) => s.status === 'removed');
  const targetedRemoved = coupling.targetedSymbols.filter((s) => s.status === 'removed');
  const targetedEligible = coupling.targetedSymbols.filter((s) => s.eligibleForCatchingTest);
  const headErrorMentionsRemoved = removedSymbols.find((sym) =>
    headRun.errors.some(
      (err) =>
        REMOVED_SYMBOL_ERROR_RE.test(err.message) &&
        (err.message.includes(sym.name) || (err.rawStack?.includes(sym.name) ?? false)),
    ),
  );
  if (
    (targetedRemoved.length > 0 && targetedEligible.length === 0) ||
    headErrorMentionsRemoved !== undefined
  ) {
    const target = headErrorMentionsRemoved ?? targetedRemoved[0]!;
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_REMOVED_SYMBOL_TARGET',
        severity: 'KILL',
        weight: 0,
        message: `Candidate targets removed symbol "${target.qualifiedName}" which does not exist on head.`,
        evidence: target.qualifiedName,
      }),
    );
  }

  // RF_KILL_UNSAFE_CAST_CRASH
  const hasTsDirectiveOnCall = ast.tsDirectiveComments.some(
    (d) =>
      (d.isNocheck && ast.callLines.size > 0) ||
      ast.callLines.has(d.line) ||
      ast.callLines.has(d.line + 1),
  );
  const headHasNullDerefCrash =
    headOutcome === 'SUT_RUNTIME_CRASH' &&
    headRun.errors.some(
      (e) =>
        e.classification === 'SUT_RUNTIME_CRASH' &&
        (e.name === 'TypeError' || NULL_DEREF_ERROR_RE.test(e.message)) &&
        NULL_DEREF_ERROR_RE.test(e.message),
    );
  let killedByUnsafeCastCrash = false;
  if (headHasNullDerefCrash && (ast.nullishUnsafeCasts.length > 0 || hasTsDirectiveOnCall)) {
    killedByUnsafeCastCrash = true;
    const castSite = ast.nullishUnsafeCasts[0];
    const dirSite = ast.tsDirectiveComments[0];
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_UNSAFE_CAST_CRASH',
        severity: 'KILL',
        weight: 0,
        message:
          'Candidate bypasses TypeScript type safety (nullish unsafe cast or @ts-ignore) and triggers a null/undefined dereference crash on head.',
        ...(castSite !== undefined
          ? { line: castSite.line, evidence: castSite.evidence }
          : dirSite !== undefined
            ? { line: dirSite.line, evidence: dirSite.directive }
            : {}),
      }),
    );
  }

  // RF_KILL_TIMING_ASSERTION
  const thresholdAssertion = ast.assertions.find((a) => a.isThreshold);
  let killedByTimingAssertion = false;
  if (
    ast.timerCalls.length > 0 &&
    thresholdAssertion !== undefined &&
    !ast.hasFakeTimers &&
    !ast.hasClockOrRandomStub
  ) {
    killedByTimingAssertion = true;
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_TIMING_ASSERTION',
        severity: 'KILL',
        weight: 0,
        message:
          'Candidate asserts a threshold over unmocked wall-clock/monotonic timers, creating timing-sensitive false catches.',
        line: thresholdAssertion.line,
        evidence: thresholdAssertion.evidence,
      }),
    );
  }

  // RF_KILL_NO_DIFF_COUPLING
  if (!coupling.isCoupledToDiff) {
    findings.push(
      makeFinding({
        ruleId: 'RF_KILL_NO_DIFF_COUPLING',
        severity: 'KILL',
        weight: 0,
        message:
          'Candidate neither imports/references any changed source file or symbol nor executes through a changed file in the head failure trace.',
      }),
    );
  }

  // ==================== B. DOWNRANK RULES ====================

  // RF_DOWNRANK_SIGNATURE_CHANGED (-0.35)
  const targetedSigChanged = coupling.targetedSymbols.find(
    (s) => s.status === 'modified' && s.signatureChanged,
  );
  if (targetedSigChanged) {
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_SIGNATURE_CHANGED',
        severity: 'DOWNRANK',
        weight: -0.35,
        message: `Candidate targets modified symbol "${targetedSigChanged.qualifiedName}" whose TypeScript signature changed between base and head.`,
        evidence: `${targetedSigChanged.baseSignature ?? '?'} -> ${targetedSigChanged.headSignature ?? '?'}`,
      }),
    );
  }

  // RF_DOWNRANK_EXCESSIVE_MOCKING (-0.25)
  const collaboratorMock = ast.moduleMocks.find(
    (m) =>
      !coupling.changedSourceFiles.some((f) =>
        specifierMatchesChangedFile(m.specifier, f.path, packageRelativeDir),
      ),
  );
  if (
    collaboratorMock !== undefined ||
    (ast.mockCallCount >= 3 && ast.mockCallCount > ast.assertions.length)
  ) {
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_EXCESSIVE_MOCKING',
        severity: 'DOWNRANK',
        weight: -0.25,
        message: collaboratorMock
          ? `Candidate mocks collaborator module "${collaboratorMock.specifier}", increasing white-box brittleness.`
          : `Candidate has ${ast.mockCallCount} mock/spy setups exceeding its ${ast.assertions.length} assertions.`,
        ...(collaboratorMock !== undefined
          ? { line: collaboratorMock.line, evidence: `vi.mock('${collaboratorMock.specifier}')` }
          : {}),
      }),
    );
  }

  // RF_DOWNRANK_PRIVATE_MEMBER_ACCESS (-0.25)
  const internalNonExportedTarget = coupling.targetedSymbols.find(
    (s) =>
      !s.exported &&
      ast.imports.some(
        (imp) =>
          INTERNAL_IMPORT_PATH_RE.test(normalizePosix(imp.specifier)) ||
          specifierMatchesChangedFile(imp.specifier, s.filePath, packageRelativeDir),
      ),
  );
  const privateAccessSite = ast.privateMemberAccesses[0];
  if (privateAccessSite || internalNonExportedTarget) {
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_PRIVATE_MEMBER_ACCESS',
        severity: 'DOWNRANK',
        weight: -0.25,
        message: privateAccessSite
          ? 'Candidate probes private/internal object members via bracket access, reflection, or unsafe cast.'
          : `Candidate targets non-exported internal symbol "${internalNonExportedTarget!.qualifiedName}".`,
        ...(privateAccessSite !== undefined
          ? { line: privateAccessSite.line, evidence: privateAccessSite.evidence }
          : { evidence: internalNonExportedTarget!.qualifiedName }),
      }),
    );
  }

  // RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION (-0.20)
  const callCountSignal = ast.callCountOrOrderSignals[0];
  if (callCountSignal) {
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION',
        severity: 'DOWNRANK',
        weight: -0.2,
        message:
          'Candidate asserts exact call count or invocation order on a spy/mock, which is brittle under valid refactors.',
        line: callCountSignal.line,
        evidence: callCountSignal.evidence,
      }),
    );
  }

  // RF_DOWNRANK_BRITTLE_ERROR_MESSAGE (-0.20)
  const brittleErrorAssertion = ast.assertions.find((a) => a.isBrittleErrorMessage);
  const headIsStringDiffFailure =
    headOutcome === 'ASSERTION_FAILURE' &&
    headRun.errors.some(
      (e) =>
        e.classification === 'ASSERTION_FAILURE' &&
        ((e.actual !== undefined && e.expected !== undefined) ||
          /to throw error (?:including|matching) .+ but got /i.test(e.message)),
    );
  if (brittleErrorAssertion && headIsStringDiffFailure) {
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_BRITTLE_ERROR_MESSAGE',
        severity: 'DOWNRANK',
        weight: -0.2,
        message:
          'Candidate asserts exact equality on long error-message prose that diverged on head.',
        line: brittleErrorAssertion.line,
        evidence: brittleErrorAssertion.evidence,
      }),
    );
  }

  // RF_DOWNRANK_TYPE_ESCAPE_HATCH (-0.20)
  const hasTypeEscapeHatch = typeEscapeHatchCount > 0;
  if (hasTypeEscapeHatch && !killedByUnsafeCastCrash) {
    const firstHatch = ast.typeEscapeHatches[0];
    const firstDir = ast.tsDirectiveComments[0];
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_TYPE_ESCAPE_HATCH',
        severity: 'DOWNRANK',
        weight: -0.2,
        message: `Candidate uses ${typeEscapeHatchCount} TypeScript type-safety escape hatch(es) (as any / as unknown as / @ts-*).`,
        ...(firstHatch !== undefined
          ? { line: firstHatch.line, evidence: firstHatch.evidence }
          : firstDir !== undefined
            ? { line: firstDir.line, evidence: firstDir.directive }
            : {}),
      }),
    );
  }

  // RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS (-0.20)
  if (
    headOutcome === 'ASSERTION_FAILURE' &&
    ast.assertions.length > 0 &&
    ast.assertions.every((a) => a.isWeak)
  ) {
    const firstWeak = ast.assertions[0]!;
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS',
        severity: 'DOWNRANK',
        weight: -0.2,
        message:
          'All assertions use weak existence/truthiness matchers rather than value or structural contracts.',
        line: firstWeak.line,
        evidence: firstWeak.evidence,
      }),
    );
  }

  // RF_DOWNRANK_WALL_CLOCK_OR_RANDOM (-0.15)
  const unstubbedTimerOrRandom =
    !ast.hasFakeTimers && !ast.hasClockOrRandomStub
      ? (ast.wallClockOrRandomCalls[0] ?? ast.timerCalls[0])
      : undefined;
  const unstubbedEnv = !ast.hasEnvStub ? ast.envReads[0] : undefined;
  if (!killedByTimingAssertion && (unstubbedTimerOrRandom || unstubbedEnv)) {
    const site = unstubbedTimerOrRandom ?? unstubbedEnv!;
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_WALL_CLOCK_OR_RANDOM',
        severity: 'DOWNRANK',
        weight: -0.15,
        message:
          'Candidate reads unstubbed wall-clock time, randomness, or process.env, introducing residual flake risk.',
        line: site.line,
        evidence: site.evidence,
      }),
    );
  }

  // RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER (-0.15)
  if (ast.activeTestCount > 0 && ast.skippedOrOnlyCount > 0) {
    findings.push(
      makeFinding({
        ruleId: 'RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER',
        severity: 'DOWNRANK',
        weight: -0.15,
        message: `Candidate contains ${ast.skippedOrOnlyCount} .skip/.todo/.only modifier(s) alongside active tests.`,
      }),
    );
  }

  // ==================== C. BOOST RULES ====================

  // RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK (+0.30) / RF_BOOST_SUT_CRASH_IN_CHANGED_FILE (+0.15)
  if (
    headOutcome === 'SUT_RUNTIME_CRASH' &&
    !hasTypeEscapeHatch &&
    ast.nullishUnsafeCasts.length === 0
  ) {
    if (topFrameInChangedHunk) {
      findings.push(
        makeFinding({
          ruleId: 'RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK',
          severity: 'BOOST',
          weight: 0.3,
          message:
            'Uncaught SUT runtime crash on head originates directly within a modified diff hunk/symbol range under type-safe inputs.',
          ...(topFrameEvidence !== undefined ? { evidence: topFrameEvidence } : {}),
        }),
      );
    } else if (topFrameInChangedFile) {
      findings.push(
        makeFinding({
          ruleId: 'RF_BOOST_SUT_CRASH_IN_CHANGED_FILE',
          severity: 'BOOST',
          weight: 0.15,
          message:
            'Uncaught SUT runtime crash on head originates inside a changed source file under type-safe inputs.',
          ...(topFrameEvidence !== undefined ? { evidence: topFrameEvidence } : {}),
        }),
      );
    }
  }

  // RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION (+0.20)
  const cleanPublicTarget = coupling.targetedSymbols.find(
    (s) => s.exported && s.eligibleForCatchingTest && !s.signatureChanged,
  );
  if (
    headOutcome === 'ASSERTION_FAILURE' &&
    cleanPublicTarget !== undefined &&
    ast.moduleMocks.length === 0 &&
    ast.spyOnCount === 0 &&
    !hasTypeEscapeHatch &&
    ast.nullishUnsafeCasts.length === 0 &&
    strongAssertionCount >= 1
  ) {
    findings.push(
      makeFinding({
        ruleId: 'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
        severity: 'BOOST',
        weight: 0.2,
        message: `Clean black-box value/contract assertion against unchanged exported symbol "${cleanPublicTarget.qualifiedName}".`,
        evidence: cleanPublicTarget.qualifiedName,
      }),
    );
  }

  // RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT (+0.10)
  if (coupling.directlyImportedEligibleSymbols.length > 0) {
    const names = coupling.directlyImportedEligibleSymbols.map((s) => s.qualifiedName).sort();
    findings.push(
      makeFinding({
        ruleId: 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
        severity: 'BOOST',
        weight: 0.1,
        message: `Candidate directly imports unchanged eligible symbol(s): ${names.join(', ')}.`,
        evidence: names.join(', '),
      }),
    );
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
    if (scoreDelta <= -RUBFAKE_ACTION_THRESHOLD) {
      action = 'DOWNRANK';
    } else if (scoreDelta >= RUBFAKE_ACTION_THRESHOLD) {
      action = 'BOOST';
    } else {
      action = 'PASS';
    }
  }

  const ruleList = findings.map((f) => f.ruleId).join(', ');
  const summary =
    action === 'KILL'
      ? `KILL (prior=0): vetoed by ${killFindings.map((f) => f.ruleId).join(', ')}.`
      : findings.length > 0
        ? `${action} (prior=${priorScore.toFixed(2)}, delta=${scoreDelta >= 0 ? '+' : ''}${scoreDelta.toFixed(2)}): ${ruleList}.`
        : `PASS (prior=${priorScore.toFixed(2)}, delta=0.00): no false-positive or boost rules triggered.`;

  return RubFakeVerdictSchema.parse({
    schemaVersion: '1.0',
    candidateId: receipt.candidateId,
    action,
    priorScore,
    scoreDelta,
    summary,
    findings,
    metrics,
  });
}
