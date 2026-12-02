import crypto from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import type { LlmClient, LlmCompletionRequest, LlmCompletionResponse } from '@jittest-ts/core';

export type MockLlmHandler = (
  request: LlmCompletionRequest,
  callIndex: number,
) => string | Promise<string> | LlmCompletionResponse | Promise<LlmCompletionResponse>;

/** Deterministic in-memory LLM client for offline unit/integration tests and prompt inspection. */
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
    if (typeof out !== 'string') return out;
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
}

/**
 * Stable identity of a completion request for record/replay: model, prompts, and generation
 * parameters (transport-only fields such as timeouts and signals are excluded).
 */
export function llmRequestKey(request: LlmCompletionRequest): string {
  const canonical = JSON.stringify({
    model: request.model,
    systemPrompt: request.systemPrompt,
    userPrompt: request.userPrompt,
    temperature: request.temperature ?? null,
    maxTokens: request.maxTokens ?? null,
    jsonMode: request.jsonMode ?? false,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const LlmCompletionResponseSchema = z.object({
  provider: z.string(),
  model: z.string(),
  content: z.string(),
  usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }).optional(),
  latencyMs: z.number(),
  finishReason: z.string().optional(),
  servedBy: z.string().optional(),
});

function normalizeRecordedResponse(
  r: z.infer<typeof LlmCompletionResponseSchema>,
): LlmCompletionResponse {
  const { usage, finishReason, servedBy, ...rest } = r;
  return {
    ...rest,
    ...(usage !== undefined ? { usage } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(servedBy !== undefined ? { servedBy } : {}),
  };
}

export const LlmRecordingEntrySchema = z.object({
  key: z.string().min(1),
  model: z.string(),
  response: LlmCompletionResponseSchema,
});
export type LlmRecordingEntry = z.infer<typeof LlmRecordingEntrySchema>;

/** Decorator that records every successful completion (keyed by request) to a sink. */
export class RecordingLlmClient implements LlmClient {
  readonly provider: string;
  readonly defaultModel: string;

  constructor(
    private readonly inner: LlmClient,
    private readonly sink: (entry: LlmRecordingEntry) => void,
  ) {
    this.provider = inner.provider;
    this.defaultModel = inner.defaultModel;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const response = await this.inner.complete(request);
    this.sink({ key: llmRequestKey(request), model: request.model, response });
    return response;
  }
}

/** Appends recording entries to a JSONL file (one completion per line). */
export function createJsonlRecordingSink(filePath: string): (entry: LlmRecordingEntry) => void {
  return (entry) => {
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  };
}

/** Loads a JSONL recording produced by {@link createJsonlRecordingSink}. */
export function loadLlmRecording(filePath: string): LlmRecordingEntry[] {
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, idx) => {
      const parsed = LlmRecordingEntrySchema.safeParse(JSON.parse(line));
      if (!parsed.success) {
        throw new Error(`Invalid LLM recording entry on line ${idx + 1} of ${filePath}.`);
      }
      return parsed.data;
    });
}

type SequentialItem = string | LlmCompletionResponse;

/**
 * Deterministic replay client for benchmark reproduction.
 * - Keyed mode (`ReplayLlmClient.fromRecording`): responses are looked up by request identity,
 *   so replay is independent of call order, concurrency, and retries. Identical requests are
 *   served FIFO. A miss throws.
 * - Sequential mode (`new ReplayLlmClient([...])`): responses are returned in order.
 */
export class ReplayLlmClient implements LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  readonly calls: LlmCompletionRequest[] = [];
  private readonly sequential: readonly SequentialItem[];
  private readonly keyed: Map<string, LlmCompletionResponse[]> | undefined;
  private cursor = 0;

  constructor(
    responses: readonly SequentialItem[],
    options: {
      provider?: string;
      defaultModel?: string;
      keyed?: readonly LlmRecordingEntry[];
    } = {},
  ) {
    this.sequential = responses;
    this.provider = options.provider ?? 'replay';
    this.defaultModel = options.defaultModel ?? 'replay-model-v1';
    if (options.keyed) {
      this.keyed = new Map();
      for (const entry of options.keyed) {
        const list = this.keyed.get(entry.key) ?? [];
        list.push(normalizeRecordedResponse(entry.response));
        this.keyed.set(entry.key, list);
      }
    }
  }

  static fromRecording(
    entries: readonly LlmRecordingEntry[],
    options: { provider?: string; defaultModel?: string } = {},
  ): ReplayLlmClient {
    return new ReplayLlmClient([], { ...options, keyed: entries });
  }

  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    this.calls.push(request);
    if (this.keyed) {
      const key = llmRequestKey(request);
      const next = this.keyed.get(key)?.shift();
      return next
        ? Promise.resolve(next)
        : Promise.reject(
            new Error(
              `[replay] No recorded response for request ${key.slice(0, 12)} (model "${request.model}").`,
            ),
          );
    }

    if (this.cursor >= this.sequential.length) {
      return Promise.reject(
        new Error(
          `[replay] Exhausted all ${this.sequential.length} recorded LLM responses at call #${this.cursor + 1}.`,
        ),
      );
    }
    const item = this.sequential[this.cursor++]!;
    if (typeof item !== 'string') return Promise.resolve(item);
    return Promise.resolve({
      provider: this.provider,
      model: request.model || this.defaultModel,
      content: item,
      usage: { inputTokens: 100, outputTokens: 50 },
      latencyMs: 1,
      finishReason: 'stop',
    });
  }
}
