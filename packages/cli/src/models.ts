import type { LlmClient } from '@jittest-ts/core';
import type { JudgeSpec } from '@jittest-ts/assessor';
import { RecordingLlmClient, type LlmRecordingEntry, type ReasoningEffort } from '@jittest-ts/llm';
import type { CliDeps } from './commands.js';
import { CliUsageError } from './options.js';
import { createLlmClientFromSpec, openRouterProviderRouting, parseModelSpec } from './providers.js';

/**
 * Shared generator/judge resolution for every command that calls LLMs (`run`, `benchmark run`):
 * `none` handling, judge-defaults-to-generator (with the self-preference warning), record/replay
 * wrapping, per-request timeouts, and provenance labels (D22).
 */

export interface ModelLabel {
  provider: string;
  model: string;
  /** Behavior-changing provider settings (e.g. OpenRouter reasoning), for provenance. */
  requestSettings?: Record<string, unknown>;
}

export interface JudgeLabel extends ModelLabel {
  judgeId: string;
}

export interface ResolveModelClientsInput {
  env: NodeJS.ProcessEnv;
  generatorSpec?: string | undefined;
  /** Judge specs; `['none']` means zero judges, empty/undefined defaults to the generator. */
  judgeSpecs?: readonly string[] | undefined;
  llmTimeoutMs?: number | undefined;
  /** Reasoning effort for the generator (and its base-only repairs). */
  generatorEffort?: ReasoningEffort | undefined;
  /** Reasoning effort applied to every judge. */
  judgeEffort?: ReasoningEffort | undefined;
  /**
   * OpenRouter host pins keyed by model id (e.g. `deepseek/deepseek-v4.1-flash-1017` ->
   * `deepinfra/fp8`). Every OpenRouter model in a published run should be pinned.
   */
  openrouterProviders?: Readonly<Record<string, string>> | undefined;
  deps?: Pick<CliDeps, 'generatorClient' | 'generatorModel' | 'judges'>;
  /** Serve every completion from this client (offline replay); no provider clients are built. */
  replayClient?: LlmClient | undefined;
  /** Append every live completion to this sink (record mode). */
  recordSink?: ((entry: LlmRecordingEntry) => void) | undefined;
  /** Receives user-facing warnings (e.g. self-judging). */
  warn?: (message: string) => void;
}

export interface ResolvedModelClients {
  generatorClient: LlmClient;
  generatorModel: string | undefined;
  generatorLabel: ModelLabel;
  judges: JudgeSpec[];
  judgeLabels: JudgeLabel[];
}

export const SELF_JUDGE_WARNING =
  'Warning: no --judge given; the generator model also judges its own candidates (self-preference risk).\n';

function isNoJudges(specs: readonly string[] | undefined): boolean {
  return specs?.length === 1 && specs[0]?.trim().toLowerCase() === 'none';
}

export function resolveModelClients(input: ResolveModelClientsInput): ResolvedModelClients {
  const deps = input.deps ?? {};
  const pins = input.openrouterProviders ?? {};
  const usedPins = new Set<string>();
  const factory = (spec: string, effort: ReasoningEffort | undefined) => {
    const { provider, model } = parseModelSpec(spec);
    const host = provider === 'openrouter' ? pins[model] : undefined;
    if (host !== undefined) usedPins.add(model);
    return {
      ...(input.llmTimeoutMs !== undefined ? { defaultTimeoutMs: input.llmTimeoutMs } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(host !== undefined ? { openrouterProvider: host } : {}),
    };
  };
  // Replayed runs keep the recorded effort and host pin in provenance, like the capture.
  const replaySettings = (spec: string, effort: ReasoningEffort | undefined) => {
    const { provider, model } = parseModelSpec(spec);
    const host = provider === 'openrouter' ? pins[model] : undefined;
    if (host !== undefined) usedPins.add(model);
    const settings = {
      ...(effort !== undefined ? { effort } : {}),
      ...(host !== undefined ? { provider: openRouterProviderRouting(host) } : {}),
    };
    return Object.keys(settings).length > 0 ? { requestSettings: settings } : {};
  };
  const wrap = (client: LlmClient): LlmClient =>
    input.replayClient ??
    (input.recordSink ? new RecordingLlmClient(client, input.recordSink) : client);

  // Generator
  let generatorClient: LlmClient;
  let generatorModel = deps.generatorModel;
  let generatorLabel: ModelLabel;
  if (deps.generatorClient) {
    generatorClient = wrap(deps.generatorClient);
    generatorLabel = {
      provider: deps.generatorClient.provider,
      model: generatorModel ?? deps.generatorClient.defaultModel,
    };
  } else if (input.generatorSpec) {
    const parsed = parseModelSpec(input.generatorSpec);
    generatorModel = parsed.model;
    if (input.replayClient) {
      generatorClient = input.replayClient;
      generatorLabel = { ...parsed, ...replaySettings(input.generatorSpec, input.generatorEffort) };
    } else {
      const resolved = createLlmClientFromSpec(
        input.generatorSpec,
        input.env,
        factory(input.generatorSpec, input.generatorEffort),
      );
      generatorClient = wrap(resolved.client);
      generatorLabel = {
        provider: resolved.provider,
        model: resolved.model,
        ...(resolved.requestSettings !== undefined
          ? { requestSettings: resolved.requestSettings }
          : {}),
      };
    }
  } else if (input.replayClient) {
    generatorClient = input.replayClient;
    generatorLabel = {
      provider: input.replayClient.provider,
      model: input.replayClient.defaultModel,
    };
  } else {
    throw new CliUsageError('--generator-model <provider:model> is required (e.g. openai:gpt-5).');
  }

  // Judges
  const judgeFromSpec = (spec: string): { judge: JudgeSpec; label: JudgeLabel } => {
    const parsed = parseModelSpec(spec);
    const judgeId = `${parsed.provider}:${parsed.model}`;
    if (input.replayClient) {
      return {
        judge: { judgeId, client: input.replayClient, model: parsed.model },
        label: { judgeId, ...parsed, ...replaySettings(spec, input.judgeEffort) },
      };
    }
    const resolved = createLlmClientFromSpec(spec, input.env, factory(spec, input.judgeEffort));
    return {
      judge: { judgeId, client: wrap(resolved.client), model: resolved.model },
      label: {
        judgeId,
        provider: resolved.provider,
        model: resolved.model,
        ...(resolved.requestSettings !== undefined
          ? { requestSettings: resolved.requestSettings }
          : {}),
      },
    };
  };

  let judges: JudgeSpec[];
  let judgeLabels: JudgeLabel[];
  if (deps.judges !== undefined) {
    judges = deps.judges.map((j) => ({ ...j, client: wrap(j.client) }));
    judgeLabels = deps.judges.map((j) => ({
      judgeId: j.judgeId,
      provider: j.client.provider,
      model: j.model ?? j.client.defaultModel,
    }));
  } else if (isNoJudges(input.judgeSpecs)) {
    judges = [];
    judgeLabels = [];
  } else {
    const specs =
      input.judgeSpecs && input.judgeSpecs.length > 0
        ? input.judgeSpecs
        : input.generatorSpec && !deps.generatorClient
          ? [input.generatorSpec]
          : [];
    if (specs.length > 0 && (input.judgeSpecs?.length ?? 0) === 0) {
      input.warn?.(SELF_JUDGE_WARNING);
    }
    const resolved = specs.map(judgeFromSpec);
    judges = resolved.map((r) => r.judge);
    judgeLabels = resolved.map((r) => r.label);
  }

  // A pin naming no configured OpenRouter model is almost always a typo; fail loudly.
  const unused = Object.keys(pins).filter((m) => !usedPins.has(m));
  if (unused.length > 0 && !input.replayClient) {
    throw new CliUsageError(
      `--openrouter-provider names model(s) not used by any openrouter: generator or judge: ${unused.join(', ')}.`,
    );
  }
  return { generatorClient, generatorModel, generatorLabel, judges, judgeLabels };
}
