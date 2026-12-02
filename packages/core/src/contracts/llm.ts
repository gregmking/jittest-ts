/**
 * Model-agnostic LLM contract (ADR-007). Concrete provider adapters, retries, and
 * record/replay live in `@jittest-ts/llm`; pipeline stages depend only on this interface.
 */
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
  /** Cooperative cancellation (e.g. Ctrl-C); aborts in-flight HTTP requests and retries. */
  signal?: AbortSignal;
}

export interface LlmCompletionResponse {
  provider: string;
  model: string;
  content: string;
  usage?: LlmTokenUsage;
  latencyMs: number;
  finishReason?: string;
  /**
   * The upstream host that actually served the request when the provider is a router
   * (e.g. OpenRouter's `provider` field), so pinned-host runs can be audited.
   */
  servedBy?: string;
}

export interface LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export const DEFAULT_LLM_TIMEOUT_MS = 180_000 as const;
