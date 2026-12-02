import type { LlmClient } from '@jittest-ts/core';
import {
  AnthropicLlmClient,
  GeminiLlmClient,
  OpenAiCompatibleLlmClient,
  type ReasoningEffort,
  type RetryPolicy,
} from '@jittest-ts/llm';

export interface ResolvedModelSpec {
  judgeId: string;
  provider: string;
  model: string;
  client: LlmClient;
  /**
   * Provider request settings that change model behavior (e.g. OpenRouter `reasoning`), echoed
   * into report provenance so runs under different settings are never silently mixed (V4).
   */
  requestSettings?: Record<string, unknown>;
}

const OPENROUTER_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high']);

/**
 * Resolves OpenRouter's `reasoning` request object from `OPENROUTER_REASONING_EFFORT`
 * (`minimal|low|medium|high|none|off`) or `OPENROUTER_REASONING_MAX_TOKENS`; defaults to
 * `{ effort: 'low' }`. Unknown effort values are rejected rather than silently forwarded.
 */
export function resolveOpenRouterReasoning(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const effort = env.OPENROUTER_REASONING_EFFORT?.trim().toLowerCase();
  if (effort === 'none' || effort === 'off') return { enabled: false };
  if (effort) {
    if (!OPENROUTER_REASONING_EFFORTS.has(effort)) {
      throw new Error(
        `Invalid OPENROUTER_REASONING_EFFORT "${effort}". Expected minimal, low, medium, high, none, or off.`,
      );
    }
    return { effort };
  }
  const maxTokensRaw = env.OPENROUTER_REASONING_MAX_TOKENS?.trim();
  const parsedMaxTokens = maxTokensRaw ? Number.parseInt(maxTokensRaw, 10) : Number.NaN;
  return Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0
    ? { max_tokens: parsedMaxTokens }
    : { effort: 'low' };
}

export interface ClientFactoryOptions {
  defaultTimeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  /** Reasoning depth for this model (provider-specific field; recorded in provenance). */
  effort?: ReasoningEffort;
  /**
   * OpenRouter only: the single upstream host to use (a provider slug such as `deepinfra`, or an
   * endpoint tag such as `deepinfra/fp8`), with fallbacks disabled so every request is served
   * by the same host and quantization.
   */
  openrouterProvider?: string;
}

/** OpenRouter `provider` routing object pinning one host with no fallback. */
export function openRouterProviderRouting(host: string): Record<string, unknown> {
  return { order: [host], allow_fallbacks: false };
}

interface ProviderDefinition {
  /** Environment variable(s) holding the API key, in priority order; empty = no key needed. */
  apiKeyEnv: readonly string[];
  baseUrlEnv: string;
  create(args: {
    apiKey: string;
    model: string;
    baseUrl: string | undefined;
    env: NodeJS.ProcessEnv;
    common: ClientFactoryOptions;
  }): LlmClient;
  /** Behavior-changing request settings derived from the environment (for provenance). */
  requestSettings?(
    env: NodeJS.ProcessEnv,
    effort?: ReasoningEffort,
    openrouterProvider?: string,
  ): Record<string, unknown>;
  /** Whether this provider can carry a reasoning-effort setting (default true). */
  supportsEffort?: boolean;
}

const common = (o: ClientFactoryOptions) => ({
  ...(o.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: o.defaultTimeoutMs } : {}),
  ...(o.retry !== undefined ? { retry: o.retry } : {}),
  ...(o.effort !== undefined ? { effort: o.effort } : {}),
});
// `openrouterProvider` is consumed by the OpenRouter definition itself, not passed to clients.

/** Supported `<provider>:<model>` providers and how to construct each client. */
export const PROVIDERS: Readonly<Record<string, ProviderDefinition>> = {
  openai: {
    apiKeyEnv: ['OPENAI_API_KEY'],
    baseUrlEnv: 'OPENAI_BASE_URL',
    create: ({ apiKey, model, baseUrl, common: c }) =>
      new OpenAiCompatibleLlmClient({
        apiKey,
        defaultModel: model,
        providerName: 'openai',
        ...(baseUrl ? { baseUrl } : {}),
        ...common(c),
      }),
  },
  openrouter: {
    apiKeyEnv: ['OPENROUTER_API_KEY'],
    baseUrlEnv: 'OPENROUTER_BASE_URL',
    // An explicit effort flag wins over OPENROUTER_REASONING_EFFORT / _MAX_TOKENS.
    requestSettings: (env, effort, host) => ({
      reasoning: effort !== undefined ? { effort } : resolveOpenRouterReasoning(env),
      ...(host !== undefined ? { provider: openRouterProviderRouting(host) } : {}),
    }),
    create: ({ apiKey, model, baseUrl, env, common: c }) => {
      const reasoning =
        c.effort !== undefined ? { effort: c.effort } : resolveOpenRouterReasoning(env);
      const routing =
        c.openrouterProvider !== undefined
          ? { provider: openRouterProviderRouting(c.openrouterProvider) }
          : {};
      return new OpenAiCompatibleLlmClient({
        apiKey,
        defaultModel: model,
        providerName: 'openrouter',
        baseUrl: baseUrl ?? 'https://openrouter.ai/api/v1',
        // Many OpenRouter reasoning/open-weight models stall on strict json_object decoding
        // or exhaust output budgets on unbounded reasoning; cap reasoning and use resilient parsers.
        supportsJsonMode: false,
        extraBody: { reasoning, ...routing },
        ...common(c),
      });
    },
  },
  ollama: {
    supportsEffort: false,
    apiKeyEnv: [],
    baseUrlEnv: 'OLLAMA_BASE_URL',
    create: ({ model, baseUrl, env, common: c }) =>
      new OpenAiCompatibleLlmClient({
        apiKey: env.OLLAMA_API_KEY ?? '',
        defaultModel: model,
        providerName: 'ollama',
        baseUrl: baseUrl ?? 'http://127.0.0.1:11434/v1',
        ...common(c),
      }),
  },
  anthropic: {
    apiKeyEnv: ['ANTHROPIC_API_KEY'],
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    create: ({ apiKey, model, baseUrl, common: c }) =>
      new AnthropicLlmClient({
        apiKey,
        defaultModel: model,
        ...(baseUrl ? { baseUrl } : {}),
        ...common(c),
      }),
  },
  gemini: {
    apiKeyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    baseUrlEnv: 'GEMINI_BASE_URL',
    create: ({ apiKey, model, baseUrl, common: c }) =>
      new GeminiLlmClient({
        apiKey,
        defaultModel: model,
        ...(baseUrl ? { baseUrl } : {}),
        ...common(c),
      }),
  },
};

/** Splits `<provider>:<model>` (only the first colon separates; model ids may contain colons). */
export function parseModelSpec(spec: string): { provider: string; model: string } {
  const colonIdx = spec.indexOf(':');
  if (colonIdx === -1) {
    throw new Error(
      `Invalid model spec "${spec}". Expected "<provider>:<model>" (e.g. "openai:gpt-5", "anthropic:claude-sonnet-4-5", "gemini:gemini-2.5-pro", "ollama:qwen2.5-coder:32b").`,
    );
  }
  const provider = spec.slice(0, colonIdx).trim().toLowerCase();
  const model = spec.slice(colonIdx + 1).trim();
  if (!provider || !model) {
    throw new Error(`Invalid model spec "${spec}". Both provider and model must be non-empty.`);
  }
  return { provider, model };
}

/**
 * Parses a `<provider>:<model>` CLI specification and instantiates the matching
 * zero-dependency native-fetch `LlmClient` using environment variables.
 */
export function createLlmClientFromSpec(
  spec: string,
  env: NodeJS.ProcessEnv = process.env,
  options: ClientFactoryOptions = {},
): ResolvedModelSpec {
  const { provider, model } = parseModelSpec(spec);
  const def = PROVIDERS[provider];
  if (!def) {
    throw new Error(
      `Unsupported LLM provider "${provider}". Supported providers: ${Object.keys(PROVIDERS).join(', ')}.`,
    );
  }

  const apiKey = def.apiKeyEnv.map((name) => env[name]).find((v) => v) ?? '';
  if (def.apiKeyEnv.length > 0 && !apiKey) {
    throw new Error(
      `${def.apiKeyEnv.join(' (or ')}${def.apiKeyEnv.length > 1 ? ')' : ''} environment variable is required for ${provider} models.`,
    );
  }

  if (options.effort !== undefined && def.supportsEffort === false) {
    throw new Error(`Provider "${provider}" does not support a reasoning-effort setting.`);
  }
  if (options.openrouterProvider !== undefined && provider !== 'openrouter') {
    throw new Error(
      `A pinned OpenRouter host was given for "${provider}:${model}", which is not an OpenRouter model.`,
    );
  }
  const requestSettings = {
    ...def.requestSettings?.(env, options.effort, options.openrouterProvider),
    ...(options.effort !== undefined && provider !== 'openrouter'
      ? { effort: options.effort }
      : {}),
  };
  return {
    judgeId: `${provider}:${model}`,
    provider,
    model,
    client: def.create({ apiKey, model, baseUrl: env[def.baseUrlEnv], env, common: options }),
    ...(Object.keys(requestSettings).length > 0 ? { requestSettings } : {}),
  };
}
