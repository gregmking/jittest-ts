import path from 'node:path';
import { parseArgs } from 'node:util';
import type { LlmClient } from '@jittest-ts/core';
import type { CommandContext, CommandDefinition } from './commands.js';
import { loadJittestConfig } from './config.js';
import { RUN_DEFAULTS } from './defaults.js';
import { resolveModelClients } from './models.js';
import {
  CliUsageError,
  OUTPUT_OPTIONS,
  parseEffortOption,
  parseIntOption,
  parseOpenRouterProviders,
  resolveFormat,
  writeOutFile,
} from './options.js';

/** Result of one live round trip to a configured model. */
export interface ModelCheckResult {
  role: 'generator' | 'judge';
  label: string;
  ok: boolean;
  latencyMs: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  finishReason?: string;
  /** Upstream host that served the request (OpenRouter), to confirm a pin took effect. */
  servedBy?: string;
  error?: string;
}

const CHECK_SYSTEM_PROMPT = 'You are a health check. Reply with JSON only, no prose.';
const CHECK_USER_PROMPT = 'Return exactly this JSON object: {"ok": true}';
/** Reasoning models spend output tokens thinking before answering; leave room. */
const CHECK_MAX_TOKENS = 4000;

/**
 * Sends one tiny JSON request through the exact adapter, model id, and effort a real run would
 * use, so request-shape errors (unsupported parameters, effort values, refusals) surface in
 * seconds and for a fraction of a cent instead of halfway through a benchmark.
 */
export async function checkModel(
  role: ModelCheckResult['role'],
  label: string,
  client: LlmClient,
  model: string | undefined,
  signal?: AbortSignal,
): Promise<ModelCheckResult> {
  const start = Date.now();
  try {
    const res = await client.complete({
      model: model ?? client.defaultModel,
      systemPrompt: CHECK_SYSTEM_PROMPT,
      userPrompt: CHECK_USER_PROMPT,
      maxTokens: CHECK_MAX_TOKENS,
      jsonMode: true,
      ...(signal !== undefined ? { signal } : {}),
    });
    const parsed = parseOkJson(res.content);
    return {
      role,
      label,
      ok: parsed,
      latencyMs: res.latencyMs,
      model: res.model,
      ...(res.usage !== undefined
        ? { inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens }
        : {}),
      ...(res.finishReason !== undefined ? { finishReason: res.finishReason } : {}),
      ...(res.servedBy !== undefined ? { servedBy: res.servedBy } : {}),
      ...(parsed ? {} : { error: `Unexpected reply: ${res.content.slice(0, 120)}` }),
    };
  } catch (err) {
    return {
      role,
      label,
      ok: false,
      latencyMs: Math.max(0, Date.now() - start),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseOkJson(content: string): boolean {
  const match = /\{[\s\S]*\}/.exec(content);
  if (!match) return false;
  try {
    return (JSON.parse(match[0]) as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

function renderChecks(results: readonly ModelCheckResult[]): string {
  const lines = results.map((r) => {
    const status = r.ok ? 'OK  ' : 'FAIL';
    const tokens =
      r.inputTokens !== undefined ? ` ${r.inputTokens}in/${r.outputTokens ?? 0}out` : '';
    const detail = r.ok
      ? `${r.model ?? ''}${tokens}${r.finishReason ? ` finish=${r.finishReason}` : ''}${r.servedBy ? ` via=${r.servedBy}` : ''}`
      : (r.error ?? 'unknown error');
    return `  ${status} ${r.role.padEnd(9)} ${r.label.padEnd(40)} ${String(r.latencyMs).padStart(6)}ms  ${detail}`;
  });
  const failed = results.filter((r) => !r.ok).length;
  return `Model check: ${results.length - failed}/${results.length} OK\n${lines.join('\n')}\n`;
}

export const checkModelsCommand: CommandDefinition = {
  summary: 'Send one tiny live request to each configured generator and judge model',
  usage:
    'jittest-ts check-models [--generator-model <spec>] [--judge <spec>]... [--generator-effort <lvl>] [--judge-effort <lvl>]',
  help: `  --generator-model <spec>  Generator "<provider>:<model>" (default: config generatorModel)
  --judge <spec>            Repeatable judge spec, or "none" (default: config judges, else generator)
  --generator-effort <lvl>  Reasoning effort for the generator: low | medium | high | xhigh | max
  --judge-effort <lvl>      Reasoning effort for every judge
  --openrouter-provider <model>=<host>  Repeatable OpenRouter host pin (shows the served host)
  --config <file>           Read generatorModel/judges/efforts from a jittest.config.json file
  --llm-timeout-ms <ms>     HTTP timeout per request (default: ${RUN_DEFAULTS.llmTimeoutMs})
  --format <fmt>            text (default) | json
  Exits 1 if any model fails. Costs a fraction of a cent per model.`,
  async run(args: readonly string[], ctx: CommandContext): Promise<number> {
    const { values } = parseArgs({
      args: [...args],
      strict: true,
      options: {
        ...OUTPUT_OPTIONS,
        config: { type: 'string' },
        'generator-model': { type: 'string' },
        judge: { type: 'string', multiple: true },
        'generator-effort': { type: 'string' },
        'judge-effort': { type: 'string' },
        'openrouter-provider': { type: 'string', multiple: true },
        'llm-timeout-ms': { type: 'string' },
      },
    });
    if (values.help) {
      ctx.io.stdout(
        `${checkModelsCommand.summary}\n\nUsage:\n  ${checkModelsCommand.usage}\n\nOptions:\n${checkModelsCommand.help}\n`,
      );
      return 0;
    }
    const format = resolveFormat(values.format, values.json, ['text', 'json']);
    const { config } = values.config
      ? await loadJittestConfig(path.resolve('.'), values.config, undefined)
      : { config: {} };
    const generatorSpec = values['generator-model'] ?? config.generatorModel;
    if (!generatorSpec && !ctx.deps.generatorClient) {
      throw new CliUsageError('--generator-model <provider:model> is required for check-models.');
    }

    const models = resolveModelClients({
      env: ctx.deps.env ?? process.env,
      generatorSpec,
      judgeSpecs: values.judge ?? config.judges,
      llmTimeoutMs: parseIntOption(
        'llm-timeout-ms',
        values['llm-timeout-ms'],
        config.llmTimeoutMs ?? RUN_DEFAULTS.llmTimeoutMs,
        1000,
      ),
      generatorEffort:
        parseEffortOption('generator-effort', values['generator-effort']) ?? config.generatorEffort,
      judgeEffort: parseEffortOption('judge-effort', values['judge-effort']) ?? config.judgeEffort,
      openrouterProviders:
        parseOpenRouterProviders(values['openrouter-provider']) ?? config.openrouterProviders,
      deps: ctx.deps,
    });

    const effortOf = (settings: Record<string, unknown> | undefined): string => {
      const effort = settings?.effort;
      return typeof effort === 'string' ? ` @${effort}` : '';
    };
    const generatorName = `${models.generatorLabel.provider}:${models.generatorLabel.model}${effortOf(models.generatorLabel.requestSettings)}`;
    const results = await Promise.all([
      checkModel(
        'generator',
        generatorName,
        models.generatorClient,
        models.generatorModel,
        ctx.deps.signal,
      ),
      ...models.judges.map((judge, i) =>
        checkModel(
          'judge',
          `${judge.judgeId}${effortOf(models.judgeLabels[i]?.requestSettings)}`,
          judge.client,
          judge.model,
          ctx.deps.signal,
        ),
      ),
    ]);

    if (values.out) await writeOutFile(values.out, results);
    ctx.io.stdout(
      format === 'json' ? `${JSON.stringify(results, null, 2)}\n` : renderChecks(results),
    );
    return results.every((r) => r.ok) ? 0 : 1;
  },
};
