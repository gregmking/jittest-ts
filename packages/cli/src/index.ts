import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CandidateVerificationReceiptSchema,
  DiffContextBundleSchema,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type LlmClient,
  type PrVerificationReport,
  type RubFakeVerdict,
} from '@jittest-ts/core';
import type { JudgeSpec } from '@jittest-ts/assessor';
import { extractDiffContext, resolveCommitSha } from '@jittest-ts/diff-context';
import type { GenerationStrategyMode } from '@jittest-ts/generators';
import { evaluateRubFake } from '@jittest-ts/rubfake';
import { LocalWorktreeBackend, verifyCandidate } from '@jittest-ts/sandbox-runner';
import { createLlmClientFromSpec, runPrVerificationPipeline } from './pipeline.js';

export { createLlmClientFromSpec, runPrVerificationPipeline } from './pipeline.js';
export type { ResolvedModelSpec, RunPrPipelineInput } from './pipeline.js';

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

export interface CliDeps {
  generatorClient?: LlmClient;
  generatorModel?: string;
  judges?: readonly JudgeSpec[];
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_IO: CliIo = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
};

const HELP_TEXT = `jittest-ts — Just-in-Time Catching Test Verification Engine

Usage:
  jittest-ts run --repo <path> --base <ref> --head <ref> --generator-model <provider:model> [options]
  jittest-ts extract-context --repo <path> --base <ref> --head <ref> [options]
  jittest-ts verify-candidate --repo <path> --base <ref> --head <ref> --candidate <file> [options]
  jittest-ts filter-candidate --candidate <file> --receipt <json> --context <json> [options]

Commands:
  run                Run full 5-stage Catching JiTTests pipeline and emit a PrVerificationReport
  extract-context    Extract a DiffContextBundle (hunks, TS symbols, types, tests)
  verify-candidate   Execute a candidate catching test on base vs head and emit a receipt
  filter-candidate   Run deterministic RubFake filter on a candidate + receipt + context

Common Options:
  --repo <path>          Path to target Git repository (default: ".")
  --base <ref>           Base Git revision (commit SHA, tag, or branch)
  --head <ref>           Head Git revision (commit SHA, tag, or branch)
  --out <file>           Write full JSON output to a file
  --json                 Emit full JSON to stdout (default: concise summary unless --json)
  -h, --help             Show this help message

extract-context Options:
  --pr-title <text>      Optional PR title metadata
  --pr-body <text>       Optional PR description metadata

verify-candidate Options:
  --candidate <file>     Path to candidate catching test file (.test.ts)
  --package <relDir>     Relative directory of owning package inside repo (default: "")
  --id <name>            Candidate identifier (default: candidate filename stem)
  --confirm <n>          Additional confirmation runs after initial catch (default: 2)
  --clean-install        Force frozen dependency install instead of fast node_modules linking
  --timeout-ms <ms>      Hard outer process timeout per run in ms (default: 30000)
  --fail-on-catch        Exit with code 2 when verdict is VERIFIED_WEAK_CATCH (for CI gates)

filter-candidate Options:
  --candidate <file>     Path to candidate catching test file (.test.ts)
  --receipt <json>       Path to CandidateVerificationReceipt JSON file
  --context <json>       Path to DiffContextBundle JSON file
  --package <relDir>     Optional relative directory of owning package inside repo

run Options:
  --generator-model <spec>  Generator model "<provider>:<model>" (openai|anthropic|gemini|openrouter|ollama)
  --judge <spec>            Repeatable judge model "<provider>:<model>" or "none" (default: same as generator)
  --strategy <mode>         dodgy-diff | intent-aware | both (default: both)
  --max-candidates <n>      Max candidates generated per PR (default: 6)
  --max-base-repairs <n>    Max base-only compile repair attempts (default: 1)
  --max-surfaced <n>        Max surfaced catches per PR (default: 3)
  --surface-threshold <f>   Score threshold in [0,1] for SURFACE_CATCH (default: 0.70)
  --rubfake-weight <f>      RubFake prior weight alpha in [0,1] (default: 0.25)
  --package <relDir>        Optional relative directory of owning package inside repo
  --pr-title <text>         Optional PR title metadata
  --pr-body <text>          Optional PR description metadata
  --confirm <n>             Additional confirmation runs per revision (default: 2)
  --clean-install           Force frozen dependency install instead of fast node_modules linking
  --timeout-ms <ms>         Hard outer Vitest process timeout per run in ms (default: 30000)
  --llm-timeout-ms <ms>     HTTP timeout per LLM completion request in ms (default: 180000)
  --fail-on-catch           Exit with code 2 when surfacedCatches.length > 0
`;

function formatContextSummary(bundle: DiffContextBundle): string {
  const eligible = bundle.changedSymbols.filter((s) => s.eligibleForCatchingTest);
  const lines = [
    `DiffContextBundle (${bundle.baseSha.slice(0, 7)}..${bundle.headSha.slice(0, 7)})`,
    `  Owning packages : ${bundle.owningPackages.map((p) => p.relativeRootDir || '.').join(', ') || 'none'}`,
    `  Changed files   : ${bundle.changedFiles.length} (lockfileChanged=${bundle.lockfileChanged})`,
    `  Changed symbols : ${bundle.changedSymbols.length} (${eligible.length} eligible for catching tests)`,
    `  Referenced types: ${bundle.referencedTypes.length}`,
    `  Related tests   : ${bundle.relatedTestFiles.length}`,
  ];
  for (const sym of bundle.changedSymbols) {
    lines.push(
      `    - [${sym.status}] ${sym.qualifiedName} (${sym.kind}, exported=${sym.exported}, sigChanged=${sym.signatureChanged}, eligible=${sym.eligibleForCatchingTest})`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function formatReceiptSummary(receipt: CandidateVerificationReceipt): string {
  const baseStr = receipt.baseRuns.map((r) => `${r.outcome}(${r.durationMs}ms)`).join(', ');
  const headStr =
    receipt.headRuns.length > 0
      ? receipt.headRuns.map((r) => `${r.outcome}(${r.durationMs}ms)`).join(', ')
      : 'short-circuited';
  const lines = [
    `CandidateVerificationReceipt [${receipt.candidateId}]`,
    `  Verdict   : ${receipt.verdict}`,
    `  Reason    : ${receipt.verdictReason}`,
    `  Revisions : ${receipt.baseSha.slice(0, 7)} -> ${receipt.headSha.slice(0, 7)}`,
    `  Base runs : ${baseStr}`,
    `  Head runs : ${headStr}`,
  ];
  return `${lines.join('\n')}\n`;
}

function formatRubFakeSummary(verdict: RubFakeVerdict): string {
  const lines = [
    `RubFakeVerdict [${verdict.candidateId}]`,
    `  Action     : ${verdict.action} (priorScore=${verdict.priorScore.toFixed(2)}, scoreDelta=${verdict.scoreDelta >= 0 ? '+' : ''}${verdict.scoreDelta.toFixed(2)})`,
    `  Summary    : ${verdict.summary}`,
    `  Metrics    : tests=${verdict.metrics.activeTestCount}, assertions=${verdict.metrics.assertionCount} (strong=${verdict.metrics.strongAssertionCount}, weak=${verdict.metrics.weakAssertionCount}), mocks=${verdict.metrics.mockCallCount}, escapes=${verdict.metrics.typeEscapeHatchCount}`,
    `  Findings   : ${verdict.findings.length}`,
  ];
  for (const finding of verdict.findings) {
    const loc = finding.line !== undefined ? ` (line ${finding.line})` : '';
    lines.push(`    - [${finding.severity}] ${finding.ruleId}${loc}: ${finding.message}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatPrReportSummary(report: PrVerificationReport): string {
  const f = report.telemetry.funnel;
  const lines = [
    `PrVerificationReport (${report.baseSha.slice(0, 7)}..${report.headSha.slice(0, 7)})`,
    `  Funnel    : generated=${f.generated} (repaired=${f.repairedOnBase}) -> weakCatches=${f.verifiedWeakCatches} -> survivedRubFake=${f.survivedRubFake} -> assessed=${f.assessed} -> surfaced=${f.surfaced}`,
    `  Telemetry : duration=${report.telemetry.totalDurationMs}ms, tokens=${report.telemetry.inputTokens}in/${report.telemetry.outputTokens}out`,
    `  Surfaced  : ${report.surfacedCatches.length}`,
  ];
  for (const catchItem of report.surfacedCatches) {
    lines.push(
      `    - [${catchItem.candidateId}] score=${catchItem.finalScore.toFixed(2)} label=${catchItem.majorityLabel} rubfake=${catchItem.rubFakeAction}(${catchItem.rubFakePriorScore.toFixed(2)})`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function isGenerationStrategyMode(value: string): value is GenerationStrategyMode {
  return value === 'dodgy-diff' || value === 'intent-aware' || value === 'both';
}

async function writeOutFile(outPath: string, payload: unknown): Promise<void> {
  const abs = path.resolve(outPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_IO,
  deps: CliDeps = {},
): Promise<number> {
  const [command, ...rest] = argv;

  if (!command || command === '-h' || command === '--help') {
    io.stdout(HELP_TEXT);
    return 0;
  }

  try {
    if (command === 'run') {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          repo: { type: 'string', default: '.' },
          base: { type: 'string' },
          head: { type: 'string' },
          package: { type: 'string' },
          'pr-title': { type: 'string' },
          'pr-body': { type: 'string' },
          'generator-model': { type: 'string' },
          judge: { type: 'string', multiple: true },
          strategy: { type: 'string', default: 'both' },
          'max-candidates': { type: 'string', default: '6' },
          'max-base-repairs': { type: 'string', default: '1' },
          'max-surfaced': { type: 'string', default: '3' },
          'surface-threshold': { type: 'string', default: '0.7' },
          'rubfake-weight': { type: 'string', default: '0.25' },
          confirm: { type: 'string', default: '2' },
          'clean-install': { type: 'boolean', default: false },
          'timeout-ms': { type: 'string', default: '30000' },
          'llm-timeout-ms': { type: 'string', default: '180000' },
          'fail-on-catch': { type: 'boolean', default: false },
          out: { type: 'string' },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      });

      if (values.help) {
        io.stdout(HELP_TEXT);
        return 0;
      }
      if (!values.base || !values.head) {
        io.stderr('Error: --base and --head are required for run.\n');
        return 1;
      }

      const strategyMode = values.strategy;
      if (!isGenerationStrategyMode(strategyMode)) {
        io.stderr(
          `Error: invalid --strategy "${values.strategy}". Expected dodgy-diff, intent-aware, or both.\n`,
        );
        return 1;
      }

      const maxCandidates = Number.parseInt(values['max-candidates'], 10);
      const maxBaseRepairAttempts = Number.parseInt(values['max-base-repairs'], 10);
      const maxSurfacedPerPr = Number.parseInt(values['max-surfaced'], 10);
      const confirmationRuns = Number.parseInt(values.confirm, 10);
      const processTimeoutMs = Number.parseInt(values['timeout-ms'], 10);
      const llmTimeoutMs = Number.parseInt(values['llm-timeout-ms'], 10);
      const surfaceThreshold = Number.parseFloat(values['surface-threshold']);
      const rubFakeWeight = Number.parseFloat(values['rubfake-weight']);

      if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
        io.stderr(`Error: invalid --max-candidates "${values['max-candidates']}".\n`);
        return 1;
      }
      if (!Number.isInteger(maxBaseRepairAttempts) || maxBaseRepairAttempts < 0) {
        io.stderr(`Error: invalid --max-base-repairs "${values['max-base-repairs']}".\n`);
        return 1;
      }
      if (!Number.isInteger(maxSurfacedPerPr) || maxSurfacedPerPr < 0) {
        io.stderr(`Error: invalid --max-surfaced "${values['max-surfaced']}".\n`);
        return 1;
      }
      if (!Number.isInteger(confirmationRuns) || confirmationRuns < 0) {
        io.stderr(`Error: invalid --confirm "${values.confirm}".\n`);
        return 1;
      }
      if (!Number.isInteger(processTimeoutMs) || processTimeoutMs < 1000) {
        io.stderr(`Error: invalid --timeout-ms "${values['timeout-ms']}".\n`);
        return 1;
      }
      if (!Number.isInteger(llmTimeoutMs) || llmTimeoutMs < 1000) {
        io.stderr(`Error: invalid --llm-timeout-ms "${values['llm-timeout-ms']}".\n`);
        return 1;
      }
      if (!Number.isFinite(surfaceThreshold) || surfaceThreshold < 0 || surfaceThreshold > 1) {
        io.stderr(`Error: invalid --surface-threshold "${values['surface-threshold']}".\n`);
        return 1;
      }
      if (!Number.isFinite(rubFakeWeight) || rubFakeWeight < 0 || rubFakeWeight > 1) {
        io.stderr(`Error: invalid --rubfake-weight "${values['rubfake-weight']}".\n`);
        return 1;
      }

      let generatorClient = deps.generatorClient;
      let generatorModel = deps.generatorModel;
      let resolvedGenSpec: ReturnType<typeof createLlmClientFromSpec> | undefined;
      if (!generatorClient) {
        if (!values['generator-model']) {
          io.stderr(
            'Error: --generator-model <provider:model> is required for run (e.g. openai:gpt-5).\n',
          );
          return 1;
        }
        resolvedGenSpec = createLlmClientFromSpec(values['generator-model'], deps.env, {
          defaultTimeoutMs: llmTimeoutMs,
        });
        generatorClient = resolvedGenSpec.client;
        generatorModel = resolvedGenSpec.model;
      }

      let judges: readonly JudgeSpec[];
      if (deps.judges !== undefined) {
        judges = deps.judges;
      } else {
        const rawJudgeSpecs = values.judge ?? [];
        if (rawJudgeSpecs.length === 1 && rawJudgeSpecs[0]?.toLowerCase() === 'none') {
          judges = [];
        } else if (rawJudgeSpecs.length > 0) {
          judges = rawJudgeSpecs.map((spec) => {
            const r = createLlmClientFromSpec(spec, deps.env, {
              defaultTimeoutMs: llmTimeoutMs,
            });
            return { judgeId: r.judgeId, client: r.client, model: r.model };
          });
        } else if (resolvedGenSpec) {
          judges = [
            {
              judgeId: resolvedGenSpec.judgeId,
              client: resolvedGenSpec.client,
              model: resolvedGenSpec.model,
            },
          ];
        } else {
          judges = [];
        }
      }

      const report = await runPrVerificationPipeline({
        repoRoot: path.resolve(values.repo),
        baseRef: values.base,
        headRef: values.head,
        ...(values.package !== undefined ? { packageRelativeDir: values.package } : {}),
        ...(values['pr-title'] !== undefined ? { prTitle: values['pr-title'] } : {}),
        ...(values['pr-body'] !== undefined ? { prBody: values['pr-body'] } : {}),
        strategyMode,
        maxCandidates,
        maxBaseRepairAttempts,
        confirmationRuns,
        cleanInstall: values['clean-install'],
        processTimeoutMs,
        generatorClient,
        ...(generatorModel !== undefined ? { generatorModel } : {}),
        judges,
        assessorConfig: {
          maxSurfacedPerPr,
          surfaceThreshold,
          rubFakeWeight,
        },
      });

      if (values.out) {
        await writeOutFile(values.out, report);
      }

      if (values.json) {
        io.stdout(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        io.stdout(formatPrReportSummary(report));
      }

      if (values['fail-on-catch'] && report.surfacedCatches.length > 0) {
        return 2;
      }
      return 0;
    }

    if (command === 'extract-context') {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          repo: { type: 'string', default: '.' },
          base: { type: 'string' },
          head: { type: 'string' },
          'pr-title': { type: 'string' },
          'pr-body': { type: 'string' },
          out: { type: 'string' },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      });

      if (values.help) {
        io.stdout(HELP_TEXT);
        return 0;
      }
      if (!values.base || !values.head) {
        io.stderr('Error: --base and --head are required for extract-context.\n');
        return 1;
      }

      const bundle = await extractDiffContext({
        repoRoot: values.repo,
        baseRef: values.base,
        headRef: values.head,
        ...(values['pr-title'] !== undefined ? { prTitle: values['pr-title'] } : {}),
        ...(values['pr-body'] !== undefined ? { prBody: values['pr-body'] } : {}),
      });

      if (values.out) {
        await writeOutFile(values.out, bundle);
      }

      if (values.json) {
        io.stdout(`${JSON.stringify(bundle, null, 2)}\n`);
      } else {
        io.stdout(formatContextSummary(bundle));
      }
      return 0;
    }

    if (command === 'verify-candidate') {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          repo: { type: 'string', default: '.' },
          base: { type: 'string' },
          head: { type: 'string' },
          candidate: { type: 'string' },
          package: { type: 'string', default: '' },
          id: { type: 'string' },
          confirm: { type: 'string', default: '2' },
          'clean-install': { type: 'boolean', default: false },
          'timeout-ms': { type: 'string', default: '30000' },
          'fail-on-catch': { type: 'boolean', default: false },
          out: { type: 'string' },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      });

      if (values.help) {
        io.stdout(HELP_TEXT);
        return 0;
      }
      if (!values.base || !values.head || !values.candidate) {
        io.stderr('Error: --base, --head, and --candidate are required for verify-candidate.\n');
        return 1;
      }

      const confirmationRuns = Number.parseInt(values.confirm, 10);
      const processTimeoutMs = Number.parseInt(values['timeout-ms'], 10);
      if (!Number.isInteger(confirmationRuns) || confirmationRuns < 0) {
        io.stderr(`Error: invalid --confirm value "${values.confirm}". Expected integer >= 0.\n`);
        return 1;
      }
      if (!Number.isInteger(processTimeoutMs) || processTimeoutMs < 1000) {
        io.stderr(
          `Error: invalid --timeout-ms value "${values['timeout-ms']}". Expected integer >= 1000.\n`,
        );
        return 1;
      }

      const repoRoot = path.resolve(values.repo);
      const candidatePath = path.resolve(values.candidate);
      const [baseSha, headSha, candidateCode] = await Promise.all([
        resolveCommitSha(repoRoot, values.base),
        resolveCommitSha(repoRoot, values.head),
        fs.readFile(candidatePath, 'utf8'),
      ]);

      const candidateId =
        values.id ?? path.basename(candidatePath).replace(/\.test\.[cm]?[jt]sx?$/, '');

      const backend = new LocalWorktreeBackend();
      const prepared = await backend.prepare({
        repoRoot,
        baseSha,
        headSha,
        packageRelativeDir: values.package,
        cleanInstall: values['clean-install'],
      });

      let receipt: CandidateVerificationReceipt;
      try {
        receipt = await verifyCandidate({
          backend,
          prepared,
          candidateId,
          candidateCode,
          confirmationRuns,
          processTimeoutMs,
        });
      } finally {
        await backend.cleanup(prepared);
      }

      if (values.out) {
        await writeOutFile(values.out, receipt);
      }

      if (values.json) {
        io.stdout(`${JSON.stringify(receipt, null, 2)}\n`);
      } else {
        io.stdout(formatReceiptSummary(receipt));
      }

      if (values['fail-on-catch'] && receipt.verdict === 'VERIFIED_WEAK_CATCH') {
        return 2;
      }
      return 0;
    }

    if (command === 'filter-candidate') {
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          candidate: { type: 'string' },
          receipt: { type: 'string' },
          context: { type: 'string' },
          package: { type: 'string' },
          out: { type: 'string' },
          json: { type: 'boolean', default: false },
          help: { type: 'boolean', short: 'h', default: false },
        },
      });

      if (values.help) {
        io.stdout(HELP_TEXT);
        return 0;
      }
      if (!values.candidate || !values.receipt || !values.context) {
        io.stderr(
          'Error: --candidate, --receipt, and --context are required for filter-candidate.\n',
        );
        return 1;
      }

      const [candidateCode, receiptRaw, contextRaw] = await Promise.all([
        fs.readFile(path.resolve(values.candidate), 'utf8'),
        fs.readFile(path.resolve(values.receipt), 'utf8'),
        fs.readFile(path.resolve(values.context), 'utf8'),
      ]);

      const receipt = CandidateVerificationReceiptSchema.parse(JSON.parse(receiptRaw));
      const diffContext = DiffContextBundleSchema.parse(JSON.parse(contextRaw));
      const verdict = evaluateRubFake({
        candidateCode,
        receipt,
        diffContext,
        ...(values.package !== undefined ? { packageRelativeDir: values.package } : {}),
      });

      if (values.out) {
        await writeOutFile(values.out, verdict);
      }

      if (values.json) {
        io.stdout(`${JSON.stringify(verdict, null, 2)}\n`);
      } else {
        io.stdout(formatRubFakeSummary(verdict));
      }
      return 0;
    }

    io.stderr(`Error: unknown command "${command}". Run with --help for usage.\n`);
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}\n`);
    return 1;
  }
}
