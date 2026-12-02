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
  type PrVerificationReport,
} from '@jittest-ts/core';
import type { JudgeSpec } from '@jittest-ts/assessor';
import { extractDiffContext, resolveCommitSha } from '@jittest-ts/diff-context';
import { isGenerationStrategyMode } from '@jittest-ts/generators';
import { ReplayLlmClient, createJsonlRecordingSink, loadLlmRecording } from '@jittest-ts/llm';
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
import { verifyCandidate } from '@jittest-ts/sandbox-runner';
import {
  loadJittestConfig,
  readGitHubPullRequestEvent,
  type PullRequestContext,
} from './config.js';
import { RUN_DEFAULTS } from './defaults.js';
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
  optionalInt,
  parseEffortOption,
  parseIntOption,
  parseOpenRouterProviders,
  parseUnitOption,
  resolveFormat,
  writeOutFile,
  writeTextOutFile,
  type OutputFormat,
} from './options.js';
import { resolveModelClients } from './models.js';
import { runPrVerificationPipeline } from './pipeline.js';
import { SANDBOX_HELP, createSandboxBackend, resolveSandboxSettings } from './sandbox-settings.js';
import { benchmarkCommand } from './benchmark-command.js';
import { checkModelsCommand } from './check-models.js';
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
  /** Injectable fetch for GitHub API calls (tests). */
  fetchImpl?: typeof fetch;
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

const requireRevisions = (
  base: string | undefined,
  head: string | undefined,
  command: string,
): { base: string; head: string } => {
  if (!base || !head) throw new CliUsageError(`--base and --head are required for ${command}.`);
  return { base, head };
};

function isCommentMode(value: string): value is CommentMode {
  return value === 'sticky' || value === 'new' || value === 'none';
}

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
  'disagreement-penalty': { type: 'string' },
  'llm-timeout-ms': { type: 'string' },
  'llm-concurrency': { type: 'string' },
  'generator-effort': { type: 'string' },
  'judge-effort': { type: 'string' },
  'openrouter-provider': { type: 'string', multiple: true },
  'generation-max-tokens': { type: 'string' },
  'repair-max-tokens': { type: 'string' },
  'judge-max-tokens': { type: 'string' },
  record: { type: 'string' },
  replay: { type: 'string' },
  'html-out': { type: 'string' },
  'post-comment': { type: 'boolean' },
  'comment-mode': { type: 'string' },
  'require-comment': { type: 'boolean' },
} as const;

const D = RUN_DEFAULTS;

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
  --generator-effort <lvl>  Reasoning effort for the generator: low | medium | high | xhigh | max
  --judge-effort <lvl>      Reasoning effort for every judge (default: each provider's model default)
  --openrouter-provider <model>=<host>
                            Repeatable: pin an OpenRouter model to one host, e.g. =deepinfra/fp8
  --generation-max-tokens <n>  Output-token cap per generation call (also: --repair-max-tokens, --judge-max-tokens)
  --strategy <mode>         dodgy-diff | intent-aware | both (default: ${D.strategy})
  --max-candidates <n>      Max candidates generated per PR (default: ${D.maxCandidates})
  --max-base-repairs <n>    Max base-only compile repair attempts (default: ${D.maxBaseRepairs})
  --max-surfaced <n>        Max surfaced catches per PR (default: ${D.maxSurfaced})
  --surface-threshold <f>   Score threshold in [0,1] for SURFACE_CATCH (default: ${D.surfaceThreshold})
  --rubfake-weight <f>      RubFake prior weight alpha in [0,1] (default: ${D.rubfakeWeight})
  --disagreement-penalty <f> Judge-disagreement penalty in [0,1] (default: 0.15)
  --package <relDir>        Run all candidates in this package (default: route per owning package)
  --confirm <n>             Additional confirmation runs per revision (default: ${D.confirm})
${SANDBOX_HELP}
  --llm-timeout-ms <ms>     HTTP timeout per LLM request attempt (default: ${D.llmTimeoutMs})
  --llm-concurrency <n>     Max concurrent judge LLM calls (default: ${D.llmConcurrency})
  --record <file>           Append every LLM completion to a JSONL recording
  --replay <file>           Serve LLM completions from a JSONL recording (no network)
  --html-out <file>         Write a self-contained offline HTML execution receipt report
  --post-comment            Post/update PR comment via GitHub API (requires GITHUB_TOKEN + --github-event)
  --comment-mode <mode>     sticky (default) | new | none
  --require-comment         Fail the run when the PR comment cannot be posted (default: warn)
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
    const strategy = values.strategy ?? config.strategy ?? D.strategy;
    if (!isGenerationStrategyMode(strategy)) {
      throw new CliUsageError(
        `invalid --strategy "${strategy}". Expected dodgy-diff, intent-aware, or both.`,
      );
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

    const sandbox = resolveSandboxSettings(values, config, ctx.io.stderr);
    const disagreementPenalty =
      values['disagreement-penalty'] !== undefined || config.disagreementPenalty !== undefined
        ? parseUnitOption(
            'disagreement-penalty',
            values['disagreement-penalty'],
            config.disagreementPenalty ?? 0.15,
          )
        : undefined;
    const settings = {
      strategy,
      maxCandidates: parseIntOption(
        'max-candidates',
        values['max-candidates'],
        config.maxCandidates ?? D.maxCandidates,
        1,
      ),
      maxBaseRepairs: parseIntOption(
        'max-base-repairs',
        values['max-base-repairs'],
        config.maxBaseRepairs ?? D.maxBaseRepairs,
        0,
      ),
      maxSurfaced: parseIntOption(
        'max-surfaced',
        values['max-surfaced'],
        config.maxSurfaced ?? D.maxSurfaced,
        0,
      ),
      confirm: parseIntOption('confirm', values.confirm, config.confirm ?? D.confirm, 0),
      llmTimeoutMs: parseIntOption(
        'llm-timeout-ms',
        values['llm-timeout-ms'],
        config.llmTimeoutMs ?? D.llmTimeoutMs,
        1000,
      ),
      llmConcurrency: parseIntOption(
        'llm-concurrency',
        values['llm-concurrency'],
        config.llmConcurrency ?? D.llmConcurrency,
        1,
      ),
      surfaceThreshold: parseUnitOption(
        'surface-threshold',
        values['surface-threshold'],
        config.surfaceThreshold ?? D.surfaceThreshold,
      ),
      rubfakeWeight: parseUnitOption(
        'rubfake-weight',
        values['rubfake-weight'],
        config.rubfakeWeight ?? D.rubfakeWeight,
      ),
      ...(disagreementPenalty !== undefined ? { disagreementPenalty } : {}),
      ...(config.disagreementThreshold !== undefined
        ? { disagreementThreshold: config.disagreementThreshold }
        : {}),
      ...sandbox.summary,
    };
    const format = resolveFormat(values.format, values.json, ['text', 'json', 'markdown', 'html']);

    const prBody = values['pr-body-file']
      ? await fs.readFile(path.resolve(values['pr-body-file']), 'utf8')
      : (values['pr-body'] ?? event?.body);
    const prTitle = values['pr-title'] ?? event?.title;

    const env = ctx.deps.env ?? process.env;
    const generatorEffort =
      parseEffortOption('generator-effort', values['generator-effort']) ?? config.generatorEffort;
    const judgeEffort =
      parseEffortOption('judge-effort', values['judge-effort']) ?? config.judgeEffort;
    const tokenCaps = {
      generation:
        optionalInt(values['generation-max-tokens'], 'generation-max-tokens') ??
        config.generationMaxTokens,
      repair:
        optionalInt(values['repair-max-tokens'], 'repair-max-tokens') ?? config.repairMaxTokens,
      judge: optionalInt(values['judge-max-tokens'], 'judge-max-tokens') ?? config.judgeMaxTokens,
    };
    const models = resolveModelClients({
      env,
      generatorSpec: values['generator-model'] ?? config.generatorModel,
      judgeSpecs: values.judge ?? config.judges,
      llmTimeoutMs: settings.llmTimeoutMs,
      generatorEffort,
      judgeEffort,
      openrouterProviders:
        parseOpenRouterProviders(values['openrouter-provider']) ?? config.openrouterProviders,
      deps: ctx.deps,
      replayClient: values.replay
        ? ReplayLlmClient.fromRecording(loadLlmRecording(path.resolve(values.replay)))
        : undefined,
      recordSink: values.record ? createJsonlRecordingSink(path.resolve(values.record)) : undefined,
      warn: ctx.io.stderr,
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
      assessorConfig: {
        maxSurfacedPerPr: settings.maxSurfaced,
        surfaceThreshold: settings.surfaceThreshold,
        rubFakeWeight: settings.rubfakeWeight,
        llmConcurrency: settings.llmConcurrency,
        ...(disagreementPenalty !== undefined ? { disagreementPenalty } : {}),
        ...(config.disagreementThreshold !== undefined
          ? { disagreementThreshold: config.disagreementThreshold }
          : {}),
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
          ...(generatorEffort !== undefined ? { generatorEffort } : {}),
          ...(judgeEffort !== undefined ? { judgeEffort } : {}),
          ...(tokenCaps.generation !== undefined
            ? { generationMaxTokens: tokenCaps.generation }
            : {}),
          ...(tokenCaps.repair !== undefined ? { repairMaxTokens: tokenCaps.repair } : {}),
          ...(tokenCaps.judge !== undefined ? { judgeMaxTokens: tokenCaps.judge } : {}),
          ...(config.rubfake !== undefined ? { rubfake: config.rubfake } : {}),
        },
        replay: values.replay !== undefined,
        generator: models.generatorLabel,
        judges: models.judgeLabels,
      },
    });

    if (values.out) await writeOutFile(values.out, report);
    if (values['html-out']) await writeTextOutFile(values['html-out'], renderReportHtml(report));

    emit(ctx, format, report, {
      text: () => renderReportText(report),
      markdown: () => renderReportMarkdown(report),
      html: () => renderReportHtml(report),
    });

    if (env.GITHUB_STEP_SUMMARY) {
      await appendGitHubStepSummary(env.GITHUB_STEP_SUMMARY, renderReportMarkdown(report));
    }
    if (values['post-comment'] && commentModeRaw !== 'none') {
      await postPrComment(ctx, env, event, report, commentModeRaw, values['require-comment']);
    }
    return values['fail-on-catch'] && report.surfacedCatches.length > 0 ? 2 : 0;
  },
};

/**
 * Posts the sticky PR comment. Posting is best-effort by default: fork PRs get a read-only
 * `GITHUB_TOKEN`, and a comment failure must not fail an otherwise advisory run or swallow its
 * output (B26). `--require-comment` restores hard failure.
 */
async function postPrComment(
  ctx: CommandContext,
  env: NodeJS.ProcessEnv,
  event: PullRequestContext | undefined,
  report: PrVerificationReport,
  mode: CommentMode,
  required: boolean | undefined,
): Promise<void> {
  const token = env.GITHUB_TOKEN;
  const repoSlug = event?.repository ?? env.GITHUB_REPOSITORY;
  const prNum = event?.number;
  if (!token || !repoSlug || prNum === undefined) {
    const msg =
      '--post-comment requires GITHUB_TOKEN, repository slug, and a PR number (via --github-event).';
    if (required) throw new CliUsageError(msg);
    ctx.io.stderr(`Warning: ${msg} Skipping the PR comment.\n`);
    return;
  }
  // JITTEST_GITHUB_API_URL lets tests and GHES proxies override the Actions-provided URL.
  const apiBaseUrl = env.JITTEST_GITHUB_API_URL ?? env.GITHUB_API_URL;
  try {
    const res = await upsertGitHubPrComment({
      repository: repoSlug,
      prNumber: prNum,
      body: renderReportMarkdown(report, { stickyMarker: mode === 'sticky' }),
      token,
      mode,
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(ctx.deps.fetchImpl !== undefined ? { fetchImpl: ctx.deps.fetchImpl } : {}),
      ...(ctx.deps.signal !== undefined ? { signal: ctx.deps.signal } : {}),
    });
    ctx.io.stderr(`GitHub PR comment ${res.action}${res.htmlUrl ? `: ${res.htmlUrl}` : ''}\n`);
  } catch (err) {
    if (required) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    ctx.io.stderr(`Warning: could not post the PR comment (${msg}).\n`);
  }
}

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
  help: `  --candidate <file>        Path to candidate catching test file (.test.ts)
  --config <file>           Config file (default: jittest.config.json committed at --base)
  --package <relDir>        Owning package directory (default: inferred from the candidate's imports)
  --id <name>               Candidate identifier (default: candidate filename stem)
  --confirm <n>             Additional confirmation runs after initial catch (default: ${RUN_DEFAULTS.confirm})
${SANDBOX_HELP}
  --fail-on-catch           Exit with code 2 when verdict is VERIFIED_WEAK_CATCH
  --format <fmt>            text (default) | json`,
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
        config: { type: 'string' },
      },
    });
    if (values.help) return printCommandHelp(ctx, 'verify-candidate');
    if (!values.base || !values.head || !values.candidate) {
      throw new CliUsageError('--base, --head, and --candidate are required for verify-candidate.');
    }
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
    const { config } = await loadJittestConfig(repoRoot, values.config, baseSha);
    const confirmationRuns = parseIntOption(
      'confirm',
      values.confirm,
      config.confirm ?? RUN_DEFAULTS.confirm,
      0,
    );
    const sandbox = resolveSandboxSettings(values, config, ctx.io.stderr);

    await using session = await openSandboxSession(createSandboxBackend(sandbox), {
      repoRoot,
      baseSha,
      headSha,
      packageRelativeDir,
      cleanInstall: sandbox.cleanInstall,
      allowInstallScripts: sandbox.allowInstallScripts,
      isolation: sandbox.isolation,
      ...(ctx.deps.signal !== undefined ? { signal: ctx.deps.signal } : {}),
    });
    const receipt = await verifyCandidate({
      backend: session.backend,
      prepared: session.prepared,
      candidateId,
      candidateCode,
      confirmationRuns,
      processTimeoutMs: sandbox.timeoutMs,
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
      await writeTextOutFile(values.out, rendered);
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

    // bin.ts maps SIGINT/SIGTERM onto ctx.deps.signal; no extra process listeners here (R21).
    await new Promise<void>((resolve) => {
      const finish = () => {
        void viewer.close().finally(resolve);
      };
      const signal = ctx.deps.signal;
      if (!signal) return; // Embedded use without a signal: serve until the process exits.
      if (signal.aborted) finish();
      else signal.addEventListener('abort', finish, { once: true });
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
  'check-models': checkModelsCommand,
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
