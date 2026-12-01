export interface LlmTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmCompletionRequest {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
}

export interface LlmCompletionResponse {
  provider: string;
  model: string;
  content: string;
  usage?: LlmTokenUsage;
  latencyMs: number;
  finishReason?: string;
}

export interface LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export type FetchLike = typeof fetch;

export const DEFAULT_LLM_TIMEOUT_MS = 180_000 as const;

export interface OpenAiCompatibleClientOptions {
  apiKey: string;
  defaultModel: string;
  baseUrl?: string;
  providerName?: string;
  extraHeaders?: Record<string, string>;
  /** Optional extra top-level JSON fields merged into the request body (e.g. OpenRouter `reasoning` cap). */
  extraBody?: Record<string, unknown>;
  defaultTimeoutMs?: number;
  /** Whether to send `response_format: { type: 'json_object' }` when `jsonMode: true` (default true). */
  supportsJsonMode?: boolean;
  fetchImpl?: FetchLike;
}

function buildTimeoutSignal(timeoutMs: number | undefined): AbortSignal | undefined {
  if (timeoutMs === undefined || timeoutMs <= 0) return undefined;
  return AbortSignal.timeout(timeoutMs);
}

function wrapFetchError(provider: string, model: string, elapsedMs: number, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(`[${provider}:${model}] LLM request failed after ${elapsedMs}ms: ${msg}`);
}

/**
 * Zero-dependency OpenAI-compatible Chat Completions adapter (Node 22+ native fetch).
 * Works with OpenAI, OpenRouter, Ollama, vLLM, LiteLLM, and OpenAI-compatible gateways.
 */
export class OpenAiCompatibleLlmClient implements LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly extraBody: Record<string, unknown>;
  private readonly defaultTimeoutMs: number;
  private readonly supportsJsonMode: boolean;
  private readonly fetchImpl: FetchLike;

  constructor(options: OpenAiCompatibleClientOptions) {
    this.provider = options.providerName ?? 'openai';
    this.defaultModel = options.defaultModel;
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.extraHeaders = options.extraHeaders ?? {};
    this.extraBody = options.extraBody ?? {};
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.supportsJsonMode = options.supportsJsonMode ?? true;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const model = request.model || this.defaultModel;
    const body: Record<string, unknown> = {
      ...this.extraBody,
      model,
      messages: [
        { role: 'system', content: request.systemPrompt },
        { role: 'user', content: request.userPrompt },
      ],
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(request.jsonMode && this.supportsJsonMode
        ? { response_format: { type: 'json_object' } }
        : {}),
    };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...this.extraHeaders,
    };

    const signal = buildTimeoutSignal(request.timeoutMs ?? this.defaultTimeoutMs);
    let data: {
      model?: string;
      choices?: { message?: { content?: string | null }; finish_reason?: string | null }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} from /chat/completions: ${errText.slice(0, 400)}`);
      }

      data = (await res.json()) as typeof data;
    } catch (err) {
      throw wrapFetchError(this.provider, model, Date.now() - start, err);
    }

    const first = data.choices?.[0];
    const content = first?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      const reason = first?.finish_reason ? ` (finish_reason=${first.finish_reason})` : '';
      throw new Error(
        `[${this.provider}:${model}] Empty or missing string content in completion response${reason}.`,
      );
    }

    const usage =
      data.usage?.prompt_tokens !== undefined && data.usage.completion_tokens !== undefined
        ? {
            inputTokens: data.usage.prompt_tokens,
            outputTokens: data.usage.completion_tokens,
          }
        : undefined;

    return {
      provider: this.provider,
      model: data.model ?? model,
      content,
      ...(usage !== undefined ? { usage } : {}),
      latencyMs: Math.max(0, Date.now() - start),
      ...(first?.finish_reason ? { finishReason: first.finish_reason } : {}),
    };
  }
}

export interface AnthropicClientOptions {
  apiKey: string;
  defaultModel: string;
  baseUrl?: string;
  anthropicVersion?: string;
  defaultTimeoutMs?: number;
  fetchImpl?: FetchLike;
}

/**
 * Zero-dependency Anthropic Messages API adapter (Node 22+ native fetch).
 */
export class AnthropicLlmClient implements LlmClient {
  readonly provider = 'anthropic';
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly anthropicVersion: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: AnthropicClientOptions) {
    this.defaultModel = options.defaultModel;
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    this.anthropicVersion = options.anthropicVersion ?? '2023-06-01';
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const model = request.model || this.defaultModel;
    const body: Record<string, unknown> = {
      model,
      max_tokens: request.maxTokens ?? 4096,
      system: request.systemPrompt,
      messages: [{ role: 'user', content: request.userPrompt }],
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };

    const signal = buildTimeoutSignal(request.timeoutMs ?? this.defaultTimeoutMs);
    let data: {
      model?: string;
      content?: { type?: string; text?: string }[];
      stop_reason?: string | null;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': this.anthropicVersion,
        },
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} from /messages: ${errText.slice(0, 400)}`);
      }

      data = (await res.json()) as typeof data;
    } catch (err) {
      throw wrapFetchError(this.provider, model, Date.now() - start, err);
    }

    const textBlocks = (data.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text!);
    if (textBlocks.length === 0) {
      throw new Error('[anthropic] Missing text block in /messages response.');
    }

    const usage =
      data.usage?.input_tokens !== undefined && data.usage.output_tokens !== undefined
        ? {
            inputTokens: data.usage.input_tokens,
            outputTokens: data.usage.output_tokens,
          }
        : undefined;

    return {
      provider: this.provider,
      model: data.model ?? model,
      content: textBlocks.join('\n'),
      ...(usage !== undefined ? { usage } : {}),
      latencyMs: Math.max(0, Date.now() - start),
      ...(data.stop_reason ? { finishReason: data.stop_reason } : {}),
    };
  }
}

export interface GeminiClientOptions {
  apiKey: string;
  defaultModel: string;
  baseUrl?: string;
  defaultTimeoutMs?: number;
  fetchImpl?: FetchLike;
}

/**
 * Zero-dependency Google Gemini generateContent API adapter (Node 22+ native fetch).
 */
export class GeminiLlmClient implements LlmClient {
  readonly provider = 'gemini';
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: GeminiClientOptions) {
    this.defaultModel = options.defaultModel;
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(
      /\/+$/,
      '',
    );
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const model = request.model || this.defaultModel;
    const generationConfig: Record<string, unknown> = {
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
      ...(request.jsonMode ? { responseMimeType: 'application/json' } : {}),
    };

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: request.systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: request.userPrompt }] }],
      ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    };

    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const signal = buildTimeoutSignal(request.timeoutMs ?? this.defaultTimeoutMs);
    let data: {
      candidates?: {
        content?: { parts?: { text?: string }[] };
        finishReason?: string;
      }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} from generateContent: ${errText.slice(0, 400)}`);
      }

      data = (await res.json()) as typeof data;
    } catch (err) {
      throw wrapFetchError(this.provider, model, Date.now() - start, err);
    }

    const first = data.candidates?.[0];
    const parts = (first?.content?.parts ?? [])
      .map((p) => p.text)
      .filter((t): t is string => typeof t === 'string');
    if (parts.length === 0) {
      throw new Error('[gemini] Missing text parts in generateContent response.');
    }

    const usage =
      data.usageMetadata?.promptTokenCount !== undefined &&
      data.usageMetadata.candidatesTokenCount !== undefined
        ? {
            inputTokens: data.usageMetadata.promptTokenCount,
            outputTokens: data.usageMetadata.candidatesTokenCount,
          }
        : undefined;

    return {
      provider: this.provider,
      model,
      content: parts.join('\n'),
      ...(usage !== undefined ? { usage } : {}),
      latencyMs: Math.max(0, Date.now() - start),
      ...(first?.finishReason ? { finishReason: first.finishReason } : {}),
    };
  }
}

export type MockLlmHandler = (
  request: LlmCompletionRequest,
  callIndex: number,
) => string | Promise<string> | LlmCompletionResponse | Promise<LlmCompletionResponse>;

/**
 * Deterministic in-memory LLM client for offline unit/integration tests and prompt inspection.
 */
export class MockLlmClient implements LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  readonly calls: LlmCompletionRequest[] = [];
  private readonly handler: MockLlmHandler;

  constructor(handler: MockLlmHandler, options: { provider?: string; defaultModel?: string } = {}) {
    this.handler = handler;
    this.provider = options.provider ?? 'mock';
    this.defaultModel = options.defaultModel ?? 'mock-model-v1';
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const idx = this.calls.length;
    this.calls.push(request);
    const out = await this.handler(request, idx);
    if (typeof out === 'string') {
      return {
        provider: this.provider,
        model: request.model || this.defaultModel,
        content: out,
        usage: {
          inputTokens: Math.ceil((request.systemPrompt.length + request.userPrompt.length) / 4),
          outputTokens: Math.ceil(out.length / 4),
        },
        latencyMs: 1,
        finishReason: 'stop',
      };
    }
    return out;
  }
}

/**
 * Sequential replay client for deterministic Phase 4 benchmark reproduction.
 */
export class ReplayLlmClient implements LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  readonly calls: LlmCompletionRequest[] = [];
  private readonly responses: readonly (string | LlmCompletionResponse)[];
  private cursor = 0;

  constructor(
    responses: readonly (string | LlmCompletionResponse)[],
    options: { provider?: string; defaultModel?: string } = {},
  ) {
    this.responses = responses;
    this.provider = options.provider ?? 'replay';
    this.defaultModel = options.defaultModel ?? 'replay-model-v1';
  }

  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    this.calls.push(request);
    if (this.cursor >= this.responses.length) {
      return Promise.reject(
        new Error(
          `[replay] Exhausted all ${this.responses.length} recorded LLM responses at call #${this.cursor + 1}.`,
        ),
      );
    }
    const item = this.responses[this.cursor++]!;
    if (typeof item === 'string') {
      return Promise.resolve({
        provider: this.provider,
        model: request.model || this.defaultModel,
        content: item,
        usage: { inputTokens: 100, outputTokens: 50 },
        latencyMs: 1,
        finishReason: 'stop',
      });
    }
    return Promise.resolve(item);
  }
}
