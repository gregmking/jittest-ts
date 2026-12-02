import {
  LIMITS,
  NODE_ACCESS_DENIED_CODE,
  RevisionExecutionReceiptSchema,
  SANDBOX_NET_BLOCKED_CODE,
  findTopUserFrame,
  truncate,
  type ClassifiedError,
  type ErrorClassification,
  type Revision,
  type RevisionExecutionReceipt,
  type RevisionOutcome,
} from '@jittest-ts/core';
import type { StructuredTestError, StructuredVitestReport } from './structured-reporter.js';

export { findTopUserFrame, parseStackFrames } from '@jittest-ts/core';

export interface VitestJsonAssertionResult {
  fullName?: string;
  title?: string;
  status?: string;
  failureMessages?: string[] | null;
}

export interface VitestJsonTestResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestJsonAssertionResult[];
}

/** Subset of Vitest's built-in JSON reporter output (legacy / fallback input). */
export interface VitestJsonReport {
  success?: boolean;
  numTotalTestSuites?: number;
  numPassedTestSuites?: number;
  numFailedTestSuites?: number;
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  testResults?: VitestJsonTestResult[];
}

function detectZeroAssertionsHeuristically(candidateCode: string): boolean {
  return !/\b(expect|assert)\s*[.(]/.test(candidateCode);
}

function extractErrorNameAndMessage(raw: string): { name: string; message: string } {
  const firstLine =
    raw
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)
      ?.trim() ?? 'Error';
  const match =
    /^([A-Za-z_$][\w$]*(?:Error|Exception)|AssertionError)(?: \[[^\]]+\])?:\s*(.*)$/.exec(
      firstLine,
    );
  if (match?.[1]) {
    return { name: match[1], message: match[2] ?? '' };
  }
  return { name: 'Error', message: firstLine };
}

/**
 * Error codes that mean "the sandbox refused this", supplied by the backend that ran the
 * candidate: `ERR_ACCESS_DENIED` under local strict-fs, `EROFS` for Docker's read-only workspace,
 * `ENETUNREACH`/`EAI_AGAIN` under Docker `--network=none`. They only count for the backend that
 * enforces them; elsewhere they are ordinary SUT behavior (e.g. an auth library's error code).
 */
type SandboxCodes = readonly string[];

/** Codes emitted only by jittest's own guards, safe to detect anywhere in process output. */
const GUARD_LOG_MARKERS: ReadonlySet<string> = new Set([NODE_ACCESS_DENIED_CODE]);

function matchedSandboxCode(text: string, codes: SandboxCodes): string | undefined {
  if (text.includes(SANDBOX_NET_BLOCKED_CODE)) return SANDBOX_NET_BLOCKED_CODE;
  // Codes are upper-case identifiers (`EROFS`, `ERR_ACCESS_DENIED`): match whole words only.
  return codes.find((code) =>
    new RegExp(String.raw`(^|[^A-Z0-9_])${code}([^A-Z0-9_]|$)`).test(text),
  );
}

function isSandboxViolationText(text: string, codes: SandboxCodes): boolean {
  return matchedSandboxCode(text, codes) !== undefined;
}

/**
 * Message-text heuristic used ONLY when the structured reporter output is unavailable
 * (e.g. the worker crashed before reporting). Structured errors never reach this path.
 */
function looksLikeAssertionMessage(raw: string): boolean {
  return (
    /\bAssertionError\b/.test(raw) ||
    /^\s*-\s*Expected\b/m.test(raw) ||
    /expected .+ to (be|equal|deeply equal|contain|match|throw|have|strictly equal)/i.test(raw)
  );
}

function classifyByFrames(
  stackText: string,
  candidateFileHint: string | undefined,
): { classification: ErrorClassification; topUserFrame: ClassifiedError['topUserFrame'] } {
  const topUserFrame = findTopUserFrame(stackText, candidateFileHint);
  // Non-assertion crash: SUT if the top user-land frame is outside the candidate test file.
  const classification: ErrorClassification =
    topUserFrame && !topUserFrame.isInsideCandidateTest
      ? 'SUT_RUNTIME_CRASH'
      : 'COLLECTION_OR_SETUP_ERROR';
  return { classification, topUserFrame };
}

function finalizeError(
  name: string,
  message: string,
  classification: ErrorClassification,
  extra: Partial<Pick<ClassifiedError, 'actual' | 'expected' | 'topUserFrame'>>,
  rawStack: string,
): ClassifiedError {
  return {
    name: name || 'Error',
    message: truncate(message, LIMITS.errorMessage),
    classification,
    ...(extra.actual !== undefined ? { actual: extra.actual } : {}),
    ...(extra.expected !== undefined ? { expected: extra.expected } : {}),
    ...(extra.topUserFrame !== undefined ? { topUserFrame: extra.topUserFrame } : {}),
    rawStack: truncate(rawStack, LIMITS.rawStack),
  };
}

/** Classifies a structured Vitest error using its name/diff metadata and stack frames. */
export function classifyStructuredError(
  err: StructuredTestError,
  candidateFileHint?: string,
  /** Backend sandbox error codes, or `true` as shorthand for local strict-fs (`ERR_ACCESS_DENIED`). */
  sandbox: SandboxCodes | boolean = [],
): ClassifiedError {
  const sandboxCodes: SandboxCodes =
    typeof sandbox === 'boolean' ? (sandbox ? [NODE_ACCESS_DENIED_CODE] : []) : sandbox;
  const message = err.message ?? '';
  const stack = err.stack ?? (message ? `${err.name ?? 'Error'}: ${message}` : '');
  const name = err.name ?? extractErrorNameAndMessage(stack).name;
  const extras = {
    ...(err.actual !== undefined ? { actual: err.actual } : {}),
    ...(err.expected !== undefined ? { expected: err.expected } : {}),
  };

  if (
    err.code === SANDBOX_NET_BLOCKED_CODE ||
    (err.code !== undefined && sandboxCodes.includes(err.code)) ||
    name === 'SandboxNetworkBlockedError' ||
    isSandboxViolationText(message, sandboxCodes)
  ) {
    return finalizeError(name, message, 'SANDBOX_VIOLATION', extras, stack);
  }

  const topUserFrame = findTopUserFrame(stack, candidateFileHint);
  const withFrame = { ...extras, ...(topUserFrame !== undefined ? { topUserFrame } : {}) };
  if (name === 'AssertionError' || err.showDiff === true) {
    return finalizeError(name, message, 'ASSERTION_FAILURE', withFrame, stack);
  }

  const { classification } = classifyByFrames(stack, candidateFileHint);
  return finalizeError(name, message, classification, withFrame, stack);
}

/** Fallback classification of a flattened `failureMessages` string (no structured data). */
function classifyFailureMessage(
  rawMessage: string,
  candidateFileHint: string | undefined,
  sandboxCodes: SandboxCodes,
): ClassifiedError {
  const { name, message } = extractErrorNameAndMessage(rawMessage);
  if (isSandboxViolationText(rawMessage, sandboxCodes) || name === 'SandboxNetworkBlockedError') {
    return finalizeError(name, message, 'SANDBOX_VIOLATION', {}, rawMessage);
  }
  const topUserFrame = findTopUserFrame(rawMessage, candidateFileHint);
  const frameExtra = topUserFrame !== undefined ? { topUserFrame } : {};
  if (looksLikeAssertionMessage(rawMessage)) {
    return finalizeError(name, message, 'ASSERTION_FAILURE', frameExtra, rawMessage);
  }
  const { classification } = classifyByFrames(rawMessage, candidateFileHint);
  return finalizeError(name, message, classification, frameExtra, rawMessage);
}

function suiteLevelError(text: string, sandboxCodes: SandboxCodes): ClassifiedError {
  const sandbox = isSandboxViolationText(text, sandboxCodes);
  return finalizeError(
    sandbox ? 'SandboxNetworkBlockedError' : 'CollectionOrSetupError',
    text,
    sandbox ? 'SANDBOX_VIOLATION' : 'COLLECTION_OR_SETUP_ERROR',
    {},
    text,
  );
}

export interface ClassifyVitestExecutionInput {
  revision: Revision;
  sha: string;
  runIndex: number;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** Vitest JSON reporter output (legacy/fallback). Ignored when `structured` is present. */
  report: VitestJsonReport | null;
  /** jittest structured reporter output (preferred). */
  structured?: StructuredVitestReport | null;
  candidateCode: string;
  /** Path suffix of the executed candidate file, used to tag candidate stack frames. */
  candidateFileHint?: string;
  /** Run-specific absolute paths to replace with stable placeholders before classification. */
  pathRedactions?: readonly PathRedaction[];
  /**
   * Error codes the executing backend enforces as sandbox refusals (see `SandboxCodes`); a
   * matching error is classified `SANDBOX_VIOLATION`, never as a SUT crash or assertion.
   */
  sandboxErrorCodes?: readonly string[];
  /** Shorthand for including `ERR_ACCESS_DENIED` (local strict-fs) in `sandboxErrorCodes`. */
  strictFs?: boolean;
}

export interface PathRedaction {
  /** Absolute filesystem path to replace (any separator style, optional file:// prefix). */
  path: string;
  /** Stable placeholder, e.g. `<worktree>`. */
  placeholder: string;
}

/**
 * Returns a function replacing every spelling of each path (native, POSIX, `file:///` URL) with
 * its placeholder. Longer paths are replaced first so nested paths win over their parents.
 */
export function createPathRedactor(redactions: readonly PathRedaction[]): (text: string) => string {
  const rules = [...redactions]
    .filter((r) => r.path.length > 0)
    .sort((a, b) => b.path.length - a.path.length)
    .flatMap((r) => {
      const posix = r.path.replaceAll('\\', '/');
      const variants = new Set([`file:///${posix.replace(/^\//, '')}`, posix, r.path]);
      return [...variants].map((v) => ({ from: v, to: r.placeholder }));
    });
  return (text) => {
    let out = text;
    for (const { from, to } of rules) out = out.split(from).join(to);
    return out;
  };
}

/**
 * Removes run-specific absolute paths (temp worktrees, caller repo) from raw execution output
 * so receipts, and the prompts derived from them, are reproducible across runs (record/replay).
 */
function redactExecutionInput(input: ClassifyVitestExecutionInput): ClassifyVitestExecutionInput {
  if (!input.pathRedactions || input.pathRedactions.length === 0) return input;
  const scrub = createPathRedactor(input.pathRedactions);
  const scrubError = (e: StructuredTestError): StructuredTestError => ({
    ...e,
    ...(e.message !== undefined ? { message: scrub(e.message) } : {}),
    ...(e.stack !== undefined ? { stack: scrub(e.stack) } : {}),
  });
  return {
    ...input,
    stdout: scrub(input.stdout),
    stderr: scrub(input.stderr),
    structured: input.structured
      ? {
          ...input.structured,
          tests: input.structured.tests.map((t) => ({ ...t, errors: t.errors.map(scrubError) })),
          suiteErrors: input.structured.suiteErrors.map(scrubError),
          unhandledErrors: input.structured.unhandledErrors.map(scrubError),
        }
      : null,
    report: input.report
      ? {
          ...input.report,
          testResults: (input.report.testResults ?? []).map((r) => ({
            ...r,
            ...(r.message !== undefined ? { message: scrub(r.message) } : {}),
            assertionResults: (r.assertionResults ?? []).map((a) => ({
              ...a,
              failureMessages: (a.failureMessages ?? []).map(scrub),
            })),
          })),
        }
      : null,
  };
}

interface CollectedFailures {
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  errors: ClassifiedError[];
  hasSuiteLevelError: boolean;
  firstSuiteMessage?: string;
}

function collectFromStructured(
  structured: StructuredVitestReport,
  hint: string | undefined,
  sandboxCodes: SandboxCodes,
): CollectedFailures {
  const errors: ClassifiedError[] = [];
  for (const e of structured.suiteErrors) {
    const classified = classifyStructuredError(e, hint, sandboxCodes);
    errors.push(
      classified.classification === 'SANDBOX_VIOLATION'
        ? classified
        : { ...classified, classification: 'COLLECTION_OR_SETUP_ERROR' },
    );
  }
  for (const e of structured.unhandledErrors) {
    errors.push(classifyStructuredError(e, hint, sandboxCodes));
  }
  for (const t of structured.tests) {
    if (t.state !== 'fail') continue;
    if (t.errors.length === 0) {
      errors.push(
        finalizeError(
          'TestFailure',
          `Test "${t.fullName}" failed without diagnostic details.`,
          'COLLECTION_OR_SETUP_ERROR',
          {},
          '',
        ),
      );
      continue;
    }
    for (const e of t.errors) errors.push(classifyStructuredError(e, hint, sandboxCodes));
  }
  return {
    numTotalTests: structured.tests.length,
    numPassedTests: structured.tests.filter((t) => t.state === 'pass').length,
    numFailedTests: structured.tests.filter((t) => t.state === 'fail').length,
    errors,
    hasSuiteLevelError: structured.suiteErrors.length > 0,
    ...(structured.suiteErrors[0]?.message !== undefined
      ? { firstSuiteMessage: structured.suiteErrors[0].stack ?? structured.suiteErrors[0].message }
      : {}),
  };
}

function collectFromJson(
  report: VitestJsonReport,
  hint: string | undefined,
  sandboxCodes: SandboxCodes,
): CollectedFailures {
  const errors: ClassifiedError[] = [];
  let hasSuiteLevelError = false;
  let firstSuiteMessage: string | undefined;

  for (const suiteResult of report.testResults ?? []) {
    const assertions = suiteResult.assertionResults ?? [];
    if (suiteResult.message) firstSuiteMessage ??= suiteResult.message;
    if (suiteResult.status === 'failed' && assertions.length === 0) {
      hasSuiteLevelError = true;
      errors.push(
        suiteLevelError(
          suiteResult.message ?? 'Suite failed during collection or lifecycle hook.',
          sandboxCodes,
        ),
      );
      continue;
    }
    for (const assertion of assertions) {
      if (assertion.status !== 'failed') continue;
      const messages = assertion.failureMessages ?? [];
      if (messages.length === 0) {
        errors.push(
          finalizeError(
            'TestFailure',
            `Test "${assertion.fullName ?? assertion.title ?? 'unnamed'}" failed without diagnostic details.`,
            'COLLECTION_OR_SETUP_ERROR',
            {},
            '',
          ),
        );
        continue;
      }
      for (const m of messages) errors.push(classifyFailureMessage(m, hint, sandboxCodes));
    }
  }

  return {
    numTotalTests: report.numTotalTests ?? 0,
    numPassedTests: report.numPassedTests ?? 0,
    numFailedTests: report.numFailedTests ?? 0,
    errors,
    hasSuiteLevelError,
    ...(firstSuiteMessage !== undefined ? { firstSuiteMessage } : {}),
  };
}

/**
 * Pure, deterministic 5-state classifier converting raw Vitest execution outputs
 * and reporter data into a validated RevisionExecutionReceipt (ADR-003).
 */
export function classifyVitestExecution(
  rawInput: ClassifyVitestExecutionInput,
): RevisionExecutionReceipt {
  const input = redactExecutionInput(rawInput);
  const sandboxCodes: SandboxCodes = [
    ...(input.sandboxErrorCodes ?? []),
    ...(input.strictFs ? [NODE_ACCESS_DENIED_CODE] : []),
  ];
  const stdoutExcerpt = truncate(input.stdout, LIMITS.processOutputExcerpt);
  const stderrExcerpt = truncate(input.stderr, LIMITS.processOutputExcerpt);

  const build = (
    outcome: RevisionOutcome,
    errors: ClassifiedError[],
    counts: Pick<CollectedFailures, 'numTotalTests' | 'numPassedTests' | 'numFailedTests'>,
  ): RevisionExecutionReceipt =>
    RevisionExecutionReceiptSchema.parse({
      revision: input.revision,
      sha: input.sha,
      runIndex: input.runIndex,
      outcome,
      exitCode: input.exitCode,
      timedOut: input.timedOut,
      durationMs: Math.max(0, input.durationMs),
      ...counts,
      suspiciousZeroAssertions: detectZeroAssertionsHeuristically(input.candidateCode),
      errors,
      stdoutExcerpt,
      stderrExcerpt,
    });

  const collected: CollectedFailures | null = input.structured
    ? collectFromStructured(input.structured, input.candidateFileHint, sandboxCodes)
    : input.report
      ? collectFromJson(input.report, input.candidateFileHint, sandboxCodes)
      : null;
  const counts = {
    numTotalTests: collected?.numTotalTests ?? 0,
    numPassedTests: collected?.numPassedTests ?? 0,
    numFailedTests: collected?.numFailedTests ?? 0,
  };

  // 1. Hard timeout or a sandbox guard trigger (network or filesystem) always yields SANDBOX_VIOLATION.
  const combinedLogs = `${input.stdout}\n${input.stderr}`;
  // Raw process logs are only scanned for the guards' own markers. Backend errno codes (EROFS,
  // EAI_AGAIN, ...) count only on actual test/suite errors: a harmless warning that merely
  // mentions one must not turn a passing run into a violation.
  const logCode = matchedSandboxCode(
    combinedLogs,
    sandboxCodes.filter((c) => GUARD_LOG_MARKERS.has(c)),
  );
  if (input.timedOut || logCode !== undefined) {
    const reason = input.timedOut
      ? 'Candidate process exceeded hard timeout and was terminated.'
      : logCode === SANDBOX_NET_BLOCKED_CODE
        ? 'Candidate attempted blocked outbound network access.'
        : logCode === NODE_ACCESS_DENIED_CODE
          ? 'Candidate attempted filesystem or process access denied by the sandbox permission model.'
          : `Execution hit a sandbox restriction (${logCode}); the failure is caused by isolation, not by the change under test.`;
    return build(
      'SANDBOX_VIOLATION',
      [
        {
          name: input.timedOut ? 'SandboxTimeoutError' : 'SandboxViolationError',
          message: reason,
          classification: 'SANDBOX_VIOLATION',
        },
      ],
      counts,
    );
  }

  // 2. Missing report or 0 collected tests -> COLLECTION_OR_SETUP_ERROR (or a sandbox error surfaced there).
  if (!collected || collected.numTotalTests === 0) {
    const sandboxError = collected?.errors.find((e) => e.classification === 'SANDBOX_VIOLATION');
    if (sandboxError) return build('SANDBOX_VIOLATION', [sandboxError], counts);
    const suiteMsg =
      collected?.firstSuiteMessage ||
      stderrExcerpt ||
      stdoutExcerpt ||
      'Vitest did not collect or execute any tests.';
    return build('COLLECTION_OR_SETUP_ERROR', [suiteLevelError(suiteMsg, sandboxCodes)], {
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
    });
  }

  // 3. Clean PASS check.
  if (
    input.exitCode === 0 &&
    collected.numPassedTests >= 1 &&
    collected.numFailedTests === 0 &&
    !collected.hasSuiteLevelError &&
    collected.errors.length === 0
  ) {
    return build('PASS', [], counts);
  }

  // 4. Aggregate failure outcome with strict precedence:
  // SANDBOX_VIOLATION > COLLECTION_OR_SETUP_ERROR > SUT_RUNTIME_CRASH > ASSERTION_FAILURE
  const classes = new Set(collected.errors.map((e) => e.classification));
  let outcome: RevisionOutcome = 'COLLECTION_OR_SETUP_ERROR';
  if (classes.has('SANDBOX_VIOLATION')) {
    outcome = 'SANDBOX_VIOLATION';
  } else if (
    classes.has('COLLECTION_OR_SETUP_ERROR') ||
    collected.hasSuiteLevelError ||
    collected.errors.length === 0
  ) {
    outcome = 'COLLECTION_OR_SETUP_ERROR';
  } else if (classes.has('SUT_RUNTIME_CRASH')) {
    outcome = 'SUT_RUNTIME_CRASH';
  } else if (classes.has('ASSERTION_FAILURE')) {
    outcome = 'ASSERTION_FAILURE';
  }

  return build(outcome, collected.errors, counts);
}

/** Narrow runtime check for a parsed Vitest JSON reporter payload. */
export function isVitestJsonReport(value: unknown): value is VitestJsonReport {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<Record<keyof VitestJsonReport, unknown>>;
  return typeof v.numTotalTests === 'number' && Array.isArray(v.testResults);
}
