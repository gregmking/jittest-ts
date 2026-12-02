import {
  MODULE_EXT_RE,
  escapeRegExp,
  moduleStem,
  normalizeFilePath,
  type CandidateVerificationReceipt,
  type ChangedSymbol,
  type DiffContextBundle,
  type RevisionExecutionReceipt,
  type RevisionOutcome,
  type RubFakeRuleId,
  type RubFakeRuleSeverity,
} from '@jittest-ts/core';
import type { AstAnalysisResult, FsReadSignal } from './ast-analyzer.js';
import { specifierMatchesChangedFile, type DiffCouplingResult } from './coupling.js';

/** Everything a rule may inspect. All fields are precomputed once per evaluation. */
export interface RuleContext {
  ast: AstAnalysisResult;
  coupling: DiffCouplingResult;
  receipt: CandidateVerificationReceipt;
  diffContext: DiffContextBundle;
  packageRelativeDir: string | undefined;
  headRun: RevisionExecutionReceipt | undefined;
  headOutcome: RevisionOutcome | undefined;
  topFrameInChangedFile: boolean;
  topFrameInChangedHunk: boolean;
  topFrameEvidence: string | undefined;
  typeEscapeHatchCount: number;
  strongAssertionCount: number;
  /** Rules that already fired during this evaluation (rules run in registry order). */
  fired: ReadonlySet<RubFakeRuleId>;
}

export interface RuleHit {
  message: string;
  line?: number | undefined;
  evidence?: string | undefined;
}

export interface RuleDefinition {
  severity: RubFakeRuleSeverity;
  /** Default weight: 0 for KILL, negative for DOWNRANK, positive for BOOST. */
  weight: number;
  /** Rules whose firing suppresses this one (e.g. a KILL that already explains the signal). */
  suppressedBy?: readonly RubFakeRuleId[];
  evaluate(ctx: RuleContext): RuleHit | undefined;
}

const NULL_DEREF_ERROR_RE =
  /cannot read propert(y|ies) of (null|undefined)|cannot destructure property|is not iterable|null is not an object|undefined is not an object/i;
const REMOVED_SYMBOL_ERROR_RE =
  /is not a function|is not a constructor|cannot read propert(y|ies) of undefined|has no exported member/i;
const INTERNAL_IMPORT_PATH_RE = /(?:^|\/)(?:internal|__internal__|private)(?:\/|$)/i;

function mentionsIdentifier(text: string | undefined, name: string): boolean {
  if (!text) return false;
  return new RegExp(`(?:^|[^\\w$])${escapeRegExp(name)}(?:[^\\w$]|$)`).test(text);
}

function suspiciousFsRead(ctx: RuleContext): FsReadSignal | undefined {
  const changedStems = new Set(
    ctx.coupling.changedSourceFiles.map((f) => moduleStem(f.path).toLowerCase()),
  );
  const changedPathsLower = ctx.coupling.changedSourceFiles.map((f) =>
    normalizeFilePath(f.path).toLowerCase(),
  );
  const site = ctx.ast.fsReadSignals.find((sig) =>
    sig.pathLiterals.some((lit) => {
      const normLit = normalizeFilePath(lit).toLowerCase();
      const relLit = normLit.replace(/^(?:\.\.?\/)+/, '');
      if (relLit.length === 0) return false;
      if (changedPathsLower.some((cp) => normLit.endsWith(cp) || cp.endsWith(relLit))) return true;
      if (MODULE_EXT_RE.test(normLit)) {
        return (
          changedStems.has(moduleStem(normLit).toLowerCase()) ||
          sig.usesSourceDirAnchor ||
          normLit.includes('src/')
        );
      }
      return false;
    }),
  );
  return site;
}

function targets(
  ctx: RuleContext,
  predicate: (s: ChangedSymbol) => boolean,
): ChangedSymbol | undefined {
  return ctx.coupling.targetedSymbols.find(predicate);
}

/**
 * Declarative RubFake rule registry (ADR-006). `satisfies Record<RubFakeRuleId, ...>` makes the
 * compiler reject any rule id without a definition. Order matters only for `suppressedBy`.
 */
/**
 * Modules that register Vitest cases at runtime (no literal `it()`/`test()` in the candidate).
 * Only these unlock the zero-literal-tests exemption, and importing an existing `*.test`/`*.spec`
 * file never does: re-running the repo's own tests is not a new catching test (B29).
 */
export const DYNAMIC_TEST_HARNESS_MODULES: readonly string[] = Object.freeze([
  '@typescript-eslint/rule-tester',
  '@typescript-eslint/utils/ts-eslint',
  'eslint',
  'eslint-vitest-rule-tester',
]);

const TEST_FILE_SPECIFIER = /\.(test|spec)(\.[cm]?[jt]sx?)?$/;

function usesDynamicTestHarness(imports: readonly { specifier: string }[]): boolean {
  if (imports.some((i) => TEST_FILE_SPECIFIER.test(i.specifier))) return false;
  return imports.some((i) =>
    DYNAMIC_TEST_HARNESS_MODULES.some((m) => i.specifier === m || i.specifier.startsWith(`${m}/`)),
  );
}

export const RUBFAKE_RULES = {
  // ==================== A. KILL RULES ====================
  RF_KILL_NON_WEAK_CATCH: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ receipt }) =>
      receipt.verdict === 'VERIFIED_WEAK_CATCH'
        ? undefined
        : {
            message: `Receipt verdict "${receipt.verdict}" is not VERIFIED_WEAK_CATCH.`,
            evidence: receipt.verdictReason,
          },
  },

  RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ ast, receipt }) => {
      if (ast.hasExpectAssertionsZero) {
        return {
          message: 'Candidate calls expect.assertions(0), disabling assertion checks.',
          ...(ast.expectAssertionsZeroLine !== undefined
            ? { line: ast.expectAssertionsZeroLine }
            : {}),
        };
      }
      if (ast.activeTestCount > 0) return undefined;
      // Dynamic test harnesses (e.g. `@typescript-eslint/rule-tester`'s `ruleTester.run(...)`)
      // register Vitest cases at runtime without literal `it()`/`test()` calls in the AST.
      // Allow them when no tests were skipped, the file invokes runtime code, and Vitest
      // actually executed passing base tests and failing head tests.
      const baseRun = receipt.baseRuns[0];
      const headRun = receipt.headRuns[0];
      const hasRuntimeExecutedTests =
        ast.skippedOrOnlyCount === 0 &&
        usesDynamicTestHarness(ast.imports) &&
        baseRun !== undefined &&
        baseRun.numTotalTests > 0 &&
        baseRun.numPassedTests > 0 &&
        headRun !== undefined &&
        headRun.numTotalTests > 0 &&
        headRun.numFailedTests > 0;
      if (hasRuntimeExecutedTests) return undefined;
      return {
        message: 'Candidate contains zero active it()/test() blocks.',
      };
    },
  },

  RF_KILL_TAUTOLOGICAL_ASSERTION: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ ast, headOutcome, topFrameInChangedFile }) => {
      const first = ast.assertions[0];
      if (
        !first ||
        !ast.assertions.every((a) => a.isTautological) ||
        (headOutcome === 'SUT_RUNTIME_CRASH' && topFrameInChangedFile)
      ) {
        return undefined;
      }
      return {
        message: 'Every assertion in candidate is syntactically tautological.',
        line: first.line,
        evidence: first.evidence,
      };
    },
  },

  RF_KILL_SNAPSHOT_ASSERTION: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ ast }) => {
      const snap = ast.assertions.find((a) => a.isSnapshot);
      return snap
        ? {
            message: `Snapshot matcher "${snap.matcherName}" is invalid for ephemeral dual-revision catching tests.`,
            line: snap.line,
            evidence: snap.evidence,
          }
        : undefined;
    },
  },

  RF_KILL_SOURCE_TEXT_INSPECTION: {
    severity: 'KILL',
    weight: 0,
    evaluate: (ctx) => {
      const stackSignal = ctx.ast.sourceTextInspectionSignals[0];
      const fsSite = stackSignal ? undefined : suspiciousFsRead(ctx);
      const site = stackSignal ?? fsSite;
      if (!site) return undefined;
      return {
        message: stackSignal
          ? 'Candidate asserts on volatile error stack traces or SUT function source text (.toString()).'
          : 'Candidate reads repository source files directly via fs instead of testing runtime behavior.',
        line: site.line,
        evidence: site.evidence,
      };
    },
  },

  RF_KILL_MOCKS_CHANGED_SUT: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ ast, coupling, packageRelativeDir }) => {
      const mock = ast.moduleMocks.find((m) =>
        coupling.changedSourceFiles.some((f) =>
          specifierMatchesChangedFile(m.specifier, f.path, packageRelativeDir),
        ),
      );
      return mock
        ? {
            message: `Candidate mocks changed SUT module "${mock.specifier}".`,
            line: mock.line,
            evidence: `vi.mock('${mock.specifier}')`,
          }
        : undefined;
    },
  },

  RF_KILL_REMOVED_SYMBOL_TARGET: {
    severity: 'KILL',
    weight: 0,
    evaluate: (ctx) => {
      const removedSymbols = ctx.diffContext.changedSymbols.filter((s) => s.status === 'removed');
      const targetedRemoved = ctx.coupling.targetedSymbols.filter((s) => s.status === 'removed');
      const targetedEligible = ctx.coupling.targetedSymbols.filter(
        (s) => s.eligibleForCatchingTest,
      );
      const errorMentionsRemoved = removedSymbols.find((sym) =>
        (ctx.headRun?.errors ?? []).some(
          (err) =>
            REMOVED_SYMBOL_ERROR_RE.test(err.message) &&
            (mentionsIdentifier(err.message, sym.name) ||
              mentionsIdentifier(err.rawStack, sym.name)),
        ),
      );
      const target =
        errorMentionsRemoved ??
        (targetedRemoved.length > 0 && targetedEligible.length === 0
          ? targetedRemoved[0]
          : undefined);
      return target
        ? {
            message: `Candidate targets removed symbol "${target.qualifiedName}" which does not exist on head.`,
            evidence: target.qualifiedName,
          }
        : undefined;
    },
  },

  RF_KILL_UNSAFE_CAST_CRASH: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ ast, headRun, headOutcome }) => {
      const hasTsDirectiveOnCall = ast.tsDirectiveComments.some(
        (d) =>
          (d.isNocheck && ast.callLines.size > 0) ||
          ast.callLines.has(d.line) ||
          ast.callLines.has(d.line + 1),
      );
      // A null/undefined dereference crash in the SUT (the message pattern is specific to
      // TypeErrors raised by property access / destructuring / iteration on nullish values).
      const headHasNullDerefCrash =
        headOutcome === 'SUT_RUNTIME_CRASH' &&
        (headRun?.errors ?? []).some(
          (e) => e.classification === 'SUT_RUNTIME_CRASH' && NULL_DEREF_ERROR_RE.test(e.message),
        );
      if (
        !headHasNullDerefCrash ||
        (ast.nullishUnsafeCasts.length === 0 && !hasTsDirectiveOnCall)
      ) {
        return undefined;
      }
      const castSite = ast.nullishUnsafeCasts[0];
      const dirSite = ast.tsDirectiveComments[0];
      return {
        message:
          'Candidate bypasses TypeScript type safety (nullish unsafe cast or @ts-ignore) and triggers a null/undefined dereference crash on head.',
        ...(castSite !== undefined
          ? { line: castSite.line, evidence: castSite.evidence }
          : dirSite !== undefined
            ? { line: dirSite.line, evidence: dirSite.directive }
            : {}),
      };
    },
  },

  RF_KILL_TIMING_ASSERTION: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ ast }) => {
      const threshold = ast.assertions.find((a) => a.isThreshold);
      if (
        ast.timerCalls.length === 0 ||
        !threshold ||
        ast.hasFakeTimers ||
        ast.hasClockOrRandomStub
      ) {
        return undefined;
      }
      return {
        message:
          'Candidate asserts a threshold over unmocked wall-clock/monotonic timers, creating timing-sensitive false catches.',
        line: threshold.line,
        evidence: threshold.evidence,
      };
    },
  },

  RF_KILL_NO_DIFF_COUPLING: {
    severity: 'KILL',
    weight: 0,
    evaluate: ({ coupling }) =>
      coupling.isCoupledToDiff
        ? undefined
        : {
            message:
              'Candidate neither imports/references any changed source file or symbol nor executes through a changed file in the head failure trace.',
          },
  },

  // ==================== B. DOWNRANK RULES ====================
  RF_DOWNRANK_SIGNATURE_CHANGED: {
    severity: 'DOWNRANK',
    weight: -0.35,
    evaluate: (ctx) => {
      const sym = targets(ctx, (s) => s.status === 'modified' && s.signatureChanged);
      return sym
        ? {
            message: `Candidate targets modified symbol "${sym.qualifiedName}" whose TypeScript signature changed between base and head.`,
            evidence: `${sym.baseSignature ?? '?'} -> ${sym.headSignature ?? '?'}`,
          }
        : undefined;
    },
  },

  RF_DOWNRANK_EXCESSIVE_MOCKING: {
    severity: 'DOWNRANK',
    weight: -0.25,
    evaluate: ({ ast, coupling, packageRelativeDir }) => {
      const collaboratorMock = ast.moduleMocks.find(
        (m) =>
          !coupling.changedSourceFiles.some((f) =>
            specifierMatchesChangedFile(m.specifier, f.path, packageRelativeDir),
          ),
      );
      if (collaboratorMock) {
        return {
          message: `Candidate mocks collaborator module "${collaboratorMock.specifier}", increasing white-box brittleness.`,
          line: collaboratorMock.line,
          evidence: `vi.mock('${collaboratorMock.specifier}')`,
        };
      }
      if (ast.mockCallCount >= 3 && ast.mockCallCount > ast.assertions.length) {
        return {
          message: `Candidate has ${ast.mockCallCount} mock/spy setups exceeding its ${ast.assertions.length} assertions.`,
        };
      }
      return undefined;
    },
  },

  RF_DOWNRANK_PRIVATE_MEMBER_ACCESS: {
    severity: 'DOWNRANK',
    weight: -0.25,
    evaluate: (ctx) => {
      const site = ctx.ast.privateMemberAccesses[0];
      if (site) {
        return {
          message:
            'Candidate probes private/internal object members via bracket access, reflection, or unsafe cast.',
          line: site.line,
          evidence: site.evidence,
        };
      }
      const internal = targets(
        ctx,
        (s) =>
          !s.exported &&
          ctx.ast.imports.some(
            (imp) =>
              INTERNAL_IMPORT_PATH_RE.test(normalizeFilePath(imp.specifier)) ||
              specifierMatchesChangedFile(imp.specifier, s.filePath, ctx.packageRelativeDir),
          ),
      );
      return internal
        ? {
            message: `Candidate targets non-exported internal symbol "${internal.qualifiedName}".`,
            evidence: internal.qualifiedName,
          }
        : undefined;
    },
  },

  RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION: {
    severity: 'DOWNRANK',
    weight: -0.2,
    evaluate: ({ ast }) => {
      const signal = ast.callCountOrOrderSignals[0];
      return signal
        ? {
            message:
              'Candidate asserts exact call count or invocation order on a spy/mock, which is brittle under valid refactors.',
            line: signal.line,
            evidence: signal.evidence,
          }
        : undefined;
    },
  },

  RF_DOWNRANK_BRITTLE_ERROR_MESSAGE: {
    severity: 'DOWNRANK',
    weight: -0.2,
    evaluate: ({ ast, headRun, headOutcome }) => {
      const brittle = ast.assertions.find((a) => a.isBrittleErrorMessage);
      const headIsStringDiffFailure =
        headOutcome === 'ASSERTION_FAILURE' &&
        (headRun?.errors ?? []).some(
          (e) =>
            e.classification === 'ASSERTION_FAILURE' &&
            ((e.actual !== undefined && e.expected !== undefined) ||
              /to throw error (?:including|matching) .+ but got /i.test(e.message)),
        );
      return brittle && headIsStringDiffFailure
        ? {
            message:
              'Candidate asserts exact equality on long error-message prose that diverged on head.',
            line: brittle.line,
            evidence: brittle.evidence,
          }
        : undefined;
    },
  },

  RF_DOWNRANK_TYPE_ESCAPE_HATCH: {
    severity: 'DOWNRANK',
    weight: -0.2,
    suppressedBy: ['RF_KILL_UNSAFE_CAST_CRASH'],
    evaluate: ({ ast, typeEscapeHatchCount }) => {
      if (typeEscapeHatchCount === 0) return undefined;
      const hatch = ast.typeEscapeHatches[0];
      const dir = ast.tsDirectiveComments[0];
      return {
        message: `Candidate uses ${typeEscapeHatchCount} TypeScript type-safety escape hatch(es) (as any / as unknown as / @ts-*).`,
        ...(hatch !== undefined
          ? { line: hatch.line, evidence: hatch.evidence }
          : dir !== undefined
            ? { line: dir.line, evidence: dir.directive }
            : {}),
      };
    },
  },

  RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS: {
    severity: 'DOWNRANK',
    weight: -0.2,
    evaluate: ({ ast, headOutcome }) => {
      const first = ast.assertions[0];
      if (headOutcome !== 'ASSERTION_FAILURE' || !first || !ast.assertions.every((a) => a.isWeak)) {
        return undefined;
      }
      return {
        message:
          'All assertions use weak existence/truthiness matchers rather than value or structural contracts.',
        line: first.line,
        evidence: first.evidence,
      };
    },
  },

  RF_DOWNRANK_WALL_CLOCK_OR_RANDOM: {
    severity: 'DOWNRANK',
    weight: -0.15,
    suppressedBy: ['RF_KILL_TIMING_ASSERTION'],
    evaluate: ({ ast }) => {
      const clockSite =
        !ast.hasFakeTimers && !ast.hasClockOrRandomStub
          ? (ast.wallClockOrRandomCalls[0] ?? ast.timerCalls[0])
          : undefined;
      const site = clockSite ?? (!ast.hasEnvStub ? ast.envReads[0] : undefined);
      return site
        ? {
            message:
              'Candidate reads unstubbed wall-clock time, randomness, or process.env, introducing residual flake risk.',
            line: site.line,
            evidence: site.evidence,
          }
        : undefined;
    },
  },

  RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER: {
    severity: 'DOWNRANK',
    weight: -0.15,
    evaluate: ({ ast }) =>
      ast.activeTestCount > 0 && ast.skippedOrOnlyCount > 0
        ? {
            message: `Candidate contains ${ast.skippedOrOnlyCount} .skip/.todo/.only modifier(s) alongside active tests.`,
          }
        : undefined,
  },

  // ==================== C. BOOST RULES ====================
  RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK: {
    severity: 'BOOST',
    weight: 0.3,
    evaluate: ({
      ast,
      headOutcome,
      typeEscapeHatchCount,
      topFrameInChangedHunk,
      topFrameEvidence,
    }) =>
      headOutcome === 'SUT_RUNTIME_CRASH' &&
      typeEscapeHatchCount === 0 &&
      ast.nullishUnsafeCasts.length === 0 &&
      topFrameInChangedHunk
        ? {
            message:
              'Uncaught SUT runtime crash on head originates directly within a modified diff hunk/symbol range under type-safe inputs.',
            ...(topFrameEvidence !== undefined ? { evidence: topFrameEvidence } : {}),
          }
        : undefined,
  },

  RF_BOOST_SUT_CRASH_IN_CHANGED_FILE: {
    severity: 'BOOST',
    weight: 0.15,
    suppressedBy: ['RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK'],
    evaluate: ({
      ast,
      headOutcome,
      typeEscapeHatchCount,
      topFrameInChangedFile,
      topFrameEvidence,
    }) =>
      headOutcome === 'SUT_RUNTIME_CRASH' &&
      typeEscapeHatchCount === 0 &&
      ast.nullishUnsafeCasts.length === 0 &&
      topFrameInChangedFile
        ? {
            message:
              'Uncaught SUT runtime crash on head originates inside a changed source file under type-safe inputs.',
            ...(topFrameEvidence !== undefined ? { evidence: topFrameEvidence } : {}),
          }
        : undefined,
  },

  RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION: {
    severity: 'BOOST',
    weight: 0.2,
    evaluate: (ctx) => {
      const { ast } = ctx;
      const target = targets(
        ctx,
        (s) => s.exported && s.eligibleForCatchingTest && !s.signatureChanged,
      );
      if (
        ctx.headOutcome !== 'ASSERTION_FAILURE' ||
        !target ||
        ast.moduleMocks.length > 0 ||
        ast.spyOnCount > 0 ||
        ctx.typeEscapeHatchCount > 0 ||
        ast.nullishUnsafeCasts.length > 0 ||
        ctx.strongAssertionCount < 1
      ) {
        return undefined;
      }
      return {
        message: `Clean black-box value/contract assertion against unchanged exported symbol "${target.qualifiedName}".`,
        evidence: target.qualifiedName,
      };
    },
  },

  RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT: {
    severity: 'BOOST',
    weight: 0.1,
    evaluate: ({ coupling }) => {
      if (coupling.directlyImportedEligibleSymbols.length === 0) return undefined;
      const names = coupling.directlyImportedEligibleSymbols.map((s) => s.qualifiedName).sort();
      return {
        message: `Candidate directly imports unchanged eligible symbol(s): ${names.join(', ')}.`,
        evidence: names.join(', '),
      };
    },
  },
} as const satisfies Record<RubFakeRuleId, RuleDefinition>;

export const RUBFAKE_RULE_IDS = Object.keys(RUBFAKE_RULES) as RubFakeRuleId[];
