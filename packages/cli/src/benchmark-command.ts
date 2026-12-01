import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openSandboxSession, type LlmClient } from '@jittest-ts/core';
import type { JudgeSpec } from '@jittest-ts/assessor';
import {
  calibrateFusion,
  loadBenchmarkManifest,
  loadBenchmarkRunReports,
  renderAblationMarkdown,
  renderAblationText,
  renderCalibrationMarkdown,
  renderCalibrationText,
  runAblationSuite,
  runBenchmark,
  summarizeManifest,
  type BenchmarkSplit,
} from '@jittest-ts/benchmark';
import { extractDiffContext, getFileAtRevision } from '@jittest-ts/diff-context';
import {
  RecordingLlmClient,
  ReplayLlmClient,
  createJsonlRecordingSink,
  loadLlmRecording,
} from '@jittest-ts/llm';
import { pathExists } from '@jittest-ts/platform';
import { LocalWorktreeBackend, verifyCandidate } from '@jittest-ts/sandbox-runner';
import type { CommandContext, CommandDefinition } from './commands.js';
import {
  CliUsageError,
  OUTPUT_OPTIONS,
  parseIntOption,
  parseUnitOption,
  resolveFormat,
  writeOutFile,
} from './options.js';
import { runPrVerificationPipeline } from './pipeline.js';
import { createLlmClientFromSpec, parseModelSpec } from './providers.js';

function parseSplitOption(raw: string | undefined): BenchmarkSplit | 'all' {
  if (!raw || raw === 'all') return 'all';
  if (raw === 'dev' || raw === 'eval') return raw;
  throw new CliUsageError(`Invalid --split "${raw}". Expected dev, eval, or all.`);
}

async function runValidate(args: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    options: {
      ...OUTPUT_OPTIONS,
      manifest: { type: 'string' },
      'repos-dir': { type: 'string' },
      'verify-ground-truth': { type: 'boolean', default: false },
    },
  });
  if (!values.manifest) {
    throw new CliUsageError('--manifest <file> is required for "benchmark validate".');
  }
  const format = resolveFormat(values.format, values.json, ['text', 'json']);
  const manifest = await loadBenchmarkManifest(values.manifest);
  const summary = summarizeManifest(manifest);
  const errors: string[] = [];

  if (values['repos-dir']) {
    const reposDir = path.resolve(values['repos-dir']);
    const repoById = new Map(manifest.repos.map((r) => [r.id, r]));
    const backend = values['verify-ground-truth'] ? new LocalWorktreeBackend() : undefined;

    for (const c of manifest.cases) {
      const repoPath = path.join(reposDir, c.repoId);
      if (!(await pathExists(repoPath))) {
        errors.push(`[${c.id}] Missing repository mirror at "${repoPath}".`);
        continue;
      }
      try {
        const bundle = await extractDiffContext({
          repoRoot: repoPath,
          baseRef: c.baseSha,
          headRef: c.headSha,
        });
        const eligible = bundle.changedSymbols.filter((s) => s.eligibleForCatchingTest);
        if (eligible.length === 0) {
          errors.push(
            `[${c.id}] Zero eligibleForCatchingTest symbols between ${c.baseSha}..${c.headSha}.`,
          );
        }

        if (backend && c.label === 'bug_introducing' && c.groundTruthTestPath !== undefined) {
          const ref = c.groundTruthTestRef ?? c.baseSha;
          const testCode = await getFileAtRevision(repoPath, ref, c.groundTruthTestPath);
          if (!testCode) {
            errors.push(
              `[${c.id}] Ground-truth test "${c.groundTruthTestPath}" not found at ${ref}.`,
            );
          } else {
            const pkgDir =
              c.packageRelativeDir ??
              repoById.get(c.repoId)?.defaultPackage ??
              bundle.owningPackages[0]?.relativeRootDir ??
              '';
            await using session = await openSandboxSession(backend, {
              repoRoot: repoPath,
              baseSha: bundle.baseSha,
              headSha: bundle.headSha,
              packageRelativeDir: pkgDir,
              cleanInstall: false,
            });
            const receipt = await verifyCandidate({
              backend: session.backend,
              prepared: session.prepared,
              candidateId: `gt-${c.id}`,
              candidateCode: testCode,
              confirmationRuns: 0,
            });
            if (receipt.verdict !== 'VERIFIED_WEAK_CATCH') {
              errors.push(
                `[${c.id}] Ground-truth test did not produce VERIFIED_WEAK_CATCH (got ${receipt.verdict}: ${receipt.verdictReason}).`,
              );
            }
          }
        }
      } catch (err) {
        errors.push(`[${c.id}] ${(err as Error).message}`);
      }
    }
  }

  const payload = { manifestName: manifest.name, summary, errors, valid: errors.length === 0 };
  if (values.out) await writeOutFile(values.out, payload);
  if (format === 'json') {
    ctx.io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const lines = [
      `BenchmarkManifest [${manifest.name}] — ${errors.length === 0 ? 'VALID' : 'INVALID'}`,
      `  Cases    : ${summary.totalCases} (bug_introducing=${summary.byLabel.bug_introducing}, clean_change=${summary.byLabel.clean_change})`,
      `  Splits   : dev=${summary.bySplit.dev}, eval=${summary.bySplit.eval}`,
      `  Repos    : ${Object.entries(summary.byRepo)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')}`,
    ];
    for (const w of summary.warnings) lines.push(`  Warning  : ${w}`);
    for (const e of errors) lines.push(`  Error    : ${e}`);
    ctx.io.stdout(`${lines.join('\n')}\n`);
  }
  return errors.length === 0 ? 0 : 1;
}

async function runExecute(args: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    options: {
      ...OUTPUT_OPTIONS,
      manifest: { type: 'string' },
      'repos-dir': { type: 'string' },
      'out-dir': { type: 'string' },
      'replay-dir': { type: 'string' },
      'generator-model': { type: 'string' },
      judge: { type: 'string', multiple: true },
      'max-candidates': { type: 'string', default: '6' },
      confirm: { type: 'string', default: '2' },
      concurrency: { type: 'string', default: '2' },
      'assess-killed': { type: 'boolean', default: false },
      split: { type: 'string', default: 'all' },
      filter: { type: 'string' },
      force: { type: 'boolean', default: false },
    },
  });
  if (!values.manifest || !values['repos-dir'] || !values['out-dir']) {
    throw new CliUsageError(
      '--manifest, --repos-dir, and --out-dir are required for "benchmark run".',
    );
  }
  const format = resolveFormat(values.format, values.json, ['text', 'json']);
  const manifest = await loadBenchmarkManifest(values.manifest);
  const split = parseSplitOption(values.split);
  const maxCandidates = parseIntOption('max-candidates', values['max-candidates'], 6, 1);
  const confirmationRuns = parseIntOption('confirm', values.confirm, 2, 0);
  const concurrency = parseIntOption('concurrency', values.concurrency, 2, 1);

  const env = ctx.deps.env ?? process.env;
  const isReplay = values['replay-dir'] !== undefined;
  const parsedGenSpec = values['generator-model']
    ? parseModelSpec(values['generator-model'])
    : undefined;
  const genSpec =
    !isReplay && !ctx.deps.generatorClient && values['generator-model']
      ? createLlmClientFromSpec(values['generator-model'], env)
      : undefined;
  const baseGeneratorClient = ctx.deps.generatorClient ?? genSpec?.client;
  const generatorModel = ctx.deps.generatorModel ?? genSpec?.model ?? parsedGenSpec?.model;

  if (!baseGeneratorClient && !isReplay) {
    throw new CliUsageError(
      '--generator-model <provider:model> is required unless --replay-dir is set.',
    );
  }

  const rawJudgeSpecs = values.judge ?? [];
  const replayJudgeSpecs: readonly { judgeId: string; provider: string; model: string }[] =
    rawJudgeSpecs.length === 1 && rawJudgeSpecs[0]?.toLowerCase() === 'none'
      ? []
      : rawJudgeSpecs.length > 0
        ? rawJudgeSpecs.map((s) => {
            const p = parseModelSpec(s);
            return { judgeId: `${p.provider}:${p.model}`, provider: p.provider, model: p.model };
          })
        : parsedGenSpec
          ? [
              {
                judgeId: `${parsedGenSpec.provider}:${parsedGenSpec.model}`,
                provider: parsedGenSpec.provider,
                model: parsedGenSpec.model,
              },
            ]
          : [];

  const baseJudges: readonly JudgeSpec[] =
    ctx.deps.judges ??
    (isReplay
      ? []
      : rawJudgeSpecs.length === 1 && rawJudgeSpecs[0]?.toLowerCase() === 'none'
        ? []
        : rawJudgeSpecs.length > 0
          ? rawJudgeSpecs.map((s) => {
              const r = createLlmClientFromSpec(s, env);
              return { judgeId: r.judgeId, client: r.client, model: r.model };
            })
          : genSpec
            ? [{ judgeId: genSpec.judgeId, client: genSpec.client, model: genSpec.model }]
            : []);

  const result = await runBenchmark({
    manifest,
    reposDir: values['repos-dir'],
    outDir: values['out-dir'],
    ...(values['replay-dir'] !== undefined ? { replayDir: values['replay-dir'] } : {}),
    split,
    ...(values.filter !== undefined ? { filter: values.filter } : {}),
    concurrency,
    force: values.force,
    ...(ctx.deps.signal !== undefined ? { signal: ctx.deps.signal } : {}),
    executeCase: async (spec, caseCtx) => {
      let generatorClient: LlmClient;
      let judges: readonly JudgeSpec[];
      let replay = false;
      let effectiveGenModel = generatorModel;

      if (caseCtx.replayPath) {
        replay = true;
        const entries = loadLlmRecording(caseCtx.replayPath);
        effectiveGenModel = generatorModel ?? entries[0]?.model ?? 'replay';
        const effectiveGenProvider =
          baseGeneratorClient?.provider ??
          parsedGenSpec?.provider ??
          entries[0]?.response.provider ??
          'replay';
        const replayClient = ReplayLlmClient.fromRecording(entries, {
          provider: effectiveGenProvider,
          defaultModel: effectiveGenModel,
        });
        generatorClient = replayClient;
        judges =
          ctx.deps.judges !== undefined
            ? ctx.deps.judges.map((j) => ({ ...j, client: replayClient }))
            : replayJudgeSpecs.map((j) => ({
                judgeId: j.judgeId,
                model: j.model,
                client: replayClient,
              }));
      } else {
        const sink = createJsonlRecordingSink(caseCtx.recordingPath);
        generatorClient = new RecordingLlmClient(baseGeneratorClient!, sink);
        judges = baseJudges.map((j) => ({
          ...j,
          client: new RecordingLlmClient(j.client, sink),
        }));
      }

      return runPrVerificationPipeline({
        repoRoot: caseCtx.repoPath,
        baseRef: spec.baseSha,
        headRef: spec.headSha,
        prTitle: spec.prTitle,
        ...(spec.prBody !== undefined ? { prBody: spec.prBody } : {}),
        ...(caseCtx.packageRelativeDir !== undefined
          ? { packageRelativeDir: caseCtx.packageRelativeDir }
          : {}),
        strategyMode: 'both',
        maxCandidates,
        confirmationRuns,
        generatorClient,
        ...(effectiveGenModel !== undefined ? { generatorModel: effectiveGenModel } : {}),
        judges,
        assessorConfig: {
          assessKilledCandidatesForAblation: values['assess-killed'],
        },
        ...(caseCtx.signal !== undefined ? { signal: caseCtx.signal } : {}),
        provenance: {
          toolVersion: ctx.version,
          config: {
            benchmarkCaseId: spec.id,
            maxCandidates,
            confirmationRuns,
            assessKilledCandidatesForAblation: values['assess-killed'],
          },
          replay,
          generator: {
            provider: generatorClient.provider,
            model: effectiveGenModel ?? generatorClient.defaultModel,
          },
          judges: judges.map((j) => ({
            judgeId: j.judgeId,
            provider: j.client.provider,
            model: j.model ?? j.client.defaultModel,
          })),
        },
      });
    },
  });

  if (values.out) await writeOutFile(values.out, result.summary);
  if (format === 'json') {
    ctx.io.stdout(`${JSON.stringify(result.summary, null, 2)}\n`);
  } else {
    ctx.io.stdout(
      `BenchmarkRun [${result.summary.manifestName}] selected=${result.summary.totalSelected} ok=${result.summary.succeeded} resumed=${result.summary.resumed} failed=${result.summary.failed} replay=${result.summary.replayMode}\n`,
    );
  }
  return result.summary.failed > 0 ? 1 : 0;
}

async function runAblate(args: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    options: {
      ...OUTPUT_OPTIONS,
      manifest: { type: 'string' },
      'run-dir': { type: 'string' },
      split: { type: 'string', default: 'all' },
    },
  });
  if (!values.manifest || !values['run-dir']) {
    throw new CliUsageError('--manifest and --run-dir are required for "benchmark ablate".');
  }
  const format = resolveFormat(values.format, values.json, ['text', 'markdown', 'json']);
  const manifest = await loadBenchmarkManifest(values.manifest);
  const reports = await loadBenchmarkRunReports(manifest, values['run-dir']);
  const suite = runAblationSuite(manifest, reports, { split: parseSplitOption(values.split) });

  if (values.out) {
    if (format === 'markdown') {
      const abs = path.resolve(values.out);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, renderAblationMarkdown(suite), 'utf8');
    } else {
      await writeOutFile(values.out, suite);
    }
  }

  if (format === 'json') ctx.io.stdout(`${JSON.stringify(suite, null, 2)}\n`);
  else if (format === 'markdown') ctx.io.stdout(renderAblationMarkdown(suite));
  else ctx.io.stdout(renderAblationText(suite));
  return 0;
}

async function runCalibrate(args: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    options: {
      ...OUTPUT_OPTIONS,
      manifest: { type: 'string' },
      'run-dir': { type: 'string' },
      'max-fpr': { type: 'string', default: '0.10' },
    },
  });
  if (!values.manifest || !values['run-dir']) {
    throw new CliUsageError('--manifest and --run-dir are required for "benchmark calibrate".');
  }
  const format = resolveFormat(values.format, values.json, ['text', 'markdown', 'json']);
  const maxFpr = parseUnitOption('max-fpr', values['max-fpr'], 0.1);
  const manifest = await loadBenchmarkManifest(values.manifest);
  const reports = await loadBenchmarkRunReports(manifest, values['run-dir']);
  const cal = calibrateFusion(manifest, reports, { maxFpr });

  if (values.out) {
    if (format === 'markdown') {
      const abs = path.resolve(values.out);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, renderCalibrationMarkdown(cal), 'utf8');
    } else {
      await writeOutFile(values.out, cal);
    }
  }

  if (format === 'json') ctx.io.stdout(`${JSON.stringify(cal, null, 2)}\n`);
  else if (format === 'markdown') ctx.io.stdout(renderCalibrationMarkdown(cal));
  else ctx.io.stdout(renderCalibrationText(cal));
  return 0;
}

export const benchmarkCommand: CommandDefinition = {
  summary: 'Validate, execute, ablate, and calibrate empirical PR benchmarks',
  usage: 'jittest-ts benchmark <validate|run|ablate|calibrate> [options]',
  help: `  Subcommands:
    validate   Validate manifest schema, split hygiene, and optional git/ground-truth catchability
    run        Execute benchmark resumably with keyed JSONL recordings or offline --replay-dir
    ablate     Run zero-cost offline ablation matrix (strategy, RubFake, LORO, single vs ensemble)
    calibrate  Grid-search fusion parameters on dev under --max-fpr and evaluate untouched on eval`,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    if (!sub || sub === '-h' || sub === '--help') {
      ctx.io.stdout(
        `${benchmarkCommand.summary}\n\nUsage:\n  ${benchmarkCommand.usage}\n\n${benchmarkCommand.help}\n`,
      );
      return 0;
    }
    if (sub === 'validate') return runValidate(rest, ctx);
    if (sub === 'run') return runExecute(rest, ctx);
    if (sub === 'ablate') return runAblate(rest, ctx);
    if (sub === 'calibrate') return runCalibrate(rest, ctx);
    throw new CliUsageError(
      `Unknown benchmark subcommand "${sub}". Expected validate, run, ablate, or calibrate.`,
    );
  },
};
