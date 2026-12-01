/** Per-model request constraints that adapters enforce before calling a provider. */
export interface ModelCapabilities {
  /** Hard output-token ceiling; requested `maxTokens` above it is clamped. */
  maxOutputTokens?: number;
  /** Whether the model accepts a `temperature` parameter (reasoning models often reject it). */
  supportsTemperature: boolean;
  /** Which request field carries the output-token limit. */
  tokenLimitParam: 'max_tokens' | 'max_completion_tokens';
  /** Whether `response_format: { type: 'json_object' }` (or equivalent) may be sent. */
  supportsJsonMode: boolean;
}

const OPENAI_REASONING_MODEL_RE = /^(?:o\d+(?:-|$)|gpt-5)/i;

/** Conservative defaults for OpenAI-compatible endpoints, inferred from the model id. */
export function inferOpenAiCapabilities(model: string): ModelCapabilities {
  const bareModel = model.slice(model.lastIndexOf('/') + 1);
  if (OPENAI_REASONING_MODEL_RE.test(bareModel)) {
    return {
      supportsTemperature: false,
      tokenLimitParam: 'max_completion_tokens',
      supportsJsonMode: true,
    };
  }
  return { supportsTemperature: true, tokenLimitParam: 'max_tokens', supportsJsonMode: true };
}

export function resolveCapabilities(
  inferred: ModelCapabilities,
  overrides: Partial<ModelCapabilities> | undefined,
): ModelCapabilities {
  return { ...inferred, ...overrides };
}

/** Clamps a requested output budget to the model's ceiling (when known). */
export function clampMaxTokens(
  requested: number | undefined,
  capabilities: ModelCapabilities,
): number | undefined {
  if (requested === undefined) return undefined;
  return capabilities.maxOutputTokens !== undefined
    ? Math.min(requested, capabilities.maxOutputTokens)
    : requested;
}
