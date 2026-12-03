---
title: Configuration reference
description: Schema and precedence rules for jittest.config.json.
---

`jittest.config.json` stores non-secret run settings. When `--config` is not passed, `jittest-ts`
loads `jittest.config.json` **from the `--base` commit**, never from the working tree or PR head,
so a PR cannot relax its own verification.

The schema is strict: unknown keys fail validation loudly rather than being ignored.

**Precedence:** built-in defaults < `jittest.config.json` < CLI flags / explicit Action inputs.

## Example

```json
{
  "generatorModel": "anthropic:claude-opus-5-5",
  "judges": ["openai:gpt-6.2-sol", "gemini:gemini-4-hydrogen"],
  "strategy": "both",
  "maxCandidates": 6,
  "confirm": 2,
  "generatorEffort": "high",
  "judgeEffort": "medium",
  "sandbox": "docker",
  "rubfake": {
    "disabledRules": ["RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT"]
  }
}
```

## Keys

### Models and generation

| Key | Type | Description |
| :--- | :--- | :--- |
| `generatorModel` | `string` | Provider-prefixed generator spec (e.g. `anthropic:claude-opus-5-5`) |
| `judges` | `string[]` | One or more judge model specs |
| `strategy` | `"dodgy-diff" \| "intent-aware" \| "both"` | Generation strategy mode |
| `maxCandidates` | `integer >= 1` | Maximum candidate tests generated per PR |
| `maxBaseRepairs` | `integer >= 0` | Compiler-guided repair attempts when a candidate fails on `base` |
| `generatorEffort` / `judgeEffort` | `"low" \| "medium" \| "high" \| "xhigh"` | Reasoning-effort setting where supported by the provider |
| `generationMaxTokens` / `repairMaxTokens` / `judgeMaxTokens` | `integer >= 1` | Output token caps per role |
| `llmTimeoutMs` | `integer >= 1000` | Per-request LLM timeout in milliseconds |
| `llmConcurrency` | `integer >= 1` | Maximum concurrent LLM calls |
| `openrouterProviders` | `Record<string, string>` | Pin specific OpenRouter upstream hosts per model ID |

### Scoring and RubFake

| Key | Type | Description |
| :--- | :--- | :--- |
| `maxSurfaced` | `integer >= 0` | Maximum regressions surfaced in the PR comment |
| `surfaceThreshold` | `number (0..1)` | Minimum fused score required to surface a catch |
| `borderlineThreshold` | `number (0..1)` | Threshold for recording borderline catches in the report |
| `disagreementPenalty` | `number (0..1)` | Score penalty applied when judge models disagree |
| `disagreementThreshold` | `number (0..1)` | Spread above which judge disagreement penalty applies |
| `rubfakeWeight` | `number (0..1)` | Weight given to the RubFake prior in final score fusion |
| `allowRubFakeOnlySurfacing` | `boolean` | Allow surfacing weak catches when `--judge none` is used |
| `rubfake.disabledRules` | `RubFakeRuleId[]` | Rule IDs to skip |
| `rubfake.weights` | `Record<RubFakeRuleId, number>` | Custom weights for specific RubFake rules |

### Sandbox and execution

| Key | Type | Description |
| :--- | :--- | :--- |
| `confirm` | `integer >= 0` | Additional confirmation runs per revision |
| `timeoutMs` | `integer >= 1000` | Per-candidate Vitest execution timeout |
| `sandbox` | `"local" \| "docker"` | Sandbox backend |
| `strictFs` | `boolean` | Enable Node.js permission-model filesystem restrictions in local mode |
| `network` | `"loopback-only" \| "none"` | Network policy for local sandbox |
| `cleanInstall` | `boolean` | Force clean dependency installation |
| `allowInstallScripts` | `boolean` | Allow package-manager lifecycle scripts in Docker installs (trusted repos only) |
| `dockerImage` | `string` | Container image (pin a digest for reproducible receipts) |
| `dockerMemory` / `dockerCpus` / `dockerPidsLimit` | `string` / `string` / `integer` | Container resource caps |
| `dockerPullPolicy` | `"missing" \| "never" \| "always"` | Image pull policy |
| `dockerCacheVolume` | `string` | Docker volume mounted for base installs only |
| `dockerReuseHostModules` | `boolean` | Reuse host `node_modules` where compatible |
| `dockerInstallTimeoutMs` | `integer >= 10000` | Timeout for Docker dependency installation |
