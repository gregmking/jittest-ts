import fs from 'node:fs/promises';
import path from 'node:path';
import {
  PrVerificationReportSchema,
  createLimiter,
  throwIfAborted,
  type Limiter,
  type PrVerificationReport,
} from '@jittest-ts/core';
import { pathExists } from '@jittest-ts/platform';
import { z } from 'zod';
import {
  BenchmarkLabelSchema,
  BenchmarkSplitSchema,
  caseFileStem,
  filterManifestCases,
  type BenchmarkCase,
  type BenchmarkManifest,
  type BenchmarkSplit,
} from './manifest.js';

export const BenchmarkCaseRunStatusSchema = z.enum(['ok', 'resumed', 'error', 'skipped']);
export type BenchmarkCaseRunStatus = z.infer<typeof BenchmarkCaseRunStatusSchema>;

export const BenchmarkCaseRunEntrySchema = z.object({
  caseId: z.string().min(1),
  repoId: z.string().min(1),
  label: BenchmarkLabelSchema,
  split: BenchmarkSplitSchema,
  status: BenchmarkCaseRunStatusSchema,
  /** Fingerprint of the case spec + effective run configuration this report was produced under. */
  fingerprint: z.string().optional(),
  reportPath: z.string().optional(),
  recordingPath: z.string().optional(),
  durationMs: z.number().min(0),
  surfacedCount: z.number().int().min(0).optional(),
  error: z.string().optional(),
});
export type BenchmarkCaseRunEntry = z.infer<typeof BenchmarkCaseRunEntrySchema>;

export const BenchmarkRunSummarySchema = z.object({
  schemaVersion: z.literal('1.0'),
  manifestName: z.string().min(1),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  replayMode: z.boolean(),
  totalSelected: z.number().int().min(0),
  succeeded: z.number().int().min(0),
  resumed: z.number().int().min(0),
  failed: z.number().int().min(0),
  /** True when resumed checkpoints were produced under a different configuration (`--resume-any`). */
  mixedConfig: z.boolean().optional(),
  entries: z.array(BenchmarkCaseRunEntrySchema),
});
export type BenchmarkRunSummary = z.infer<typeof BenchmarkRunSummarySchema>;

export interface CaseExecutionContext {
  repoPath: string;
  packageRelativeDir?: string;
  recordingPath: string;
  replayPath?: string;
  signal?: AbortSignal;
}

export type CaseExecutor = (
  spec: BenchmarkCase,
  ctx: CaseExecutionContext,
) => Promise<PrVerificationReport>;

export interface RunBenchmarkInput {
  manifest: BenchmarkManifest;
  reposDir: string;
  outDir: string;
  executeCase: CaseExecutor;
  replayDir?: string;
  split?: BenchmarkSplit | 'all';
  filter?: string;
  /** Max concurrent cases across distinct repositories (default 2). Same-repo cases serialize cleanly. */
  concurrency?: number;
  /** Re-run cases even if a valid checkpoint report already exists in `outDir/cases/`. */
  force?: boolean;
  /**
   * Fingerprint of the effective configuration for a case (models, request settings, budgets,
   * flags, tool version). Checkpoints are only resumed when their fingerprint matches, so a run
   * under new settings never silently reuses reports produced under old ones (V4).
   */
  fingerprint?: (spec: BenchmarkCase) => string;
  /** Resume checkpoints even when their fingerprint differs (recorded as `mixedConfig`). */
  resumeAny?: boolean;
  /** Called for each checkpoint that is re-executed because its fingerprint no longer matches. */
  onStaleCheckpoint?: (caseId: string) => void;
  signal?: AbortSignal;
  onCaseComplete?: (entry: BenchmarkCaseRunEntry) => void;
}

export interface RunBenchmarkResult {
  summary: BenchmarkRunSummary;
  reportsByCaseId: Map<string, PrVerificationReport>;
}

/** Thrown when a run directory holds checkpoints that predate configuration fingerprints. */
export class LegacyCheckpointError extends Error {
  constructor(
    readonly outDir: string,
    readonly caseIds: readonly string[],
  ) {
    super(
      `${caseIds.length} checkpoint(s) in "${outDir}" predate configuration fingerprints (e.g. ${caseIds
        .slice(0, 3)
        .join(
          ', ',
        )}). Re-run with --resume-any to reuse them (the summary is marked mixedConfig) or --force to re-execute them.`,
    );
    this.name = 'LegacyCheckpointError';
  }
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, filePath);
}

/**
 * Executes a benchmark manifest resumably with per-repo lock serialization, keyed LLM
 * recording/replay paths, and per-case checkpointing (ADR-010).
 */
export async function runBenchmark(input: RunBenchmarkInput): Promise<RunBenchmarkResult> {
  const startedAt = new Date().toISOString();
  const absOutDir = path.resolve(input.outDir);
  const casesDir = path.join(absOutDir, 'cases');
  const recordingsDir = path.join(absOutDir, 'recordings');
  await fs.mkdir(casesDir, { recursive: true });
  await fs.mkdir(recordingsDir, { recursive: true });

  const repoById = new Map(input.manifest.repos.map((r) => [r.id, r]));
  const selected = filterManifestCases(input.manifest, {
    ...(input.split !== undefined ? { split: input.split } : {}),
    ...(input.filter !== undefined ? { pattern: input.filter } : {}),
  });

  const globalLimiter = createLimiter(Math.max(1, input.concurrency ?? 2));
  const repoLimiters = new Map<string, Limiter>();
  const getRepoLimiter = (repoId: string): Limiter => {
    let lim = repoLimiters.get(repoId);
    if (!lim) {
      lim = createLimiter(1);
      repoLimiters.set(repoId, lim);
    }
    return lim;
  };

  // Checkpoints written before fingerprints existed cannot be classified as matching or stale.
  // Re-executing them silently would re-spend the whole corpus's LLM budget, so refuse up front
  // and let the operator choose (V4 follow-up).
  if (input.fingerprint !== undefined && !input.force && !input.resumeAny) {
    const legacy: string[] = [];
    for (const spec of selected) {
      const stem = caseFileStem(spec.id);
      if (
        (await pathExists(path.join(casesDir, `${stem}.report.json`))) &&
        !(await pathExists(path.join(casesDir, `${stem}.fingerprint`)))
      ) {
        legacy.push(spec.id);
      }
    }
    if (legacy.length > 0) {
      throw new LegacyCheckpointError(absOutDir, legacy);
    }
  }

  const reportsByCaseId = new Map<string, PrVerificationReport>();
  // Mutated from concurrent case callbacks; an object keeps control-flow analysis honest.
  const resumeState = { mixedConfig: false };
  const entries = new Array<BenchmarkCaseRunEntry>(selected.length);

  await Promise.all(
    selected.map(async (spec, index) => {
      const stem = caseFileStem(spec.id);
      const reportPath = path.join(casesDir, `${stem}.report.json`);
      const recordingPath = path.join(recordingsDir, `${stem}.llm.jsonl`);
      const fingerprintPath = path.join(casesDir, `${stem}.fingerprint`);
      const fingerprint = input.fingerprint?.(spec);
      const replayPath = input.replayDir
        ? path.join(path.resolve(input.replayDir), `${stem}.llm.jsonl`)
        : undefined;

      // Resume fast path: reuse valid existing report unless --force
      if (!input.force && (await pathExists(reportPath))) {
        try {
          const stored = (await pathExists(fingerprintPath))
            ? (await fs.readFile(fingerprintPath, 'utf8')).trim()
            : undefined;
          const matches = fingerprint === undefined || stored === fingerprint;
          if (!matches && !input.resumeAny) {
            input.onStaleCheckpoint?.(spec.id);
            throw new Error('stale checkpoint');
          }
          const raw = await fs.readFile(reportPath, 'utf8');
          const parsed = PrVerificationReportSchema.parse(JSON.parse(raw));
          // Only a checkpoint that is actually reused can make the run mixed-config.
          if (!matches) resumeState.mixedConfig = true;
          reportsByCaseId.set(spec.id, parsed);
          const entry: BenchmarkCaseRunEntry = {
            caseId: spec.id,
            repoId: spec.repoId,
            label: spec.label,
            split: spec.split,
            status: 'resumed',
            reportPath,
            ...(stored !== undefined ? { fingerprint: stored } : {}),
            ...((await pathExists(recordingPath)) ? { recordingPath } : {}),
            durationMs: 0,
            surfacedCount: parsed.surfacedCatches.length,
          };
          entries[index] = entry;
          input.onCaseComplete?.(entry);
          return;
        } catch {
          // Corrupt, partial, or stale (fingerprint mismatch) checkpoint -> re-execute below
        }
      }

      const repoLimiter = getRepoLimiter(spec.repoId);
      // Acquire the per-repo lock BEFORE the global limiter so each repo holds at most one
      // global concurrency slot instead of starving other repositories behind queued work.
      const entry = await repoLimiter(() =>
        globalLimiter(async (): Promise<BenchmarkCaseRunEntry> => {
          throwIfAborted(input.signal);
          const t0 = Date.now();
          const repoSpec = repoById.get(spec.repoId);
          const repoPath = path.resolve(input.reposDir, spec.repoId);
          const packageRelativeDir = spec.packageRelativeDir ?? repoSpec?.defaultPackage;

          try {
            if (!(await pathExists(repoPath))) {
              throw new Error(`Repository mirror for "${spec.repoId}" not found at "${repoPath}".`);
            }
            if (replayPath !== undefined && !(await pathExists(replayPath))) {
              throw new Error(`Replay recording for "${spec.id}" not found at "${replayPath}".`);
            }
            if (replayPath === undefined && (await pathExists(recordingPath))) {
              await fs.rm(recordingPath, { force: true });
            }

            const report = await input.executeCase(spec, {
              repoPath,
              ...(packageRelativeDir !== undefined ? { packageRelativeDir } : {}),
              recordingPath,
              ...(replayPath !== undefined ? { replayPath } : {}),
              ...(input.signal !== undefined ? { signal: input.signal } : {}),
            });

            const validated = PrVerificationReportSchema.parse(report);
            await writeJsonAtomic(reportPath, validated);
            if (fingerprint !== undefined) {
              await fs.writeFile(fingerprintPath, `${fingerprint}\n`, 'utf8');
            }
            reportsByCaseId.set(spec.id, validated);

            return {
              caseId: spec.id,
              repoId: spec.repoId,
              label: spec.label,
              split: spec.split,
              status: 'ok',
              reportPath,
              ...(fingerprint !== undefined ? { fingerprint } : {}),
              ...((await pathExists(recordingPath)) ? { recordingPath } : {}),
              durationMs: Math.max(0, Date.now() - t0),
              surfacedCount: validated.surfacedCatches.length,
            };
          } catch (err) {
            throwIfAborted(input.signal);
            return {
              caseId: spec.id,
              repoId: spec.repoId,
              label: spec.label,
              split: spec.split,
              status: 'error',
              durationMs: Math.max(0, Date.now() - t0),
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );

      entries[index] = entry;
      input.onCaseComplete?.(entry);
    }),
  );

  const succeeded = entries.filter((e) => e.status === 'ok').length;
  const resumed = entries.filter((e) => e.status === 'resumed').length;
  const failed = entries.filter((e) => e.status === 'error').length;

  const summary = BenchmarkRunSummarySchema.parse({
    schemaVersion: '1.0',
    manifestName: input.manifest.name,
    startedAt,
    completedAt: new Date().toISOString(),
    replayMode: input.replayDir !== undefined,
    totalSelected: selected.length,
    succeeded,
    resumed,
    failed,
    ...(resumeState.mixedConfig ? { mixedConfig: true } : {}),
    entries,
  });

  await writeJsonAtomic(path.join(absOutDir, 'summary.json'), summary);
  return { summary, reportsByCaseId };
}

/**
 * Loads all captured `PrVerificationReport` JSON files from a benchmark run directory
 * (`<runDir>/cases/*.report.json`) keyed by case ID from the manifest.
 */
export async function loadBenchmarkRunReports(
  manifest: BenchmarkManifest,
  runDir: string,
): Promise<Map<string, PrVerificationReport>> {
  const casesDir = path.join(path.resolve(runDir), 'cases');
  const map = new Map<string, PrVerificationReport>();

  for (const spec of manifest.cases) {
    const filePath = path.join(casesDir, `${caseFileStem(spec.id)}.report.json`);
    if (!(await pathExists(filePath))) continue;
    const raw = await fs.readFile(filePath, 'utf8');
    map.set(spec.id, PrVerificationReportSchema.parse(JSON.parse(raw)));
  }

  return map;
}
