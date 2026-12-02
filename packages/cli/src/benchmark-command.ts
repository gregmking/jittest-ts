import crypto from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { EPHEMERAL_TEST_DIR, openSandboxSession } from '@jittest-ts/core';
import {
  calibrateFusion,
  loadBenchmarkManifest,
  loadBenchmarkRunReports,
  MINE_DEFAULTS,
  mergeMinedCases,
  mineBenchmarkCases,
  rebaseRelativeImports,
  renderAblationMarkdown,
  renderAblationText,
  renderCalibrationMarkdown,
  renderCalibrationText,
  runAblationSuite,
  runBenchmark,
  summarizeManifest,
  type BenchmarkCase,
  type BenchmarkManifest,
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
import { RUN_DEFAULTS } from './defaults.js';
import { resolveModelClients } from './models.js';
import {
  CliUsageError,
  OUTPUT_OPTIONS,
  SANDBOX_OPTIONS,
  optionalInt,
  parseEffortOption,
  parseIntOption,
  parseOpenRouterProviders,
  parseUnitOption,
  resolveFormat,
  writeOutFile,
  writeTextOutFile,
} from './options.js';
import { runPrVerificationPipeline } from './pipeline.js';
import { parseModelSpec } from './providers.js';
import { SANDBOX_HELP, createSandboxBackend, resolveSandboxSettings } from './sandbox-settings.js';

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
  if (values.help) {
    ctx.io.stdout(`${benchmarkCommand.summary}\n\n${benchmarkCommand.help}\n`);
    return 0;
  }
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
              // The test runs from <package>/__ephemeral_catch__/, so re-point its relative imports.
              candidateCode: rebaseRelativeImports(
                testCode,
                c.groundTruthTestPath,
                path.posix.join(pkgDir, EPHEMERAL_TEST_DIR),
              ),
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

const RUN_SUBCOMMAND_HELP = `Usage:
  jittest-ts benchmark run --manifest <file> --repos-dir <dir> --out-dir <dir> [options]

Options:
  --generator-model <spec>  Generator "<provider>:<model>" (required unless --replay-dir)
  --judge <spec>            Repeatable judge spec or "none" (default: generator)
  --replay-dir <dir>        Serve each case from <dir>/<case>.llm.jsonl (offline)
  --max-candidates <n>      Candidates per case (default: ${RUN_DEFAULTS.maxCandidates})
  --confirm <n>             Confirmation runs per revision (default: ${RUN_DEFAULTS.confirm})
  --concurrency <n>         Concurrent cases across distinct repos (default: ${RUN_DEFAULTS.benchmarkConcurrency})
  --llm-timeout-ms <ms>     HTTP timeout per LLM request attempt (default: ${RUN_DEFAULTS.llmTimeoutMs})
  --generator-effort <lvl>  Generator reasoning effort: low | medium | high | xhigh | max
  --judge-effort <lvl>      Reasoning effort for every judge
  --openrouter-provider <model>=<host>
                            Repeatable: pin an OpenRouter model to one host (no fallback), e.g.
                            deepseek/deepseek-v4.1-flash-1017=deepinfra/fp8
  --generation-max-tokens <n>  Output-token cap per generation call
  --repair-max-tokens <n>   Output-token cap per base-only repair call
  --judge-max-tokens <n>    Output-token cap per judge call
  --assess-killed           Record judge votes for RubFake-KILLed candidates (unbiased ablations)
  --split <dev|eval|all>    Cases to run (default: all)
  --filter <text>           Substring filter on case id/repo/label/method
  --force                   Re-run cases even when a matching checkpoint exists
  --resume-any              Resume checkpoints even if produced under a different configuration
${SANDBOX_HELP}`;

async function runExecute(args: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    options: {
      ...OUTPUT_OPTIONS,
      ...SANDBOX_OPTIONS,
      manifest: { type: 'string' },
      'repos-dir': { type: 'string' },
      'out-dir': { type: 'string' },
      'replay-dir': { type: 'string' },
      'generator-model': { type: 'string' },
      judge: { type: 'string', multiple: true },
      'max-candidates': { type: 'string' },
      'llm-timeout-ms': { type: 'string' },
      'generator-effort': { type: 'string' },
      'judge-effort': { type: 'string' },
      'openrouter-provider': { type: 'string', multiple: true },
      'generation-max-tokens': { type: 'string' },
      'repair-max-tokens': { type: 'string' },
      'judge-max-tokens': { type: 'string' },
      concurrency: { type: 'string' },
      'assess-killed': { type: 'boolean' },
      split: { type: 'string' },
      filter: { type: 'string' },
      force: { type: 'boolean' },
      'resume-any': { type: 'boolean' },
    },
  });
  if (values.help) {
    ctx.io.stdout(`${RUN_SUBCOMMAND_HELP}\n`);
    return 0;
  }
  if (!values.manifest || !values['repos-dir'] || !values['out-dir']) {
    throw new CliUsageError(
      '--manifest, --repos-dir, and --out-dir are required for "benchmark run".',
    );
  }
  const format = resolveFormat(values.format, values.json, ['text', 'json']);
  const manifest = await loadBenchmarkManifest(values.manifest);
  const split = parseSplitOption(values.split);
  const maxCandidates = parseIntOption(
    'max-candidates',
    values['max-candidates'],
    RUN_DEFAULTS.maxCandidates,
    1,
  );
  const confirmationRuns = parseIntOption('confirm', values.confirm, RUN_DEFAULTS.confirm, 0);
  const concurrency = parseIntOption(
    'concurrency',
    values.concurrency,
    RUN_DEFAULTS.benchmarkConcurrency,
    1,
  );
  const llmTimeoutMs = parseIntOption(
    'llm-timeout-ms',
    values['llm-timeout-ms'],
    RUN_DEFAULTS.llmTimeoutMs,
    1000,
  );
  const assessKilled = values['assess-killed'] ?? false;
  const generatorEffort = parseEffortOption('generator-effort', values['generator-effort']);
  const judgeEffort = parseEffortOption('judge-effort', values['judge-effort']);
  const openrouterProviders = parseOpenRouterProviders(values['openrouter-provider']);
  const tokenCaps = {
    generation: optionalInt(values['generation-max-tokens'], 'generation-max-tokens'),
    repair: optionalInt(values['repair-max-tokens'], 'repair-max-tokens'),
    judge: optionalInt(values['judge-max-tokens'], 'judge-max-tokens'),
  };
  const sandbox = resolveSandboxSettings(values, {}, ctx.io.stderr);
  const env = ctx.deps.env ?? process.env;
  const isReplay = values['replay-dir'] !== undefined;
  const generatorSpec = values['generator-model'];
  if (!generatorSpec && !ctx.deps.generatorClient && !isReplay) {
    throw new CliUsageError(
      '--generator-model <provider:model> is required unless --replay-dir is set.',
    );
  }

  // Live provider clients are built once; each case wraps them with its own recording sink.
  const live = isReplay
    ? undefined
    : resolveModelClients({
        env,
        generatorSpec,
        judgeSpecs: values.judge,
        llmTimeoutMs,
        generatorEffort,
        judgeEffort,
        openrouterProviders,
        deps: ctx.deps,
        warn: ctx.io.stderr,
      });

  const runConfig = {
    ...(generatorEffort !== undefined ? { generatorEffort } : {}),
    ...(judgeEffort !== undefined ? { judgeEffort } : {}),
    ...(openrouterProviders !== undefined ? { openrouterProviders } : {}),
    ...(tokenCaps.generation !== undefined ? { generationMaxTokens: tokenCaps.generation } : {}),
    ...(tokenCaps.repair !== undefined ? { repairMaxTokens: tokenCaps.repair } : {}),
    ...(tokenCaps.judge !== undefined ? { judgeMaxTokens: tokenCaps.judge } : {}),
    maxCandidates,
    confirmationRuns,
    assessKilledCandidatesForAblation: assessKilled,
    ...sandbox.summary,
  };
  // Everything that changes a case's report; checkpoints resume only on an exact match (V4).
  const fingerprint = (spec: BenchmarkCase): string =>
    crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          case: spec,
          runConfig,
          effort: { generator: generatorEffort ?? null, judges: judgeEffort ?? null },
          toolVersion: ctx.version,
          generator: live?.generatorLabel ?? generatorSpec ?? 'replay',
          judges: live?.judgeLabels ?? values.judge ?? [],
        }),
      )
      .digest('hex');

  const result = await runBenchmark({
    manifest,
    reposDir: values['repos-dir'],
    outDir: values['out-dir'],
    ...(values['replay-dir'] !== undefined ? { replayDir: values['replay-dir'] } : {}),
    split,
    ...(values.filter !== undefined ? { filter: values.filter } : {}),
    concurrency,
    force: values.force ?? false,
    fingerprint,
    resumeAny: values['resume-any'] ?? false,
    onStaleCheckpoint: (caseId) => {
      ctx.io.stderr(
        `Re-executing ${caseId}: its checkpoint was produced under a different configuration.\n`,
      );
    },
    ...(ctx.deps.signal !== undefined ? { signal: ctx.deps.signal } : {}),
    executeCase: async (spec, caseCtx) => {
      let models;
      if (caseCtx.replayPath) {
        const entries = loadLlmRecording(caseCtx.replayPath);
        const label = generatorSpec ? parseModelSpec(generatorSpec) : undefined;
        models = resolveModelClients({
          env,
          generatorSpec,
          judgeSpecs: values.judge,
          generatorEffort,
          judgeEffort,
          openrouterProviders,
          deps: ctx.deps.judges !== undefined ? { judges: ctx.deps.judges } : {},
          replayClient: ReplayLlmClient.fromRecording(entries, {
            provider: label?.provider ?? entries[0]?.response.provider ?? 'replay',
            defaultModel: label?.model ?? entries[0]?.model ?? 'replay',
          }),
        });
      } else {
        const sink = createJsonlRecordingSink(caseCtx.recordingPath);
        const base = live!;
        models = {
          ...base,
          generatorClient: new RecordingLlmClient(base.generatorClient, sink),
          judges: base.judges.map((j) => ({
            ...j,
            client: new RecordingLlmClient(j.client, sink),
          })),
        };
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
        cleanInstall: sandbox.cleanInstall,
        allowInstallScripts: sandbox.allowInstallScripts,
        processTimeoutMs: sandbox.timeoutMs,
        isolation: sandbox.isolation,
        backend: createSandboxBackend(sandbox),
        generatorClient: models.generatorClient,
        ...(models.generatorModel !== undefined ? { generatorModel: models.generatorModel } : {}),
        ...(tokenCaps.generation !== undefined
          ? { generationMaxOutputTokens: tokenCaps.generation }
          : {}),
        ...(tokenCaps.repair !== undefined ? { repairMaxOutputTokens: tokenCaps.repair } : {}),
        judges: models.judges.map((j) => ({
          ...j,
          ...(tokenCaps.judge !== undefined ? { maxOutputTokens: tokenCaps.judge } : {}),
        })),
        assessorConfig: { assessKilledCandidatesForAblation: assessKilled },
        ...(caseCtx.signal !== undefined ? { signal: caseCtx.signal } : {}),
        provenance: {
          toolVersion: ctx.version,
          config: { benchmarkCaseId: spec.id, ...runConfig },
          replay: caseCtx.replayPath !== undefined,
          generator: models.generatorLabel,
          judges: models.judgeLabels,
        },
      });
    },
  });

  if (values.out) await writeOutFile(values.out, result.summary);
  if (format === 'json') {
    ctx.io.stdout(`${JSON.stringify(result.summary, null, 2)}\n`);
  } else {
    ctx.io.stdout(
      `BenchmarkRun [${result.summary.manifestName}] selected=${result.summary.totalSelected} ok=${result.summary.succeeded} resumed=${result.summary.resumed} failed=${result.summary.failed} replay=${result.summary.replayMode}${result.summary.mixedConfig ? ' MIXED-CONFIG' : ''}\n`,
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
  if (values.help) {
    ctx.io.stdout(`${benchmarkCommand.summary}\n\n${benchmarkCommand.help}\n`);
    return 0;
  }
  if (!values.manifest || !values['run-dir']) {
    throw new CliUsageError('--manifest and --run-dir are required for "benchmark ablate".');
  }
  const format = resolveFormat(values.format, values.json, ['text', 'markdown', 'json']);
  const manifest = await loadBenchmarkManifest(values.manifest);
  const reports = await loadBenchmarkRunReports(manifest, values['run-dir']);
  const suite = runAblationSuite(manifest, reports, { split: parseSplitOption(values.split) });

  if (values.out) {
    if (format === 'markdown') {
      await writeTextOutFile(values.out, renderAblationMarkdown(suite));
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
  if (values.help) {
    ctx.io.stdout(`${benchmarkCommand.summary}\n\n${benchmarkCommand.help}\n`);
    return 0;
  }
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
      await writeTextOutFile(values.out, renderCalibrationMarkdown(cal));
    } else {
      await writeOutFile(values.out, cal);
    }
  }

  if (format === 'json') ctx.io.stdout(`${JSON.stringify(cal, null, 2)}\n`);
  else if (format === 'markdown') ctx.io.stdout(renderCalibrationMarkdown(cal));
  else ctx.io.stdout(renderCalibrationText(cal));
  return 0;
}

const MINE_SUBCOMMAND_HELP = `Usage:
  jittest-ts benchmark mine --repo <clone> --repo-id <id> --repo-url <url> --since <date> --out <manifest.json> [options]

Proposes draft cases from a clone's first-parent history after --since (post-cutoff guard):
fix commits with a same-package test become reverted_fix_proxy positives; refactor/feature
commits become clean negatives. Output is a draft: run "benchmark validate --repos-dir <dir>
--verify-ground-truth" and curate before running.

Options:
  --repo <dir>              Local clone to mine (required)
  --repo-id <id>            Manifest repo id; also the clone's folder name under --repos-dir (required)
  --repo-url <url>          Clone URL recorded in the manifest (required)
  --since <date>            Earliest commit date, ISO 8601 (required)
  --until <date>            Latest commit date
  --ref <ref>               History to mine (default: HEAD)
  --append-to <manifest>    Merge into this manifest (skips existing ids and commit pairs)
  --name <name>             Manifest name when starting a new one
  --max-positives <n>       Positive cases to keep (default: ${MINE_DEFAULTS.maxPositives})
  --max-negatives <n>       Negative cases to keep (default: ${MINE_DEFAULTS.maxNegatives})
  --bugfix-negatives <n>    Fix commits reserved as forward intentional_bugfix negatives (default: 0)
  --eval-fraction <0..1>    Share assigned to the eval split (default: ${MINE_DEFAULTS.evalFraction})
  --title-mode <mode>       neutral (label-blind, default) | upstream (real subjects; leaks labels)
  --max-source-files <n>    Skip commits changing more source files (default: ${MINE_DEFAULTS.maxSourceFiles})
  --max-changed-lines <n>   Skip commits changing more source lines (default: ${MINE_DEFAULTS.maxChangedLines})
  --out <file>              Write the merged manifest here (required)
  --json                    Print the mining summary as JSON`;

async function runMine(args: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    options: {
      ...OUTPUT_OPTIONS,
      repo: { type: 'string' },
      'repo-id': { type: 'string' },
      'repo-url': { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      ref: { type: 'string' },
      'append-to': { type: 'string' },
      name: { type: 'string' },
      'max-positives': { type: 'string' },
      'max-negatives': { type: 'string' },
      'bugfix-negatives': { type: 'string' },
      'eval-fraction': { type: 'string' },
      'title-mode': { type: 'string' },
      'max-source-files': { type: 'string' },
      'max-changed-lines': { type: 'string' },
    },
  });
  if (values.help) {
    ctx.io.stdout(`${MINE_SUBCOMMAND_HELP}\n`);
    return 0;
  }
  for (const flag of ['repo', 'repo-id', 'repo-url', 'since', 'out'] as const) {
    if (!values[flag]) {
      throw new CliUsageError(`--${flag} is required for "benchmark mine".`);
    }
  }
  if (Number.isNaN(Date.parse(values.since!))) {
    throw new CliUsageError(`invalid --since "${values.since!}". Expected an ISO 8601 date.`);
  }
  const titleMode = values['title-mode'] ?? MINE_DEFAULTS.titleMode;
  if (titleMode !== 'neutral' && titleMode !== 'upstream') {
    throw new CliUsageError(`invalid --title-mode "${titleMode}". Expected neutral or upstream.`);
  }
  if (titleMode === 'upstream') {
    ctx.io.stderr(
      'Warning: --title-mode upstream uses real commit subjects, which reveal the label (fix vs. refactor).\n',
    );
  }
  const format = resolveFormat(values.format, values.json, ['text', 'json']);
  const existing: BenchmarkManifest | undefined = values['append-to']
    ? await loadBenchmarkManifest(values['append-to'])
    : undefined;

  const mined = await mineBenchmarkCases({
    repoPath: path.resolve(values.repo!),
    repo: { id: values['repo-id']!, url: values['repo-url']! },
    since: values.since!,
    until: values.until,
    ref: values.ref,
    maxPositives: parseIntOption(
      'max-positives',
      values['max-positives'],
      MINE_DEFAULTS.maxPositives,
      0,
    ),
    maxNegatives: parseIntOption(
      'max-negatives',
      values['max-negatives'],
      MINE_DEFAULTS.maxNegatives,
      0,
    ),
    bugfixNegatives: parseIntOption('bugfix-negatives', values['bugfix-negatives'], 0, 0),
    evalFraction: parseUnitOption(
      'eval-fraction',
      values['eval-fraction'],
      MINE_DEFAULTS.evalFraction,
    ),
    titleMode,
    maxSourceFiles: parseIntOption(
      'max-source-files',
      values['max-source-files'],
      MINE_DEFAULTS.maxSourceFiles,
      1,
    ),
    maxChangedLines: parseIntOption(
      'max-changed-lines',
      values['max-changed-lines'],
      MINE_DEFAULTS.maxChangedLines,
      1,
    ),
  });
  if (mined.cases.length === 0 && existing === undefined) {
    ctx.io.stderr(
      `No cases mined from ${mined.scanned} commit(s) since ${values.since!}; nothing written.\n`,
    );
    return 1;
  }
  const merged = mergeMinedCases(existing, mined, values.name);
  await writeOutFile(values.out!, merged.manifest);

  const positives = mined.cases.filter((c) => c.label === 'bug_introducing').length;
  const payload = {
    repoId: mined.repo.id,
    scanned: mined.scanned,
    mined: mined.cases.length,
    positives,
    negatives: mined.cases.length - positives,
    added: merged.added,
    duplicates: merged.duplicates,
    skipped: mined.skipped,
    out: path.resolve(values.out!),
  };
  if (format === 'json') {
    ctx.io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const reasons = new Map<string, number>();
    for (const s of mined.skipped) reasons.set(s.reason, (reasons.get(s.reason) ?? 0) + 1);
    const lines = [
      `Mined [${mined.repo.id}] — ${mined.scanned} commit(s) scanned since ${values.since!}`,
      `  Cases    : ${mined.cases.length} (positives=${positives}, negatives=${mined.cases.length - positives}); added ${merged.added}`,
      ...(merged.duplicates.length > 0
        ? [`  Skipped  : ${merged.duplicates.length} already in manifest`]
        : []),
      ...[...reasons.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([reason, n]) => `  Excluded : ${n} × ${reason}`),
      `  Wrote    : ${payload.out}`,
      `  Next     : benchmark validate --manifest ${values.out!} --repos-dir <dir> --verify-ground-truth`,
    ];
    ctx.io.stdout(`${lines.join('\n')}\n`);
  }
  return 0;
}

export const benchmarkCommand: CommandDefinition = {
  summary: 'Mine, validate, execute, ablate, and calibrate empirical PR benchmarks',
  usage: 'jittest-ts benchmark <mine|validate|run|ablate|calibrate> [options]',
  help: `  Subcommands:
    mine       Propose draft post-cutoff cases from a clone's history (label-blind titles)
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
    if (sub === 'mine') return runMine(rest, ctx);
    if (sub === 'validate') return runValidate(rest, ctx);
    if (sub === 'run') return runExecute(rest, ctx);
    if (sub === 'ablate') return runAblate(rest, ctx);
    if (sub === 'calibrate') return runCalibrate(rest, ctx);
    throw new CliUsageError(
      `Unknown benchmark subcommand "${sub}". Expected mine, validate, run, ablate, or calibrate.`,
    );
  },
};
