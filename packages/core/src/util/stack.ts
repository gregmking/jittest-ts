import { EPHEMERAL_TEST_DIR } from '../contracts/sandbox.js';
import type { StackFrame } from '../schemas/receipt.js';
import { normalizeFilePath } from './paths.js';

const STACK_FRAME_PATTERNS: readonly RegExp[] = [
  // at fnName (path:line:col)
  /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/,
  // at path:line:col
  /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/,
  // Vitest formatted frame: ❯ fnName path:line:col  or  ❯ path:line:col
  /^\s*[❯>]\s+(?:(.+?)\s+)?([^\s()]+):(\d+):(\d+)\s*$/,
];

const EPHEMERAL_SEGMENT = `/${EPHEMERAL_TEST_DIR}/`.toLowerCase();
const EPHEMERAL_PREFIX = `${EPHEMERAL_TEST_DIR}/`.toLowerCase();

function toPositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/** True when a (normalized, lower-cased) frame path lives inside the ephemeral candidate directory. */
export function isEphemeralCandidatePath(filePath: string): boolean {
  const lower = normalizeFilePath(filePath).toLowerCase();
  return lower.includes(EPHEMERAL_SEGMENT) || lower.startsWith(EPHEMERAL_PREFIX);
}

/** True when a frame path lives inside a `node_modules` directory. */
export function isNodeModulesPath(filePath: string): boolean {
  const lower = normalizeFilePath(filePath).toLowerCase();
  return lower.includes('/node_modules/') || lower.startsWith('node_modules/');
}

/**
 * Parses V8 (`at fn (file:line:col)`) and Vitest (`❯ fn file:line:col`) stack frames,
 * dropping Node internals and tagging candidate-test and `node_modules` frames.
 */
export function parseStackFrames(stackText: string, candidateFileHint?: string): StackFrame[] {
  const frames: StackFrame[] = [];
  const hint = candidateFileHint ? normalizeFilePath(candidateFileHint).toLowerCase() : '';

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
        lineNum = toPositiveInt(m[3]);
        colNum = toPositiveInt(m[4]);
      } else {
        filePath = m[1]?.trim();
        lineNum = toPositiveInt(m[2]);
        colNum = toPositiveInt(m[3]);
      }
      break;
    }

    if (!filePath) continue;
    const normFile = normalizeFilePath(filePath);
    if (normFile.startsWith('node:') || normFile.startsWith('internal/')) continue;

    const lower = normFile.toLowerCase();
    frames.push({
      filePath: normFile,
      ...(lineNum !== undefined ? { line: lineNum } : {}),
      ...(colNum !== undefined ? { column: colNum } : {}),
      ...(fnName !== undefined ? { functionName: fnName } : {}),
      isInsideCandidateTest:
        isEphemeralCandidatePath(normFile) || (hint.length > 0 && lower.endsWith(hint)),
      isNodeModules: isNodeModulesPath(normFile),
    });
  }

  return frames;
}

/** Returns the first non-`node_modules` frame (candidate or SUT) in a stack, if any. */
export function findTopUserFrame(
  stackText: string,
  candidateFileHint?: string,
): StackFrame | undefined {
  return parseStackFrames(stackText, candidateFileHint).find((f) => !f.isNodeModules);
}
