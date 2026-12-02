import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AnthropicLlmClient,
  anthropicApiBase,
  GeminiLlmClient,
  LlmRefusalError,
  MockLlmClient,
  OpenAiCompatibleLlmClient,
  RecordingLlmClient,
  ReplayLlmClient,
  createJsonlRecordingSink,
  inferAnthropicCapabilities,
  inferGeminiCapabilities,
  inferOpenAiCapabilities,
  llmRequestKey,
  loadLlmRecording,
  parseRetryAfter,
  type LlmRecordingEntry,
} from './index.js';

describe('LlmClient adapters', () => {
  it('formats requests and parses responses for OpenAI-compatible, Anthropic, and Gemini clients', async () => {
    const openaiClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'gpt-test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-test',
            choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 8 },
          }),
          { status: 200 },
        ),
    });
    const oaiRes = await openaiClient.complete({
      model: 'gpt-test',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      jsonMode: true,
    });
    expect(oaiRes.content).toBe('{"ok":true}');
    expect(oaiRes.usage).toEqual({ inputTokens: 12, outputTokens: 8 });

    const anthropicClient = new AnthropicLlmClient({
      apiKey: 'ant-test',
      defaultModel: 'claude-test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'claude-test',
            content: [{ type: 'text', text: '{"ok":"anthropic"}' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 20, output_tokens: 10 },
          }),
          { status: 200 },
        ),
    });
    const antRes = await anthropicClient.complete({
      model: 'claude-test',
      systemPrompt: 'sys',
      userPrompt: 'usr',
    });
    expect(antRes.content).toBe('{"ok":"anthropic"}');
    expect(antRes.usage).toEqual({ inputTokens: 20, outputTokens: 10 });

    let gemUrl = '';
    let gemApiKeyHeader = '';
    const geminiClient = new GeminiLlmClient({
      apiKey: 'gem-test',
      defaultModel: 'gemini-test',
      fetchImpl: async (input, init) => {
        gemUrl = String(input);
        gemApiKeyHeader = String(
          (init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'] ?? '',
        );
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: '{"ok":"gemini"}' }] }, finishReason: 'STOP' },
            ],
            usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 6 },
          }),
          { status: 200 },
        );
      },
    });
    const gemRes = await geminiClient.complete({
      model: 'gemini-test',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      jsonMode: true,
    });
    expect(gemUrl).not.toContain('gem-test');
    expect(gemApiKeyHeader).toBe('gem-test');
    expect(gemRes.content).toBe('{"ok":"gemini"}');
    expect(gemRes.usage).toEqual({ inputTokens: 15, outputTokens: 6 });

    // Contextual error wrapping includes provider + model when fetch rejects/aborts
    const abortClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'deepseek-test',
      providerName: 'openrouter',
      defaultTimeoutMs: 5000,
      fetchImpl: async () => {
        throw new Error('The operation was aborted due to timeout');
      },
    });
    await expect(
      abortClient.complete({ model: 'deepseek-test', systemPrompt: 's', userPrompt: 'u' }),
    ).rejects.toThrow(
      /\[openrouter:deepseek-test\] LLM request failed after \d+ms: The operation was aborted/,
    );

    // Body-read timeout (after 200 OK headers) must also be wrapped with provider + model context
    const bodyAbortClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'deepseek-test',
      providerName: 'openrouter',
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('The operation was aborted due to timeout');
          },
          text: async () => '',
        }) as unknown as Response,
    });
    await expect(
      bodyAbortClient.complete({ model: 'deepseek-test', systemPrompt: 's', userPrompt: 'u' }),
    ).rejects.toThrow(
      /\[openrouter:deepseek-test\] LLM request failed after \d+ms: The operation was aborted/,
    );

    // supportsJsonMode: false omits response_format and extraBody merges custom fields
    let capturedBody = '';
    const noJsonModeClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'deepseek-test',
      providerName: 'openrouter',
      supportsJsonMode: false,
      extraBody: { reasoning: { max_tokens: 2000 } },
      fetchImpl: async (_url, init) => {
        capturedBody = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            model: 'deepseek-test',
            choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        );
      },
    });
    await noJsonModeClient.complete({
      model: 'deepseek-test',
      systemPrompt: 's',
      userPrompt: 'u',
      jsonMode: true,
    });
    const parsedReq = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(parsedReq).not.toHaveProperty('response_format');
    expect(parsedReq.reasoning).toEqual({ max_tokens: 2000 });
  });

  it('supports MockLlmClient and ReplayLlmClient deterministically', async () => {
    const mock = new MockLlmClient((req) => `echo:${req.userPrompt}`);
    const r1 = await mock.complete({ model: 'm', systemPrompt: 's', userPrompt: 'hello' });
    expect(r1.content).toBe('echo:hello');
    expect(mock.calls).toHaveLength(1);

    const replay = new ReplayLlmClient(['first', 'second']);
    expect(
      (await replay.complete({ model: 'r', systemPrompt: 's', userPrompt: '1' })).content,
    ).toBe('first');
    expect(
      (await replay.complete({ model: 'r', systemPrompt: 's', userPrompt: '2' })).content,
    ).toBe('second');
    await expect(
      replay.complete({ model: 'r', systemPrompt: 's', userPrompt: '3' }),
    ).rejects.toThrow(/Exhausted all 2 recorded LLM responses/);
  });
});

describe('transport resilience', () => {
  const okBody = {
    model: 'gpt-4o',
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  };

  it('retries 429/503 with Retry-After and succeeds', async () => {
    let calls = 0;
    const client = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'gpt-4o',
      retry: { baseDelayMs: 1, maxDelayMs: 5 },
      fetchImpl: async () => {
        calls++;
        if (calls === 1)
          return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
        if (calls === 2) return new Response('busy', { status: 503 });
        return new Response(JSON.stringify(okBody), { status: 200 });
      },
    });
    const res = await client.complete({ model: 'gpt-4o', systemPrompt: 's', userPrompt: 'u' });
    expect(res.content).toBe('ok');
    expect(calls).toBe(3);
  });

  it('does not retry non-transient errors and gives up after maxRetries', async () => {
    let calls = 0;
    const client = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'gpt-4o',
      retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 },
      fetchImpl: async () => {
        calls++;
        return new Response('bad request', { status: 400 });
      },
    });
    await expect(
      client.complete({ model: 'gpt-4o', systemPrompt: 's', userPrompt: 'u' }),
    ).rejects.toThrow(/HTTP 400 from \/v1\/chat\/completions/);
    expect(calls).toBe(1);

    calls = 0;
    const flaky = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'gpt-4o',
      retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 },
      fetchImpl: async () => {
        calls++;
        throw new TypeError('fetch failed');
      },
    });
    await expect(
      flaky.complete({ model: 'gpt-4o', systemPrompt: 's', userPrompt: 'u' }),
    ).rejects.toThrow(/fetch failed/);
    expect(calls).toBe(3);
  });

  it('rejects malformed response shapes instead of trusting a cast', async () => {
    const client = new AnthropicLlmClient({
      apiKey: 'k',
      defaultModel: 'claude-x',
      fetchImpl: async () =>
        new Response(JSON.stringify({ content: 'not-an-array' }), { status: 200 }),
    });
    await expect(
      client.complete({ model: 'claude-x', systemPrompt: 's', userPrompt: 'u' }),
    ).rejects.toThrow(/Unexpected response shape/);
  });

  it('aborts in-flight requests via the request signal', async () => {
    const controller = new AbortController();
    const client = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'gpt-4o',
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    });
    const pending = client.complete({
      model: 'gpt-4o',
      systemPrompt: 's',
      userPrompt: 'u',
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe('model capabilities', () => {
  it('omits temperature and uses max_completion_tokens for reasoning models, clamping budgets', async () => {
    let body: Record<string, unknown> = {};
    const client = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'o4-mini',
      capabilities: { maxOutputTokens: 1000 },
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] }),
          { status: 200 },
        );
      },
    });
    await client.complete({
      model: 'o4-mini',
      systemPrompt: 's',
      userPrompt: 'u',
      temperature: 0.2,
      maxTokens: 24_000,
    });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body.max_completion_tokens).toBe(1000);
    expect(inferOpenAiCapabilities('openai/gpt-5.1').supportsTemperature).toBe(false);
    expect(inferOpenAiCapabilities('gpt-4o').tokenLimitParam).toBe('max_tokens');
  });
});

describe('record / keyed replay', () => {
  it('replays recorded responses by request identity regardless of call order', async () => {
    const recorded: LlmRecordingEntry[] = [];
    const live = new MockLlmClient((req) => `answer:${req.userPrompt}`);
    const recorder = new RecordingLlmClient(live, (e) => recorded.push(e));
    await recorder.complete({ model: 'm', systemPrompt: 's', userPrompt: 'A' });
    await recorder.complete({ model: 'm', systemPrompt: 's', userPrompt: 'B' });
    expect(recorded).toHaveLength(2);

    const replay = ReplayLlmClient.fromRecording(recorded);
    expect(
      (await replay.complete({ model: 'm', systemPrompt: 's', userPrompt: 'B' })).content,
    ).toBe('answer:B');
    expect(
      (await replay.complete({ model: 'm', systemPrompt: 's', userPrompt: 'A' })).content,
    ).toBe('answer:A');
    await expect(
      replay.complete({ model: 'm', systemPrompt: 's', userPrompt: 'A' }),
    ).rejects.toThrow(/No recorded response/);
    expect(llmRequestKey({ model: 'm', systemPrompt: 's', userPrompt: 'A', timeoutMs: 5 })).toBe(
      llmRequestKey({ model: 'm', systemPrompt: 's', userPrompt: 'A' }),
    );
  });

  it('round-trips a JSONL recording file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jt-llm-rec-'));
    try {
      const file = path.join(dir, 'rec.jsonl');
      const recorder = new RecordingLlmClient(
        new MockLlmClient(() => 'hi'),
        createJsonlRecordingSink(file),
      );
      await recorder.complete({ model: 'm', systemPrompt: 's', userPrompt: 'q' });
      const entries = loadLlmRecording(file);
      expect(entries).toHaveLength(1);
      const replay = ReplayLlmClient.fromRecording(entries);
      expect(
        (await replay.complete({ model: 'm', systemPrompt: 's', userPrompt: 'q' })).content,
      ).toBe('hi');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('cancellation during retry backoff', () => {
  it('wraps an abort that happens while backing off with provider/model context', async () => {
    const controller = new AbortController();
    const client = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'gpt-4o',
      retry: { maxRetries: 3, baseDelayMs: 10_000, maxDelayMs: 10_000 },
      fetchImpl: async () => {
        setTimeout(() => {
          controller.abort(new DOMException('cancelled by user', 'AbortError'));
        }, 20);
        return new Response('busy', { status: 503, headers: { 'retry-after': '10' } });
      },
    });
    const err = await client
      .complete({ model: 'gpt-4o', systemPrompt: 's', userPrompt: 'u', signal: controller.signal })
      .catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(
      /^\[openai:gpt-4o\] LLM request failed after \d+ms: cancelled by user/,
    );
    expect((err as Error).name).toBe('AbortError');
  });
});

describe('current-generation model request shapes (v0.3 adapter fixes)', () => {
  /** Captures the JSON body of each request and answers with `reply`. */
  function capture(reply: unknown): { bodies: Record<string, unknown>[]; fetchImpl: typeof fetch } {
    const bodies: Record<string, unknown>[] = [];
    return {
      bodies,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify(reply), { status: 200 });
      },
    };
  }
  // An empty model falls back to the client's default model.
  const req = { model: '', systemPrompt: 's', userPrompt: 'u', temperature: 0, maxTokens: 1000 };
  const claudeOk = {
    model: 'm',
    content: [
      { type: 'thinking', thinking: '' },
      { type: 'text', text: '{"ok":true}' },
    ],
    stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 7 },
  };

  it('infers which models reject sampling parameters', () => {
    for (const m of [
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-4-7',
      'claude-mythos-5-2',
    ]) {
      expect(inferAnthropicCapabilities(m).supportsTemperature, m).toBe(false);
    }
    for (const m of ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5']) {
      expect(inferAnthropicCapabilities(m).supportsTemperature, m).toBe(true);
    }
    for (const m of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-5', 'openai/gpt-6.2-sol']) {
      expect(inferOpenAiCapabilities(m), m).toMatchObject({
        supportsTemperature: false,
        tokenLimitParam: 'max_completion_tokens',
      });
    }
    expect(inferOpenAiCapabilities('gpt-4.1').supportsTemperature).toBe(true);
    expect(inferGeminiCapabilities('gemini-4-neon').supportsTemperature).toBe(false);
    expect(inferGeminiCapabilities('gemini-2.5-flash-lite').supportsTemperature).toBe(true);
  });

  it('sends effort and no temperature to current Claude models; keeps temperature on older ones', async () => {
    const { bodies, fetchImpl } = capture(claudeOk);
    const opus = new AnthropicLlmClient({
      apiKey: 'k',
      defaultModel: 'claude-opus-5-5',
      effort: 'high',
      fetchImpl,
    });
    const res = await opus.complete({ ...req, model: 'claude-opus-5-5' });
    expect(res.content).toBe('{"ok":true}');
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]).toMatchObject({ output_config: { effort: 'high' } });

    const haiku45 = new AnthropicLlmClient({
      apiKey: 'k',
      defaultModel: 'claude-haiku-4-5',
      fetchImpl,
    });
    await haiku45.complete({ ...req, model: 'claude-haiku-4-5' });
    expect(bodies[1]).toMatchObject({ temperature: 0 });
    expect(bodies[1]).not.toHaveProperty('output_config');
  });

  it('turns a Claude refusal into a typed LlmRefusalError with its category', async () => {
    const { fetchImpl } = capture({
      content: [],
      stop_reason: 'refusal',
      stop_details: { category: 'cyber', explanation: 'declined' },
    });
    const client = new AnthropicLlmClient({
      apiKey: 'k',
      defaultModel: 'claude-opus-5-5',
      fetchImpl,
    });
    const err = await client.complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmRefusalError);
    expect((err as LlmRefusalError).category).toBe('cyber');
  });

  it('sends reasoning_effort and max_completion_tokens to GPT-6.2, and surfaces refusals', async () => {
    const { bodies, fetchImpl } = capture({
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
    });
    const sol = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'gpt-6.2-sol',
      effort: 'medium',
      fetchImpl,
    });
    await sol.complete({ ...req, model: 'gpt-6.2-sol' });
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'medium', max_completion_tokens: 1000 });
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]).not.toHaveProperty('max_tokens');

    // OpenRouter carries effort in `reasoning`, never `reasoning_effort`.
    const router = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'x',
      providerName: 'openrouter',
      effort: 'high',
      extraBody: { reasoning: { effort: 'high' } },
      fetchImpl,
    });
    await router.complete({ ...req, model: 'moonshotai/kimi-k3.1-pro' });
    expect(bodies[1]).not.toHaveProperty('reasoning_effort');
    expect(bodies[1]).toMatchObject({ reasoning: { effort: 'high' } });

    const refused = capture({
      choices: [{ message: { content: null, refusal: 'I cannot help' } }],
    });
    const client = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'gpt-6.2-sol',
      fetchImpl: refused.fetchImpl,
    });
    await expect(client.complete(req)).rejects.toBeInstanceOf(LlmRefusalError);
  });

  it('sends Gemini 4 thinking levels without temperature and bills thinking tokens as output', async () => {
    const { bodies, fetchImpl } = capture({
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 30 },
    });
    const neon = new GeminiLlmClient({
      apiKey: 'k',
      defaultModel: 'gemini-4-neon',
      effort: 'xhigh',
      fetchImpl,
    });
    const res = await neon.complete({ ...req, model: 'gemini-4-neon' });
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 34 });
    const config = bodies[0]?.generationConfig as Record<string, unknown>;
    expect(config).toMatchObject({
      thinkingConfig: { thinkingLevel: 'XHIGH' },
      maxOutputTokens: 1000,
    });
    expect(config).not.toHaveProperty('temperature');

    const maxEffort = new GeminiLlmClient({
      apiKey: 'k',
      defaultModel: 'gemini-4-neon',
      effort: 'max',
      fetchImpl,
    });
    await expect(maxEffort.complete(req)).rejects.toThrow(
      /not supported by Gemini thinking levels/,
    );

    const blocked = capture({ candidates: [{ finishReason: 'SAFETY' }] });
    const safety = new GeminiLlmClient({
      apiKey: 'k',
      defaultModel: 'gemini-4-neon',
      fetchImpl: blocked.fetchImpl,
    });
    const err = await safety.complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmRefusalError);
    expect((err as LlmRefusalError).category).toBe('SAFETY');
  });
});

describe('Anthropic base URL convention', () => {
  it('accepts ANTHROPIC_BASE_URL with or without /v1, as the Anthropic SDKs do', async () => {
    expect(anthropicApiBase('https://api.anthropic.com')).toBe('https://api.anthropic.com/v1');
    expect(anthropicApiBase('https://api.anthropic.com/')).toBe('https://api.anthropic.com/v1');
    expect(anthropicApiBase('https://api.anthropic.com/v1')).toBe('https://api.anthropic.com/v1');
    expect(anthropicApiBase('https://gw.example.com/anthropic')).toBe(
      'https://gw.example.com/anthropic/v1',
    );

    const urls: string[] = [];
    const client = new AnthropicLlmClient({
      apiKey: 'k',
      defaultModel: 'claude-opus-5-5',
      baseUrl: 'https://api.anthropic.com',
      fetchImpl: async (url) => {
        urls.push(String(url));
        return new Response(
          JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
          { status: 200 },
        );
      },
    });
    await client.complete({ model: '', systemPrompt: 's', userPrompt: 'u' });
    expect(urls).toEqual(['https://api.anthropic.com/v1/messages']);
  });
});

describe('served-host capture (OpenRouter)', () => {
  it('records the upstream host and keeps it through record/replay', async () => {
    const client = new OpenAiCompatibleLlmClient({
      apiKey: 'k',
      defaultModel: 'deepseek/deepseek-v4.1-flash-1017',
      providerName: 'openrouter',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            provider: 'DeepInfra',
            choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        ),
    });
    const entries: LlmRecordingEntry[] = [];
    const recorder = new RecordingLlmClient(client, (e) => entries.push(e));
    const request = { model: '', systemPrompt: 's', userPrompt: 'u' };
    expect((await recorder.complete(request)).servedBy).toBe('DeepInfra');
    const replay = ReplayLlmClient.fromRecording(entries);
    expect((await replay.complete(request)).servedBy).toBe('DeepInfra');
  });
});
