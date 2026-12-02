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

/**
 * Reasoning depth, mapped per provider: Anthropic `output_config.effort`, OpenAI
 * `reasoning_effort`, Gemini 4 `thinkingConfig.thinkingLevel`, OpenRouter `reasoning.effort`.
 */
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly string[]).includes(value);
}

/** OpenAI o-series and GPT-5+ (GPT-6.x, ...) are reasoning models: no sampling params. */
const OPENAI_REASONING_MODEL_RE = /^(?:o\d+(?:-|$)|gpt-(?:[5-9]|\d{2,})(?:\.|-|$))/i;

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

/**
 * Claude Opus 4.7+, Sonnet 5+, Haiku 5+, and every Fable/Mythos model reject `temperature`
 * (HTTP 400); older Claude models still accept it.
 */
const ANTHROPIC_NO_SAMPLING_RE =
  /^claude-(?:fable|mythos)|^claude-(?:opus|sonnet|haiku)-(?:[5-9]|4-(?:[7-9]|\d{2,}))/i;

export function inferAnthropicCapabilities(model: string): ModelCapabilities {
  return {
    supportsTemperature: !ANTHROPIC_NO_SAMPLING_RE.test(model),
    tokenLimitParam: 'max_tokens',
    supportsJsonMode: false,
  };
}

/** Gemini 3+ guidance is to leave sampling at defaults; Gemini 4 ignores or rejects it. */
const GEMINI_NO_SAMPLING_RE = /^gemini-(?:[3-9]|\d{2,})(?:\.|-|$)/i;

export function inferGeminiCapabilities(model: string): ModelCapabilities {
  return {
    supportsTemperature: !GEMINI_NO_SAMPLING_RE.test(model),
    tokenLimitParam: 'max_tokens',
    supportsJsonMode: true,
  };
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
