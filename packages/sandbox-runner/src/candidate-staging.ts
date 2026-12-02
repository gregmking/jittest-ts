import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EPHEMERAL_TEST_DIR, toSafeCandidateId } from '@jittest-ts/core';
import { generateNetworkGuardSetupSource } from './env-guard.js';
import {
  generateStructuredReporterSource,
  isStructuredVitestReport,
  type StructuredVitestReport,
} from './structured-reporter.js';
import { isVitestJsonReport, type VitestJsonReport } from './vitest-classifier.js';

/**
 * Backend-neutral staging of the four per-run files every backend writes next to a candidate
 * (candidate test, network guard, structured reporter, overlay config) and of the two report
 * files Vitest writes back (ADR-003, ADR-008).
 */

export interface CandidateRunStems {
  /** Unique per invocation (includes a nonce), used for on-disk file names. */
  runStem: string;
  /** Stable across invocations; replaces `runStem` in receipts for replay determinism. */
  stableStem: string;
}

export function candidateRunStems(candidateId: string, runIndex: number): CandidateRunStems {
  const stableStem = `${toSafeCandidateId(candidateId)}-r${runIndex}`;
  return { stableStem, runStem: `${stableStem}-${crypto.randomBytes(3).toString('hex')}` };
}

/** Logical repo-relative candidate path reported in receipts (`__ephemeral_catch__/<id>-rN.test.ts`). */
export function candidateFileHint(stableStem: string): string {
  return `${EPHEMERAL_TEST_DIR}/${stableStem}.test.ts`;
}

export interface StagedFileNames {
  test: string;
  guard: string;
  reporter: string;
  overlay: string;
}

export function stagedFileNames(runStem: string): StagedFileNames {
  return {
    test: `${runStem}.test.ts`,
    guard: `${runStem}.guard.mjs`,
    reporter: `${runStem}.reporter.mjs`,
    overlay: `${runStem}.vitest.overlay.mts`,
  };
}

export interface WriteStagedFilesInput {
  candidateCode: string;
  /** Whether the in-worker guard permits loopback connections. */
  allowLoopback: boolean;
  /** Fully generated overlay config source (paths are backend-specific). */
  overlaySource: string;
}

/** Writes the candidate, guard, reporter, and overlay into `hostDir`; returns their host paths. */
export async function writeStagedFiles(
  hostDir: string,
  names: StagedFileNames,
  input: WriteStagedFilesInput,
): Promise<string[]> {
  const files: [string, string][] = [
    [path.join(hostDir, names.test), input.candidateCode],
    [
      path.join(hostDir, names.guard),
      generateNetworkGuardSetupSource({ allowLoopback: input.allowLoopback }),
    ],
    [path.join(hostDir, names.reporter), generateStructuredReporterSource()],
    [path.join(hostDir, names.overlay), input.overlaySource],
  ];
  await Promise.all(files.map(([p, content]) => fs.writeFile(p, content, 'utf8')));
  return files.map(([p]) => p);
}

async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export interface VitestRunReports {
  /** Built-in JSON reporter output (fallback when the structured reporter produced nothing). */
  report: VitestJsonReport | null;
  structured: StructuredVitestReport | null;
}

/** Reads and shape-checks both report files; missing or malformed files yield `null`. */
export async function readVitestReports(
  structuredPath: string,
  jsonPath: string,
): Promise<VitestRunReports> {
  const [structuredRaw, jsonRaw] = await Promise.all([
    readJsonFile(structuredPath),
    readJsonFile(jsonPath),
  ]);
  return {
    report: isVitestJsonReport(jsonRaw) ? jsonRaw : null,
    structured: isStructuredVitestReport(structuredRaw) ? structuredRaw : null,
  };
}
