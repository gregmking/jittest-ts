import {
  DEFAULT_LLM_TIMEOUT_MS,
  type LlmClient,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmTokenUsage,
} from '@jittest-ts/core';
import { z } from 'zod';
import {
  clampMaxTokens,
  inferOpenAiCapabilities,
  resolveCapabilities,
  type ModelCapabilities,
} from './capabilities.js';
import { postJson, type FetchLike, type RetryPolicy } from './http.js';

export type { FetchLike } from './http.js';

interface CommonClientOptions {
  apiKey: string;
  defaultModel: string;
  baseUrl?: string;
  defaultTimeoutMs?: number;
  fetchImpl?: FetchLike;
  retry?: Partial<RetryPolicy>;
  /** Overrides for model request constraints (token ceiling, temperature support, ...). */
  capabilities?: Partial<ModelCapabilities>;
}

function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

function usageOf(input: number | undefined, output: number | undefined): LlmTokenUsage | undefined {
  return input !== undefined && output !== undefined
    ? { inputTokens: input, outputTokens: output }
    : undefined;
}

function buildResponse(
  provider: string,
  model: string,
  content: string,
  start: number,
  usage: LlmTokenUsage | undefined,
  finishReason: string | null | undefined,
): LlmCompletionResponse {
  return {
    provider,
    model,
    content,
    ...(usage !== undefined ? { usage } : {}),
    latencyMs: Math.max(0, Date.now() - start),
    ...(finishReason ? { finishReason } : {}),
  };
}

abstract class BaseHttpLlmClient implements LlmClient {
  abstract readonly provider: string;
  readonly defaultModel: string;
  protected readonly apiKey: string;
  protected readonly defaultTimeoutMs: number;
  protected readonly fetchImpl: FetchLike;
  protected readonly retry: Partial<RetryPolicy> | undefined;
  protected readonly capabilityOverrides: Partial<ModelCapabilities> | undefined;

  constructor(options: CommonClientOptions) {
    this.defaultModel = options.defaultModel;
    this.apiKey = options.apiKey;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retry = options.retry;
    this.capabilityOverrides = options.capabilities;
  }

  protected transport(request: LlmCompletionRequest, model: string) {
    return {
      provider: this.provider,
      model,
      fetchImpl: this.fetchImpl,
      timeoutMs: request.timeoutMs ?? this.defaultTimeoutMs,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(this.retry !== undefined ? { retry: this.retry } : {}),
    };
  }

  abstract complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

// ---------------------------------------------------------------------------------------------
// OpenAI-compatible Chat Completions
// ---------------------------------------------------------------------------------------------

const OpenAiResponseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullish() }).passthrough().optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
  usage: z
    .object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional() })
    .nullish(),
});

export interface OpenAiCompatibleClientOptions extends CommonClientOptions {
  providerName?: string;
  extraHeaders?: Record<string, string>;
  /** Extra top-level JSON fields merged into the request body (e.g. OpenRouter `reasoning` cap). */
  extraBody?: Record<string, unknown>;
  /** Whether to send `response_format: { type: 'json_object' }` when `jsonMode: true` (default true). */
  supportsJsonMode?: boolean;
}

/**
 * Zero-dependency OpenAI-compatible Chat Completions adapter (Node 22+ native fetch).
 * Works with OpenAI, OpenRouter, Ollama, vLLM, LiteLLM, and OpenAI-compatible gateways.
 */
export class OpenAiCompatibleLlmClient extends BaseHttpLlmClient {
  readonly provider: string;
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly extraBody: Record<string, unknown>;
  private readonly supportsJsonMode: boolean;

  constructor(options: OpenAiCompatibleClientOptions) {
    super(options);
    this.provider = options.providerName ?? 'openai';
    this.baseUrl = trimTrailingSlashes(options.baseUrl ?? 'https://api.openai.com/v1');
    this.extraHeaders = options.extraHeaders ?? {};
    this.extraBody = options.extraBody ?? {};
    this.supportsJsonMode = options.supportsJsonMode ?? true;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const model = request.model || this.defaultModel;
    const caps = resolveCapabilities(inferOpenAiCapabilities(model), {
      supportsJsonMode: this.supportsJsonMode,
      ...this.capabilityOverrides,
    });
    const maxTokens = clampMaxTokens(request.maxTokens, caps);

    const data = await postJson({
      ...this.transport(request, model),
      url: `${this.baseUrl}/chat/completions`,
      headers: {
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        ...this.extraHeaders,
      },
      body: {
        ...this.extraBody,
        model,
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: request.userPrompt },
        ],
        ...(request.temperature !== undefined && caps.supportsTemperature
          ? { temperature: request.temperature }
          : {}),
        ...(maxTokens !== undefined ? { [caps.tokenLimitParam]: maxTokens } : {}),
        ...(request.jsonMode && caps.supportsJsonMode
          ? { response_format: { type: 'json_object' } }
          : {}),
      },
      schema: OpenAiResponseSchema,
    });

    const first = data.choices?.[0];
    const content = first?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      const reason = first?.finish_reason ? ` (finish_reason=${first.finish_reason})` : '';
      throw new Error(
        `[${this.provider}:${model}] Empty or missing string content in completion response${reason}.`,
      );
    }
    return buildResponse(
      this.provider,
      data.model ?? model,
      content,
      start,
      usageOf(data.usage?.prompt_tokens, data.usage?.completion_tokens),
      first?.finish_reason,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------------------------

const AnthropicResponseSchema = z.object({
  model: z.string().optional(),
  content: z
    .array(z.object({ type: z.string().optional(), text: z.string().optional() }))
    .optional(),
  stop_reason: z.string().nullish(),
  usage: z
    .object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() })
    .nullish(),
});

export interface AnthropicClientOptions extends CommonClientOptions {
  anthropicVersion?: string;
}

const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;

/** Zero-dependency Anthropic Messages API adapter (Node 22+ native fetch). */
export class AnthropicLlmClient extends BaseHttpLlmClient {
  readonly provider = 'anthropic';
  private readonly baseUrl: string;
  private readonly anthropicVersion: string;

  constructor(options: AnthropicClientOptions) {
    super(options);
    this.baseUrl = trimTrailingSlashes(options.baseUrl ?? 'https://api.anthropic.com/v1');
    this.anthropicVersion = options.anthropicVersion ?? '2023-06-01';
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const model = request.model || this.defaultModel;
    const caps = resolveCapabilities(
      { supportsTemperature: true, tokenLimitParam: 'max_tokens', supportsJsonMode: false },
      this.capabilityOverrides,
    );

    const data = await postJson({
      ...this.transport(request, model),
      url: `${this.baseUrl}/messages`,
      headers: { 'x-api-key': this.apiKey, 'anthropic-version': this.anthropicVersion },
      body: {
        model,
        max_tokens: clampMaxTokens(request.maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS, caps),
        system: request.systemPrompt,
        messages: [{ role: 'user', content: request.userPrompt }],
        ...(request.temperature !== undefined && caps.supportsTemperature
          ? { temperature: request.temperature }
          : {}),
      },
      schema: AnthropicResponseSchema,
    });

    const textBlocks = (data.content ?? [])
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text ?? '');
    if (textBlocks.length === 0) {
      throw new Error(`[anthropic:${model}] Missing text block in /messages response.`);
    }
    return buildResponse(
      this.provider,
      data.model ?? model,
      textBlocks.join('\n'),
      start,
      usageOf(data.usage?.input_tokens, data.usage?.output_tokens),
      data.stop_reason,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Google Gemini generateContent
// ---------------------------------------------------------------------------------------------

const GeminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional() })).optional() })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().optional(),
      candidatesTokenCount: z.number().optional(),
    })
    .optional(),
});

export type GeminiClientOptions = CommonClientOptions;

/** Zero-dependency Google Gemini generateContent API adapter (Node 22+ native fetch). */
export class GeminiLlmClient extends BaseHttpLlmClient {
  readonly provider = 'gemini';
  private readonly baseUrl: string;

  constructor(options: GeminiClientOptions) {
    super(options);
    this.baseUrl = trimTrailingSlashes(
      options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta',
    );
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const start = Date.now();
    const model = request.model || this.defaultModel;
    const caps = resolveCapabilities(
      { supportsTemperature: true, tokenLimitParam: 'max_tokens', supportsJsonMode: true },
      this.capabilityOverrides,
    );
    const maxTokens = clampMaxTokens(request.maxTokens, caps);
    const generationConfig: Record<string, unknown> = {
      ...(request.temperature !== undefined && caps.supportsTemperature
        ? { temperature: request.temperature }
        : {}),
      ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
      ...(request.jsonMode && caps.supportsJsonMode
        ? { responseMimeType: 'application/json' }
        : {}),
    };

    const data = await postJson({
      ...this.transport(request, model),
      url: `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
      headers: { 'x-goog-api-key': this.apiKey },
      body: {
        systemInstruction: { parts: [{ text: request.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: request.userPrompt }] }],
        ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
      },
      schema: GeminiResponseSchema,
    });

    const first = data.candidates?.[0];
    const parts = (first?.content?.parts ?? [])
      .map((p) => p.text)
      .filter((t): t is string => typeof t === 'string');
    if (parts.length === 0) {
      throw new Error(`[gemini:${model}] Missing text parts in generateContent response.`);
    }
    return buildResponse(
      this.provider,
      model,
      parts.join('\n'),
      start,
      usageOf(data.usageMetadata?.promptTokenCount, data.usageMetadata?.candidatesTokenCount),
      first?.finishReason,
    );
  }
}
