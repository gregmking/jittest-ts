import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CandidateVerificationReceiptSchema,
  DiffContextBundleSchema,
  EPHEMERAL_TEST_DIR,
  PrVerificationReportSchema,
  openSandboxSession,
  stripModuleExtension,
  toPosix,
  type DiffContextBundle,
  type LlmClient,
  type SandboxBackend,
  type SandboxIsolation,
} from '@jittest-ts/core';
import type { JudgeSpec } from '@jittest-ts/assessor';
import { extractDiffContext, resolveCommitSha } from '@jittest-ts/diff-context';
import { isGenerationStrategyMode } from '@jittest-ts/generators';
import {
  RecordingLlmClient,
  ReplayLlmClient,
  createJsonlRecordingSink,
  loadLlmRecording,
} from '@jittest-ts/llm';
import {
  renderContextSummary,
  renderReceiptSummary,
  renderReportHtml,
  renderReportMarkdown,
  renderReportText,
  renderRubFakeSummary,
} from '@jittest-ts/report';
import {
  analyzeCandidateAst,
  evaluateRubFake,
  validateRubFakeConfig,
  type RubFakeConfig,
} from '@jittest-ts/rubfake';
import {
  DockerSandboxBackend,
  LocalWorktreeBackend,
  verifyCandidate,
} from '@jittest-ts/sandbox-runner';
import { loadJittestConfig, readGitHubPullRequestEvent, type JittestConfig } from './config.js';
import {
  appendGitHubStepSummary,
  upsertGitHubPrComment,
  type CommentMode,
} from './github-comment.js';
import {
  CliUsageError,
  OUTPUT_OPTIONS,
  REVISION_OPTIONS,
  SANDBOX_OPTIONS,
  parseIntOption,
  parseUnitOption,
  resolveFormat,
  writeOutFile,
  type OutputFormat,
} from './options.js';
import { runPrVerificationPipeline } from './pipeline.js';
import { createLlmClientFromSpec, parseModelSpec } from './providers.js';
import { benchmarkCommand } from './benchmark-command.js';
import { openUrlInBrowser, startReceiptViewerServer } from './viewer.js';

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

export interface CliDeps {
  generatorClient?: LlmClient;
  generatorModel?: string;
  judges?: readonly JudgeSpec[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface CommandContext {
  io: CliIo;
  deps: CliDeps;
  version: string;
}

export interface CommandDefinition {
  summary: string;
  usage: string;
  /** Command-specific option help lines. */
  help: string;
  run(args: readonly string[], ctx: CommandContext): Promise<number>;
}

function emit(
  ctx: CommandContext,
  format: OutputFormat,
  payload: unknown,
  render: Partial<Record<OutputFormat, () => string>>,
): void {
  if (format === 'json') {
    ctx.io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const renderer = render[format] ?? render.text;
  ctx.io.stdout(renderer ? renderer() : `${JSON.stringify(payload, null, 2)}\n`);
}

function isolationFrom(
  strictFs: boolean | undefined,
  network: SandboxIsolation['network'] | undefined,
) {
  return {
    ...(strictFs ? { fsWrite: 'ephemeral-only' as const } : {}),
    ...(network !== undefined ? { network } : {}),
  };
}

function isNetworkMode(value: string): value is SandboxIsolation['network'] {
  return value === 'loopback-only' || value === 'none';
}

type SandboxMode = 'local' | 'docker';

function parseSandboxMode(raw: string | undefined, fallback: SandboxMode = 'local'): SandboxMode {
  const mode = raw ?? fallback;
  if (mode === 'local' || mode === 'docker') return mode;
  throw new CliUsageError(`invalid --sandbox "${mode}". Expected local or docker.`);
}

function isCommentMode(value: string): value is CommentMode {
  return value === 'sticky' || value === 'new' || value === 'none';
}

function createSandboxBackend(
  mode: SandboxMode,
  dockerOpts: {
    image?: string;
    memory?: string;
    cpus?: string;
    pidsLimit?: number;
  },
): SandboxBackend {
  if (mode === 'local') return new LocalWorktreeBackend();
  return new DockerSandboxBackend({
    ...(dockerOpts.image !== undefined ? { image: dockerOpts.image } : {}),
    ...(dockerOpts.memory !== undefined ? { memory: dockerOpts.memory } : {}),
    ...(dockerOpts.cpus !== undefined ? { cpus: dockerOpts.cpus } : {}),
    ...(dockerOpts.pidsLimit !== undefined ? { pidsLimit: dockerOpts.pidsLimit } : {}),
  });
}

const requireRevisions = (
  base: string | undefined,
  head: string | undefined,
  command: string,
): { base: string; head: string } => {
  if (!base || !head) throw new CliUsageError(`--base and --head are required for ${command}.`);
  return { base, head };
};

// ---------------------------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------------------------

const RUN_OPTIONS = {
  ...REVISION_OPTIONS,
  ...SANDBOX_OPTIONS,
  ...OUTPUT_OPTIONS,
  config: { type: 'string' },
  'github-event': { type: 'string' },
  'pr-title': { type: 'string' },
  'pr-body': { type: 'string' },
  'pr-body-file': { type: 'string' },
  'generator-model': { type: 'string' },
  judge: { type: 'string', multiple: true },
  strategy: { type: 'string' },
  'max-candidates': { type: 'string' },
  'max-base-repairs': { type: 'string' },
  'max-surfaced': { type: 'string' },
  'surface-threshold': { type: 'string' },
  'rubfake-weight': { type: 'string' },
  'llm-timeout-ms': { type: 'string' },
  'llm-concurrency': { type: 'string' },
  network: { type: 'string' },
  record: { type: 'string' },
  replay: { type: 'string' },
  'html-out': { type: 'string' },
  'post-comment': { type: 'boolean' },
  'comment-mode': { type: 'string' },
} as const;

interface ResolvedModels {
  generatorClient: LlmClient;
  generatorModel: string | undefined;
  generatorLabel: { provider: string; model: string };
  judges: JudgeSpec[];
  judgeLabels: { judgeId: string; provider: string; model: string }[];
}

function resolveModels(
  ctx: CommandContext,
  config: JittestConfig,
  generatorSpecFlag: string | undefined,
  judgeFlags: readonly string[] | undefined,
  llmTimeoutMs: number,
  record: string | undefined,
  replay: string | undefined,
): ResolvedModels {
  const env = ctx.deps.env ?? process.env;
  const generatorSpec = generatorSpecFlag ?? config.generatorModel;
  const judgeSpecs = judgeFlags ?? config.judges;
  const replayClient = replay
    ? ReplayLlmClient.fromRecording(loadLlmRecording(path.resolve(replay)))
    : undefined;
  const sink = record ? createJsonlRecordingSink(path.resolve(record)) : undefined;
  const wrap = (client: LlmClient): LlmClient =>
    replayClient ?? (sink ? new RecordingLlmClient(client, sink) : client);

  let generatorClient: LlmClient;
  let generatorModel = ctx.deps.generatorModel;
  let generatorLabel: { provider: string; model: string };
  if (ctx.deps.generatorClient) {
    generatorClient = wrap(ctx.deps.generatorClient);
    generatorLabel = {
      provider: ctx.deps.generatorClient.provider,
      model: generatorModel ?? ctx.deps.generatorClient.defaultModel,
    };
  } else {
    if (!generatorSpec) {
      throw new CliUsageError(
        '--generator-model <provider:model> is required for run (e.g. openai:gpt-5).',
      );
    }
    generatorLabel = parseModelSpec(generatorSpec);
    generatorModel = generatorLabel.model;
    generatorClient =
      replayClient ??
      wrap(createLlmClientFromSpec(generatorSpec, env, { defaultTimeoutMs: llmTimeoutMs }).client);
  }

  const judgeFromSpec = (spec: string): JudgeSpec => {
    const label = parseModelSpec(spec);
    const client =
      replayClient ??
      wrap(createLlmClientFromSpec(spec, env, { defaultTimeoutMs: llmTimeoutMs }).client);
    return { judgeId: `${label.provider}:${label.model}`, client, model: label.model };
  };

  let judges: JudgeSpec[];
  if (ctx.deps.judges !== undefined) {
    judges = ctx.deps.judges.map((j) => ({ ...j, client: wrap(j.client) }));
  } else if (judgeSpecs?.length === 1 && judgeSpecs[0]?.toLowerCase() === 'none') {
    judges = [];
  } else if (judgeSpecs && judgeSpecs.length > 0) {
    judges = judgeSpecs.map(judgeFromSpec);
  } else if (generatorSpec && !ctx.deps.generatorClient) {
    ctx.io.stderr(
      'Warning: no --judge given; the generator model also judges its own candidates (self-preference risk).\n',
    );
    judges = [judgeFromSpec(generatorSpec)];
  } else {
    judges = [];
  }

  const judgeLabels =
    (ctx.deps.judges ?? []).length > 0
      ? (ctx.deps.judges ?? []).map((j) => ({
          judgeId: j.judgeId,
          provider: j.client.provider,
          model: j.model ?? j.client.defaultModel,
        }))
      : judges.map((j) => ({ judgeId: j.judgeId, ...parseModelSpec(j.judgeId) }));

  return { generatorClient, generatorModel, generatorLabel, judges, judgeLabels };
}

const runCommand: CommandDefinition = {
  summary: 'Run the full 5-stage Catching JiTTests pipeline and emit a PrVerificationReport',
  usage:
    'jittest-ts run --repo <path> --base <ref> --head <ref> --generator-model <provider:model> [options]',
  help: `  --config <file>           Config file (default: jittest.config.json committed at --base)
  --github-event <file>     Read PR title/body/base/head from a GitHub Actions event payload
  --pr-title <text>         PR title metadata
  --pr-body <text>          PR description metadata (or --pr-body-file <file>)
  --generator-model <spec>  Generator model "<provider>:<model>" (openai|anthropic|gemini|openrouter|ollama)
  --judge <spec>            Repeatable judge model "<provider>:<model>" or "none" (default: generator)
  --strategy <mode>         dodgy-diff | intent-aware | both (default: both)
  --max-candidates <n>      Max candidates generated per PR (default: 6)
  --max-base-repairs <n>    Max base-only compile repair attempts (default: 1)
  --max-surfaced <n>        Max surfaced catches per PR (default: 3)
  --surface-threshold <f>   Score threshold in [0,1] for SURFACE_CATCH (default: 0.70)
  --rubfake-weight <f>      RubFake prior weight alpha in [0,1] (default: 0.25)
  --package <relDir>        Run all candidates in this package (default: route per owning package)
  --confirm <n>             Additional confirmation runs per revision (default: 2)
  --sandbox <mode>          local (default) | docker (containerized untrusted-PR sandbox)
  --docker-image <image>    Container image for --sandbox docker (default: node:22-bookworm-slim)
  --docker-memory <limit>   Docker memory cap (default: 2g)
  --docker-cpus <n>         Docker CPU cap (default: 2)
  --docker-pids-limit <n>   Docker PIDs cap (default: 256)
  --clean-install           Force frozen dependency install instead of linking node_modules
  --allow-install-scripts   Allow package-manager install scripts inside Docker (default: false)
  --strict-fs               Restrict test-worker writes to the candidate's ephemeral directory
  --network <mode>          loopback-only (default for local) | none (default for docker)
  --timeout-ms <ms>         Hard outer Vitest process timeout per run (default: 30000)
  --llm-timeout-ms <ms>     HTTP timeout per LLM request attempt (default: 180000)
  --llm-concurrency <n>     Max concurrent judge LLM calls (default: 4)
  --record <file>           Append every LLM completion to a JSONL recording
  --replay <file>           Serve LLM completions from a JSONL recording (no network)
  --html-out <file>         Write a self-contained offline HTML execution receipt report
  --post-comment            Post/update PR comment via GitHub API (requires GITHUB_TOKEN + --github-event)
  --comment-mode <mode>     sticky (default) | new | none
  --format <fmt>            text (default) | json | markdown | html
  --fail-on-catch           Exit with code 2 when any catch is surfaced`,
  async run(args, ctx) {
    const { values } = parseArgs({ args: [...args], options: RUN_OPTIONS, strict: true });
    if (values.help) return printCommandHelp(ctx, 'run');

    const event = values['github-event']
      ? await readGitHubPullRequestEvent(values['github-event'])
      : undefined;
    const { base, head } = requireRevisions(
      values.base ?? event?.baseSha,
      values.head ?? event?.headSha,
      'run',
    );
    const repoRoot = path.resolve(values.repo ?? '.');
    const { config, source: configSource } = await loadJittestConfig(repoRoot, values.config, base);
    if (configSource) ctx.io.stderr(`Using config ${configSource}\n`);

    if (values.record && values.replay)
      throw new CliUsageError('--record and --replay are mutually exclusive.');
    const strategy = values.strategy ?? config.strategy ?? 'both';
    if (!isGenerationStrategyMode(strategy)) {
      throw new CliUsageError(
        `invalid --strategy "${strategy}". Expected dodgy-diff, intent-aware, or both.`,
      );
    }
    const sandboxMode = parseSandboxMode(values.sandbox ?? config.sandbox, 'local');
    const defaultNetwork = sandboxMode === 'docker' ? 'none' : 'loopback-only';
    const network: string = values.network ?? config.network ?? defaultNetwork;
    if (!isNetworkMode(network)) {
      throw new CliUsageError(`invalid --network "${network}". Expected loopback-only or none.`);
    }
    const commentModeRaw = values['comment-mode'] ?? 'sticky';
    if (!isCommentMode(commentModeRaw)) {
      throw new CliUsageError(
        `invalid --comment-mode "${commentModeRaw}". Expected sticky, new, or none.`,
      );
    }
    const rubFakeConfig: RubFakeConfig | undefined = config.rubfake
      ? {
          ...(config.rubfake.weights !== undefined ? { weights: config.rubfake.weights } : {}),
          ...(config.rubfake.disabledRules !== undefined
            ? { disabledRules: config.rubfake.disabledRules }
            : {}),
        }
      : undefined;
    if (rubFakeConfig) validateRubFakeConfig(rubFakeConfig);

    const dockerPidsLimit =
      values['docker-pids-limit'] !== undefined || config.dockerPidsLimit !== undefined
        ? parseIntOption(
            'docker-pids-limit',
            values['docker-pids-limit'],
            config.dockerPidsLimit ?? 256,
            32,
          )
        : undefined;
    const dockerImage = values['docker-image'] ?? config.dockerImage;
    const dockerMemory = values['docker-memory'] ?? config.dockerMemory;
    const dockerCpus = values['docker-cpus'] ?? config.dockerCpus;

    const settings = {
      strategy,
      sandbox: sandboxMode,
      ...(sandboxMode === 'docker' && dockerImage !== undefined ? { dockerImage } : {}),
      maxCandidates: parseIntOption(
        'max-candidates',
        values['max-candidates'],
        config.maxCandidates ?? 6,
        1,
      ),
      maxBaseRepairs: parseIntOption(
        'max-base-repairs',
        values['max-base-repairs'],
        config.maxBaseRepairs ?? 1,
        0,
      ),
      maxSurfaced: parseIntOption(
        'max-surfaced',
        values['max-surfaced'],
        config.maxSurfaced ?? 3,
        0,
      ),
      confirm: parseIntOption('confirm', values.confirm, config.confirm ?? 2, 0),
      timeoutMs: parseIntOption(
        'timeout-ms',
        values['timeout-ms'],
        config.timeoutMs ?? 30_000,
        1000,
      ),
      llmTimeoutMs: parseIntOption(
        'llm-timeout-ms',
        values['llm-timeout-ms'],
        config.llmTimeoutMs ?? 180_000,
        1000,
      ),
      llmConcurrency: parseIntOption(
        'llm-concurrency',
        values['llm-concurrency'],
        config.llmConcurrency ?? 4,
        1,
      ),
      surfaceThreshold: parseUnitOption(
        'surface-threshold',
        values['surface-threshold'],
        config.surfaceThreshold ?? 0.7,
      ),
      rubfakeWeight: parseUnitOption(
        'rubfake-weight',
        values['rubfake-weight'],
        config.rubfakeWeight ?? 0.25,
      ),
      cleanInstall: values['clean-install'] ?? config.cleanInstall ?? false,
      allowInstallScripts: values['allow-install-scripts'] ?? config.allowInstallScripts ?? false,
      strictFs: values['strict-fs'] ?? config.strictFs ?? (sandboxMode === 'docker' ? true : false),
      network,
    };
    const format = resolveFormat(values.format, values.json, ['text', 'json', 'markdown', 'html']);

    const prBody = values['pr-body-file']
      ? await fs.readFile(path.resolve(values['pr-body-file']), 'utf8')
      : (values['pr-body'] ?? event?.body);
    const prTitle = values['pr-title'] ?? event?.title;

    const models = resolveModels(
      ctx,
      config,
      values['generator-model'],
      values.judge,
      settings.llmTimeoutMs,
      values.record,
      values.replay,
    );
    const backend = createSandboxBackend(sandboxMode, {
      ...(dockerImage !== undefined ? { image: dockerImage } : {}),
      ...(dockerMemory !== undefined ? { memory: dockerMemory } : {}),
      ...(dockerCpus !== undefined ? { cpus: dockerCpus } : {}),
      ...(dockerPidsLimit !== undefined ? { pidsLimit: dockerPidsLimit } : {}),
    });

    const report = await runPrVerificationPipeline({
      repoRoot,
      baseRef: base,
      headRef: head,
      ...(values.package !== undefined ? { packageRelativeDir: values.package } : {}),
      ...(prTitle !== undefined ? { prTitle } : {}),
      ...(prBody !== undefined ? { prBody } : {}),
      strategyMode: strategy,
      maxCandidates: settings.maxCandidates,
      maxBaseRepairAttempts: settings.maxBaseRepairs,
      confirmationRuns: settings.confirm,
      cleanInstall: settings.cleanInstall,
      allowInstallScripts: settings.allowInstallScripts,
      processTimeoutMs: settings.timeoutMs,
      isolation: isolationFrom(settings.strictFs, settings.network),
      backend,
      generatorClient: models.generatorClient,
      ...(models.generatorModel !== undefined ? { generatorModel: models.generatorModel } : {}),
      ...(config.generationMaxTokens !== undefined
        ? { generationMaxOutputTokens: config.generationMaxTokens }
        : {}),
      ...(config.repairMaxTokens !== undefined
        ? { repairMaxOutputTokens: config.repairMaxTokens }
        : {}),
      judges: models.judges.map((j) => ({
        ...j,
        ...(config.judgeMaxTokens !== undefined ? { maxOutputTokens: config.judgeMaxTokens } : {}),
      })),
      assessorConfig: {
        maxSurfacedPerPr: settings.maxSurfaced,
        surfaceThreshold: settings.surfaceThreshold,
        rubFakeWeight: settings.rubfakeWeight,
        llmConcurrency: settings.llmConcurrency,
        ...(config.borderlineThreshold !== undefined
          ? { borderlineThreshold: config.borderlineThreshold }
          : {}),
        ...(config.allowRubFakeOnlySurfacing !== undefined
          ? { allowRubFakeOnlySurfacing: config.allowRubFakeOnlySurfacing }
          : {}),
      },
      ...(rubFakeConfig !== undefined ? { rubFakeConfig } : {}),
      ...(ctx.deps.signal !== undefined ? { signal: ctx.deps.signal } : {}),
      provenance: {
        toolVersion: ctx.version,
        config: {
          ...settings,
          ...(config.rubfake !== undefined ? { rubfake: config.rubfake } : {}),
        },
        replay: values.replay !== undefined,
        generator: models.generatorLabel,
        judges: models.judgeLabels,
      },
    });

    if (values.out) await writeOutFile(values.out, report);
    if (values['html-out']) {
      const htmlPath = path.resolve(values['html-out']);
      await fs.mkdir(path.dirname(htmlPath), { recursive: true });
      await fs.writeFile(htmlPath, renderReportHtml(report), 'utf8');
    }

    const env = ctx.deps.env ?? process.env;
    if (env.GITHUB_STEP_SUMMARY) {
      await appendGitHubStepSummary(env.GITHUB_STEP_SUMMARY, renderReportMarkdown(report));
    }
    if (values['post-comment'] && commentModeRaw !== 'none') {
      const token = env.GITHUB_TOKEN;
      const repoSlug = event?.repository ?? env.GITHUB_REPOSITORY;
      const prNum = event?.number;
      if (!token || !repoSlug || prNum === undefined) {
        throw new CliUsageError(
          '--post-comment requires GITHUB_TOKEN, repository slug, and a PR number (via --github-event).',
        );
      }
      const res = await upsertGitHubPrComment({
        repository: repoSlug,
        prNumber: prNum,
        body: renderReportMarkdown(report, { stickyMarker: commentModeRaw === 'sticky' }),
        token,
        mode: commentModeRaw,
        ...(env.GITHUB_API_URL ? { apiBaseUrl: env.GITHUB_API_URL } : {}),
      });
      ctx.io.stderr(`GitHub PR comment ${res.action}${res.htmlUrl ? `: ${res.htmlUrl}` : ''}\n`);
    }

    emit(ctx, format, report, {
      text: () => renderReportText(report),
      markdown: () => renderReportMarkdown(report),
      html: () => renderReportHtml(report),
    });
    return values['fail-on-catch'] && report.surfacedCatches.length > 0 ? 2 : 0;
  },
};

// ---------------------------------------------------------------------------------------------
// extract-context
// ---------------------------------------------------------------------------------------------

const extractContextCommand: CommandDefinition = {
  summary: 'Extract a DiffContextBundle (hunks, TS symbols, types, tests)',
  usage: 'jittest-ts extract-context --repo <path> --base <ref> --head <ref> [options]',
  help: `  --pr-title <text>      Optional PR title metadata
  --pr-body <text>       Optional PR description metadata
  --format <fmt>         text (default) | json`,
  async run(args, ctx) {
    const { values } = parseArgs({
      args: [...args],
      strict: true,
      options: {
        ...REVISION_OPTIONS,
        ...OUTPUT_OPTIONS,
        'pr-title': { type: 'string' },
        'pr-body': { type: 'string' },
      },
    });
    if (values.help) return printCommandHelp(ctx, 'extract-context');
    const { base, head } = requireRevisions(values.base, values.head, 'extract-context');
    const format = resolveFormat(values.format, values.json, ['text', 'json']);

    const bundle = await extractDiffContext({
      repoRoot: path.resolve(values.repo ?? '.'),
      baseRef: base,
      headRef: head,
      ...(values['pr-title'] !== undefined ? { prTitle: values['pr-title'] } : {}),
      ...(values['pr-body'] !== undefined ? { prBody: values['pr-body'] } : {}),
    });
    if (values.out) await writeOutFile(values.out, bundle);
    emit(ctx, format, bundle, { text: () => renderContextSummary(bundle) });
    return 0;
  },
};

// ---------------------------------------------------------------------------------------------
// verify-candidate
// ---------------------------------------------------------------------------------------------

/**
 * Infers which owning package a candidate belongs to when `--package` is omitted.
 * Single-package diffs are unambiguous. Otherwise the candidate's imports decide: a relative
 * specifier must resolve (from `<package>/__ephemeral_catch__/`) to a changed source module of
 * that package, or a bare specifier must name the package. Ambiguity is a usage error.
 */
export function inferCandidatePackage(bundle: DiffContextBundle, candidateCode: string): string {
  const packages = bundle.owningPackages;
  if (packages.length <= 1) return packages[0]?.relativeRootDir ?? '';

  const specifiers = analyzeCandidateAst(candidateCode).imports.map((i) => i.specifier);
  const changedModules = bundle.changedFiles
    .filter((f) => f.category === 'source')
    .map((f) => stripModuleExtension(toPosix(f.path)));

  const scored = packages.map((pkg) => {
    const dir = pkg.relativeRootDir;
    let score = 0;
    for (const spec of specifiers) {
      if (spec.startsWith('.')) {
        const resolved = path.posix.normalize(
          path.posix.join(dir || '.', EPHEMERAL_TEST_DIR, stripModuleExtension(toPosix(spec))),
        );
        if (changedModules.some((m) => m === resolved || m === `${resolved}/index`)) score++;
      } else if (pkg.name && (spec === pkg.name || spec.startsWith(`${pkg.name}/`))) {
        score++;
      }
    }
    return { dir, score };
  });

  const best = Math.max(...scored.map((s) => s.score));
  const winners = scored.filter((s) => s.score === best);
  if (best > 0 && winners.length === 1) return winners[0]!.dir;
  throw new CliUsageError(
    `Cannot infer the candidate's package from its imports (diff spans: ${packages
      .map((p) => p.relativeRootDir || '.')
      .join(', ')}). Pass --package <relDir>.`,
  );
}

const verifyCandidateCommand: CommandDefinition = {
  summary: 'Execute a candidate catching test on base vs head and emit a receipt',
  usage:
    'jittest-ts verify-candidate --repo <path> --base <ref> --head <ref> --candidate <file> [options]',
  help: `  --candidate <file>     Path to candidate catching test file (.test.ts)
  --package <relDir>     Owning package directory (default: inferred from the candidate's imports)
  --id <name>            Candidate identifier (default: candidate filename stem)
  --confirm <n>          Additional confirmation runs after initial catch (default: 2)
  --clean-install        Force frozen dependency install instead of linking node_modules
  --strict-fs            Restrict test-worker writes to the candidate's ephemeral directory
  --timeout-ms <ms>      Hard outer process timeout per run in ms (default: 30000)
  --fail-on-catch        Exit with code 2 when verdict is VERIFIED_WEAK_CATCH
  --format <fmt>         text (default) | json`,
  async run(args, ctx) {
    const { values } = parseArgs({
      args: [...args],
      strict: true,
      options: {
        ...REVISION_OPTIONS,
        ...SANDBOX_OPTIONS,
        ...OUTPUT_OPTIONS,
        candidate: { type: 'string' },
        id: { type: 'string' },
      },
    });
    if (values.help) return printCommandHelp(ctx, 'verify-candidate');
    if (!values.base || !values.head || !values.candidate) {
      throw new CliUsageError('--base, --head, and --candidate are required for verify-candidate.');
    }
    const confirmationRuns = parseIntOption('confirm', values.confirm, 2, 0);
    const processTimeoutMs = parseIntOption('timeout-ms', values['timeout-ms'], 30_000, 1000);
    const format = resolveFormat(values.format, values.json, ['text', 'json']);

    const repoRoot = path.resolve(values.repo ?? '.');
    const candidatePath = path.resolve(values.candidate);
    const [baseSha, headSha, candidateCode] = await Promise.all([
      resolveCommitSha(repoRoot, values.base),
      resolveCommitSha(repoRoot, values.head),
      fs.readFile(candidatePath, 'utf8'),
    ]);
    const packageRelativeDir =
      values.package ??
      inferCandidatePackage(
        await extractDiffContext({ repoRoot, baseRef: baseSha, headRef: headSha }),
        candidateCode,
      );
    const candidateId =
      values.id ?? path.basename(candidatePath).replace(/\.test\.[cm]?[jt]sx?$/, '');

    const sandboxMode = parseSandboxMode(values.sandbox, 'local');
    const dockerPidsLimit =
      values['docker-pids-limit'] !== undefined
        ? parseIntOption('docker-pids-limit', values['docker-pids-limit'], 256, 32)
        : undefined;
    const backend = createSandboxBackend(sandboxMode, {
      ...(values['docker-image'] !== undefined ? { image: values['docker-image'] } : {}),
      ...(values['docker-memory'] !== undefined ? { memory: values['docker-memory'] } : {}),
      ...(values['docker-cpus'] !== undefined ? { cpus: values['docker-cpus'] } : {}),
      ...(dockerPidsLimit !== undefined ? { pidsLimit: dockerPidsLimit } : {}),
    });

    await using session = await openSandboxSession(backend, {
      repoRoot,
      baseSha,
      headSha,
      packageRelativeDir,
      cleanInstall: values['clean-install'] ?? false,
      allowInstallScripts: values['allow-install-scripts'] ?? false,
      isolation: isolationFrom(
        values['strict-fs'] ?? (sandboxMode === 'docker' ? true : undefined),
        sandboxMode === 'docker' ? 'none' : undefined,
      ),
      ...(ctx.deps.signal !== undefined ? { signal: ctx.deps.signal } : {}),
    });
    const receipt = await verifyCandidate({
      backend: session.backend,
      prepared: session.prepared,
      candidateId,
      candidateCode,
      confirmationRuns,
      processTimeoutMs,
      ...(ctx.deps.signal !== undefined ? { signal: ctx.deps.signal } : {}),
    });

    if (values.out) await writeOutFile(values.out, receipt);
    emit(ctx, format, receipt, { text: () => renderReceiptSummary(receipt) });
    return values['fail-on-catch'] && receipt.verdict === 'VERIFIED_WEAK_CATCH' ? 2 : 0;
  },
};

// ---------------------------------------------------------------------------------------------
// filter-candidate
// ---------------------------------------------------------------------------------------------

const filterCandidateCommand: CommandDefinition = {
  summary: 'Run the deterministic RubFake filter on a candidate + receipt + context',
  usage:
    'jittest-ts filter-candidate --candidate <file> --receipt <json> --context <json> [options]',
  help: `  --candidate <file>     Path to candidate catching test file (.test.ts)
  --receipt <json>       Path to CandidateVerificationReceipt JSON file
  --context <json>       Path to DiffContextBundle JSON file
  --package <relDir>     Optional relative directory of owning package inside repo
  --format <fmt>         text (default) | json`,
  async run(args, ctx) {
    const { values } = parseArgs({
      args: [...args],
      strict: true,
      options: {
        ...OUTPUT_OPTIONS,
        candidate: { type: 'string' },
        receipt: { type: 'string' },
        context: { type: 'string' },
        package: { type: 'string' },
      },
    });
    if (values.help) return printCommandHelp(ctx, 'filter-candidate');
    if (!values.candidate || !values.receipt || !values.context) {
      throw new CliUsageError(
        '--candidate, --receipt, and --context are required for filter-candidate.',
      );
    }
    const format = resolveFormat(values.format, values.json, ['text', 'json']);

    const [candidateCode, receiptRaw, contextRaw] = await Promise.all([
      fs.readFile(path.resolve(values.candidate), 'utf8'),
      fs.readFile(path.resolve(values.receipt), 'utf8'),
      fs.readFile(path.resolve(values.context), 'utf8'),
    ]);
    const verdict = evaluateRubFake({
      candidateCode,
      receipt: CandidateVerificationReceiptSchema.parse(JSON.parse(receiptRaw)),
      diffContext: DiffContextBundleSchema.parse(JSON.parse(contextRaw)),
      ...(values.package !== undefined ? { packageRelativeDir: values.package } : {}),
    });

    if (values.out) await writeOutFile(values.out, verdict);
    emit(ctx, format, verdict, { text: () => renderRubFakeSummary(verdict) });
    return 0;
  },
};

// ---------------------------------------------------------------------------------------------
// report (re-render saved PrVerificationReport JSON as markdown / text / html / json)
// ---------------------------------------------------------------------------------------------

const reportCommand: CommandDefinition = {
  summary: 'Render a saved PrVerificationReport JSON as Markdown, HTML, text, or JSON',
  usage: 'jittest-ts report <report.json> [--format markdown|html|text|json] [options]',
  help: `  --in <file>            Path to PrVerificationReport JSON (or pass as positional argument)
  --format <fmt>         markdown (default) | html | text | json
  --sticky-marker        Include <!-- jittest-ts:sticky-comment --> marker in Markdown
  --out <file>           Write rendered output to a file (stdout if omitted)`,
  async run(args, ctx) {
    const { values, positionals } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        ...OUTPUT_OPTIONS,
        in: { type: 'string' },
        'sticky-marker': { type: 'boolean' },
      },
    });
    if (values.help) return printCommandHelp(ctx, 'report');
    const inPath = values.in ?? positionals[0];
    if (!inPath) {
      throw new CliUsageError(
        'A report JSON path is required (e.g. "jittest-ts report report.json").',
      );
    }
    const format = resolveFormat(values.format ?? 'markdown', values.json, [
      'markdown',
      'html',
      'text',
      'json',
    ]);
    const raw = await fs.readFile(path.resolve(inPath), 'utf8');
    const report = PrVerificationReportSchema.parse(JSON.parse(raw));

    const rendered =
      format === 'json'
        ? `${JSON.stringify(report, null, 2)}\n`
        : format === 'html'
          ? renderReportHtml(report)
          : format === 'text'
            ? renderReportText(report)
            : renderReportMarkdown(report, { stickyMarker: values['sticky-marker'] ?? false });

    if (values.out) {
      const absOut = path.resolve(values.out);
      await fs.mkdir(path.dirname(absOut), { recursive: true });
      await fs.writeFile(absOut, rendered, 'utf8');
    } else {
      ctx.io.stdout(rendered);
    }
    return 0;
  },
};

// ---------------------------------------------------------------------------------------------
// view (local loopback-only execution receipt viewer)
// ---------------------------------------------------------------------------------------------

const viewCommand: CommandDefinition = {
  summary: 'Open a local loopback-only (127.0.0.1) HTML viewer for a report or benchmark run',
  usage: 'jittest-ts view <report.json | benchmark-run-dir> [--port <n>] [--no-open]',
  help: `  --port <n>             Loopback port on 127.0.0.1 (default: 0 for ephemeral port)
  --no-open              Do not auto-open the system browser`,
  async run(args, ctx) {
    const { values, positionals } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        'no-open': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) return printCommandHelp(ctx, 'view');
    const targetPath = positionals[0];
    if (!targetPath) {
      throw new CliUsageError(
        'A report JSON file or benchmark run directory is required (e.g. "jittest-ts view report.json").',
      );
    }
    const port = parseIntOption('port', values.port, 0, 0);
    const viewer = await startReceiptViewerServer({ targetPath, port });
    ctx.io.stdout(`jittest-ts receipt viewer (${viewer.mode}) listening at ${viewer.url}\n`);
    ctx.io.stdout('Press Ctrl+C to stop.\n');
    if (!values['no-open']) openUrlInBrowser(viewer.url);

    await new Promise<void>((resolve) => {
      const finish = () => {
        void viewer.close().finally(resolve);
      };
      if (ctx.deps.signal) {
        if (ctx.deps.signal.aborted) {
          finish();
          return;
        }
        ctx.deps.signal.addEventListener('abort', finish, { once: true });
      }
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });
    return 0;
  },
};

export const COMMANDS: Readonly<Record<string, CommandDefinition>> = {
  run: runCommand,
  'extract-context': extractContextCommand,
  'verify-candidate': verifyCandidateCommand,
  'filter-candidate': filterCandidateCommand,
  report: reportCommand,
  view: viewCommand,
  benchmark: benchmarkCommand,
};

export function renderGlobalHelp(version: string): string {
  const names = Object.keys(COMMANDS);
  const width = Math.max(...names.map((n) => n.length)) + 2;
  return `jittest-ts ${version} — Just-in-Time Catching Test Verification Engine

Usage:
${names.map((n) => `  ${COMMANDS[n]!.usage}`).join('\n')}

Commands:
${names.map((n) => `  ${n.padEnd(width)}${COMMANDS[n]!.summary}`).join('\n')}

Common Options:
  --repo <path>          Path to target Git repository (default: ".")
  --base <ref>           Base Git revision (commit SHA, tag, or branch)
  --head <ref>           Head Git revision (commit SHA, tag, or branch)
  --out <file>           Write full JSON output to a file
  --json                 Shorthand for --format json
  -h, --help             Show help (use "jittest-ts <command> --help" for command options)
  -v, --version          Show version

Run "jittest-ts <command> --help" for command-specific options.
`;
}

function printCommandHelp(ctx: CommandContext, name: string): number {
  const cmd = COMMANDS[name]!;
  ctx.io.stdout(`${cmd.summary}\n\nUsage:\n  ${cmd.usage}\n\nOptions:\n${cmd.help}\n`);
  return 0;
}
