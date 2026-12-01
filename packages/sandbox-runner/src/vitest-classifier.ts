import {
  EPHEMERAL_TEST_DIR,
  RevisionExecutionReceiptSchema,
  SANDBOX_NET_BLOCKED_CODE,
  type ClassifiedError,
  type ErrorClassification,
  type RevisionExecutionReceipt,
  type RevisionOutcome,
  type StackFrame,
} from '@jittest-ts/core';

export interface VitestJsonAssertionResult {
  fullName?: string;
  title?: string;
  status?: string;
  failureMessages?: string[];
  failureDetails?: unknown[];
}

export interface VitestJsonTestResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestJsonAssertionResult[];
}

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

function normalizePath(p: string): string {
  return p.replace(/^file:\/\/\/?/i, '').replaceAll('\\', '/');
}

const STACK_FRAME_PATTERNS: readonly RegExp[] = [
  // at fnName (path:line:col)
  /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/,
  // at path:line:col
  /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/,
  // Vitest formatted frame: ❯ fnName path:line:col  or  ❯ path:line:col
  /^\s*[❯>]\s+(?:(.+?)\s+)?([^\s()]+):(\d+):(\d+)\s*$/,
];

export function parseStackFrames(stackText: string, candidateFileHint?: string): StackFrame[] {
  const frames: StackFrame[] = [];
  const normCandidateHint = candidateFileHint ? normalizePath(candidateFileHint).toLowerCase() : '';

  for (const rawLine of stackText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    let fnName: string | undefined;
    let filePath: string | undefined;
    let lineNum: number | undefined;
    let colNum: number | undefined;

    for (const pattern of STACK_FRAME_PATTERNS) {
      const m = pattern.exec(line);
      if (!m) continue;
      if (m.length === 5) {
        fnName = m[1]?.trim() || undefined;
        filePath = m[2]?.trim();
        lineNum = Number.parseInt(m[3]!, 10);
        colNum = Number.parseInt(m[4]!, 10);
      } else if (m.length === 4) {
        filePath = m[1]?.trim();
        lineNum = Number.parseInt(m[2]!, 10);
        colNum = Number.parseInt(m[3]!, 10);
      }
      break;
    }

    if (!filePath) continue;
    const normFile = normalizePath(filePath);
    if (normFile.startsWith('node:') || normFile.startsWith('internal/')) {
      continue;
    }

    const lower = normFile.toLowerCase();
    const isNodeModules = lower.includes('/node_modules/') || lower.startsWith('node_modules/');
    const isInsideCandidateTest =
      lower.includes(`/${EPHEMERAL_TEST_DIR}/`) ||
      lower.startsWith(`${EPHEMERAL_TEST_DIR}/`) ||
      (normCandidateHint.length > 0 && lower.endsWith(normCandidateHint));

    frames.push({
      filePath: normFile,
      ...(lineNum !== undefined && Number.isFinite(lineNum) && lineNum >= 1
        ? { line: lineNum }
        : {}),
      ...(colNum !== undefined && Number.isFinite(colNum) && colNum >= 1 ? { column: colNum } : {}),
      ...(fnName !== undefined ? { functionName: fnName } : {}),
      isInsideCandidateTest,
      isNodeModules,
    });
  }

  return frames;
}

export function findTopUserFrame(
  stackText: string,
  candidateFileHint?: string,
): StackFrame | undefined {
  const frames = parseStackFrames(stackText, candidateFileHint);
  return frames.find((f) => !f.isNodeModules);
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
  const match = /^([A-Za-z_$][\w$]*Error|AssertionError):\s*(.*)$/.exec(firstLine);
  if (match?.[1]) {
    return { name: match[1], message: match[2] ?? '' };
  }
  return { name: 'Error', message: firstLine };
}

function isAssertionFailureMessage(raw: string, detail?: unknown): boolean {
  if (detail && typeof detail === 'object') {
    const d = detail as Record<string, unknown>;
    if (
      d.name === 'AssertionError' ||
      d.showDiff === true ||
      d.actual !== undefined ||
      d.expected !== undefined
    ) {
      return true;
    }
  }
  return (
    /\bAssertionError\b/.test(raw) ||
    /^\s*-\s*Expected\b/m.test(raw) ||
    /expected .+ to (be|equal|deeply equal|contain|match|throw|have|strictly equal)/i.test(raw)
  );
}

function classifySingleFailure(
  rawMessage: string,
  detail: unknown,
  candidateFileHint?: string,
): ClassifiedError {
  const { name, message } = extractErrorNameAndMessage(rawMessage);
  const topUserFrame = findTopUserFrame(rawMessage, candidateFileHint);

  let actual: string | undefined;
  let expected: string | undefined;
  if (detail && typeof detail === 'object') {
    const d = detail as Record<string, unknown>;
    if (d.actual !== undefined)
      actual = typeof d.actual === 'string' ? d.actual : JSON.stringify(d.actual);
    if (d.expected !== undefined)
      expected = typeof d.expected === 'string' ? d.expected : JSON.stringify(d.expected);
  }

  let classification: ErrorClassification;

  if (rawMessage.includes(SANDBOX_NET_BLOCKED_CODE) || name === 'SandboxNetworkBlockedError') {
    classification = 'SANDBOX_VIOLATION';
  } else if (isAssertionFailureMessage(rawMessage, detail)) {
    classification = 'ASSERTION_FAILURE';
  } else if (topUserFrame && !topUserFrame.isInsideCandidateTest) {
    // Non-assertion runtime crash originating inside the SUT (production code)
    classification = 'SUT_RUNTIME_CRASH';
  } else {
    // Non-assertion crash originating inside the candidate test body, setup, or unresolved import
    classification = 'COLLECTION_OR_SETUP_ERROR';
  }

  return {
    name,
    message,
    classification,
    ...(actual !== undefined ? { actual } : {}),
    ...(expected !== undefined ? { expected } : {}),
    ...(topUserFrame !== undefined ? { topUserFrame } : {}),
    rawStack: rawMessage.slice(0, 4000),
  };
}

export interface ClassifyVitestExecutionInput {
  revision: 'base' | 'head';
  sha: string;
  runIndex: number;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  report: VitestJsonReport | null;
  candidateCode: string;
  candidateFileHint?: string;
}

const MAX_EXCERPT = 4000;

/**
 * Pure, deterministic 5-state classifier converting raw Vitest execution outputs
 * and JSON report into a validated RevisionExecutionReceipt (ADR-003).
 */
export function classifyVitestExecution(
  input: ClassifyVitestExecutionInput,
): RevisionExecutionReceipt {
  const combinedLogs = `${input.stdout}\n${input.stderr}`;
  const stdoutExcerpt = input.stdout.slice(0, MAX_EXCERPT);
  const stderrExcerpt = input.stderr.slice(0, MAX_EXCERPT);
  const suspiciousZeroAssertions = detectZeroAssertionsHeuristically(input.candidateCode);

  const numTotalTests = input.report?.numTotalTests ?? 0;
  const numPassedTests = input.report?.numPassedTests ?? 0;
  const numFailedTests = input.report?.numFailedTests ?? 0;

  // 1. Hard timeout or sandbox network guard trigger always yields SANDBOX_VIOLATION.
  if (input.timedOut || combinedLogs.includes(SANDBOX_NET_BLOCKED_CODE)) {
    const reason = input.timedOut
      ? 'Candidate process exceeded hard timeout and was terminated.'
      : 'Candidate attempted blocked outbound network access.';
    return RevisionExecutionReceiptSchema.parse({
      revision: input.revision,
      sha: input.sha,
      runIndex: input.runIndex,
      outcome: 'SANDBOX_VIOLATION',
      exitCode: input.exitCode,
      timedOut: input.timedOut,
      durationMs: Math.max(0, input.durationMs),
      numTotalTests,
      numPassedTests,
      numFailedTests,
      suspiciousZeroAssertions,
      errors: [
        {
          name: input.timedOut ? 'SandboxTimeoutError' : 'SandboxNetworkBlockedError',
          message: reason,
          classification: 'SANDBOX_VIOLATION',
        },
      ],
      stdoutExcerpt,
      stderrExcerpt,
    });
  }

  // 2. Missing report or 0 collected tests -> COLLECTION_OR_SETUP_ERROR.
  if (!input.report || numTotalTests === 0) {
    const suiteMsg =
      input.report?.testResults?.find((r) => r.message)?.message ||
      stderrExcerpt ||
      stdoutExcerpt ||
      'Vitest did not collect or execute any tests.';
    return RevisionExecutionReceiptSchema.parse({
      revision: input.revision,
      sha: input.sha,
      runIndex: input.runIndex,
      outcome: 'COLLECTION_OR_SETUP_ERROR',
      exitCode: input.exitCode,
      timedOut: false,
      durationMs: Math.max(0, input.durationMs),
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      suspiciousZeroAssertions,
      errors: [
        {
          name: 'CollectionOrSetupError',
          message: suiteMsg.slice(0, 1000),
          classification: 'COLLECTION_OR_SETUP_ERROR',
          rawStack: suiteMsg.slice(0, 4000),
        },
      ],
      stdoutExcerpt,
      stderrExcerpt,
    });
  }

  // 3. Collect all suite-level and task-level failures.
  const classifiedErrors: ClassifiedError[] = [];
  let hasSuiteLevelError = false;

  for (const suiteResult of input.report.testResults ?? []) {
    const assertions = suiteResult.assertionResults ?? [];
    if (suiteResult.status === 'failed' && assertions.length === 0) {
      hasSuiteLevelError = true;
      const msg = suiteResult.message || 'Suite failed during collection or lifecycle hook.';
      if (msg.includes(SANDBOX_NET_BLOCKED_CODE)) {
        classifiedErrors.push({
          name: 'SandboxNetworkBlockedError',
          message: msg.slice(0, 1000),
          classification: 'SANDBOX_VIOLATION',
          rawStack: msg.slice(0, 4000),
        });
      } else {
        classifiedErrors.push({
          name: 'CollectionOrSetupError',
          message: msg.slice(0, 1000),
          classification: 'COLLECTION_OR_SETUP_ERROR',
          rawStack: msg.slice(0, 4000),
        });
      }
      continue;
    }

    for (const assertion of assertions) {
      if (assertion.status !== 'failed') continue;
      const messages = assertion.failureMessages ?? [];
      const details = assertion.failureDetails ?? [];
      if (messages.length === 0) {
        classifiedErrors.push({
          name: 'TestFailure',
          message: `Test "${assertion.fullName ?? assertion.title ?? 'unnamed'}" failed without diagnostic details.`,
          classification: 'COLLECTION_OR_SETUP_ERROR',
        });
        continue;
      }
      for (let i = 0; i < messages.length; i++) {
        classifiedErrors.push(
          classifySingleFailure(messages[i]!, details[i], input.candidateFileHint),
        );
      }
    }
  }

  // 4. Clean PASS check.
  if (
    input.exitCode === 0 &&
    numPassedTests >= 1 &&
    numFailedTests === 0 &&
    !hasSuiteLevelError &&
    classifiedErrors.length === 0
  ) {
    return RevisionExecutionReceiptSchema.parse({
      revision: input.revision,
      sha: input.sha,
      runIndex: input.runIndex,
      outcome: 'PASS',
      exitCode: input.exitCode,
      timedOut: false,
      durationMs: Math.max(0, input.durationMs),
      numTotalTests,
      numPassedTests,
      numFailedTests,
      suspiciousZeroAssertions,
      errors: [],
      stdoutExcerpt,
      stderrExcerpt,
    });
  }

  // 5. Aggregate failure outcome with strict precedence:
  // SANDBOX_VIOLATION > COLLECTION_OR_SETUP_ERROR > SUT_RUNTIME_CRASH > ASSERTION_FAILURE
  let outcome: RevisionOutcome = 'COLLECTION_OR_SETUP_ERROR';
  const classes = new Set(classifiedErrors.map((e) => e.classification));
  if (classes.has('SANDBOX_VIOLATION')) {
    outcome = 'SANDBOX_VIOLATION';
  } else if (
    classes.has('COLLECTION_OR_SETUP_ERROR') ||
    hasSuiteLevelError ||
    classifiedErrors.length === 0
  ) {
    outcome = 'COLLECTION_OR_SETUP_ERROR';
  } else if (classes.has('SUT_RUNTIME_CRASH')) {
    outcome = 'SUT_RUNTIME_CRASH';
  } else if (classes.has('ASSERTION_FAILURE')) {
    outcome = 'ASSERTION_FAILURE';
  }

  return RevisionExecutionReceiptSchema.parse({
    revision: input.revision,
    sha: input.sha,
    runIndex: input.runIndex,
    outcome,
    exitCode: input.exitCode,
    timedOut: false,
    durationMs: Math.max(0, input.durationMs),
    numTotalTests,
    numPassedTests,
    numFailedTests,
    suspiciousZeroAssertions,
    errors: classifiedErrors,
    stdoutExcerpt,
    stderrExcerpt,
  });
}
