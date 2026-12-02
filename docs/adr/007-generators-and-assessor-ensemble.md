# ADR-007: `@jittest-ts/generators`, `@jittest-ts/assessor` & End-to-End `v0.1` Pipeline

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Phases 1 and 2 established the zero-LLM verification backbone:

- `@jittest-ts/diff-context` extracts hermetic `(base, head)` hunks, enclosing TypeScript symbols (`signatureChanged`, `eligibleForCatchingTest`), referenced types, and nearby test excerpts.
- `@jittest-ts/sandbox-runner` verifies candidate tests across isolated detached worktrees with 5-state classification and multi-run flake elimination (`VERIFIED_WEAK_CATCH`).
- `@jittest-ts/rubfake` deterministically vetoes high-frequency false catches (`KILL`) and computes a bounded prior (`priorScore ∈ [0, 1]`, `DOWNRANK | PASS | BOOST`) with structured AST/trace findings.

Phase 3 completes `v0.1` by adding the two LLM-powered stages from Meta's FSE 2026 Catching JiTTests architecture (_Just-in-Time Catching Test Generation at Meta_, Harman et al.):

1. **Candidate Generation (`@jittest-ts/generators`):** Dual-strategy catching test generation (`dodgy-diff` and `intent-aware`) with strict `base`-only 1-shot compile/setup repair.
2. **Semantic Assessment & Ranking (`@jittest-ts/assessor`):** Calibrated multi-model judge ensemble that fuses semantic intent judgment with `RubFake`'s deterministic prior to separate genuine regressions (`TRUE_REGRESSION`) from intentional behavioral changes (`INTENTIONAL_CHANGE`) and residual brittle tests (`BRITTLE_OR_FAKE_TEST`).

## Decision

### 1. Model-Agnostic `LlmClient` Contract & Zero-SDK Provider Adapters (`@jittest-ts/core`)

Neither `@jittest-ts/generators` nor `@jittest-ts/assessor` may import any vendor-specific LLM SDK. All model interactions flow through a minimal contract defined in `packages/core/src/contracts/llm.ts`:

```ts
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
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
  latencyMs: number;
  finishReason?: string;
}

export interface LlmClient {
  readonly provider: string;
  readonly defaultModel: string;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}
```

- **Zero-dependency native-`fetch` adapters** (Node 22+) are provided behind `LlmClient`:
  - `OpenAiCompatibleLlmClient` (`/v1/chat/completions` — supports OpenAI, OpenRouter, Ollama, vLLM, LiteLLM, and OpenAI-compatible gateways)
  - `AnthropicLlmClient` (`/v1/messages`)
  - `GeminiLlmClient` (`generateContent`)
  - `MockLlmClient` / `ReplayLlmClient` (for 100%-offline CI tests and Phase 4 deterministic benchmark replay)
- Provider credentials are read explicitly by caller/CLI configuration and are **never** leaked into `sandbox-runner` child processes (preserved by ADR-002's env allowlist).

### 2. `@jittest-ts/generators` — Dual Strategies & `base`-Only 1-Shot Repair

Add workspace package `@jittest-ts/generators` depending on `@jittest-ts/core` (and receiving `SandboxBackend` via dependency injection only for the optional repair loop).

#### A. Two Orthogonal Catching Strategies

| Strategy       | Context Provided                                                                                                                                                                            | Context Withheld                                         | Purpose (Harman et al., FSE 2026)                                                                                                                            |
| :------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dodgy-diff`   | Changed source hunks, `changedSymbols` (prioritizing `eligibleForCatchingTest === true && !signatureChanged`), `referencedTypes`, `relatedTestFiles`, exact ephemeral relative import paths | `changeMetadata` (`prTitle`, `prBody`, `commitMessages`) | Aggressively probes suspicious behavioral deltas (dropped guards, off-by-one, lost defaults, edge-case crashes) without being swayed by optimistic PR prose. |
| `intent-aware` | Everything in `dodgy-diff` **plus** `changeMetadata` (`prTitle`, `prBody`, `commitMessages`)                                                                                                | None                                                     | Distinguishes _intended_ PR behavior changes from _unintended side-effect regressions_, improving precision on clean feature/refactor PRs.                   |

- Both strategies implement a shared `CandidateGenerator` interface so Phase 4 can run clean `dodgy-diff` vs. `intent-aware` vs. `both` ablations.
- **Import Path Grounding:** Prompts explicitly state that each candidate will execute at `<owningPackageRoot>/__ephemeral_catch__/<candidateId>.test.ts` and include precomputed relative import paths (e.g., `../src/auth.js`) for every changed source file and package barrel.
- **Structured Output & Deduplication:** Prompts request strict JSON `{ candidates: [{ title, targetSymbol, hypothesis, code }] }` with a deterministic fenced-TypeScript fallback parser. Candidates across strategies are deduplicated by whitespace-normalized code hash before sandbox execution.

#### B. Strict `base`-Only 1-Shot Compile/Setup Repair (Anti-Leakage Invariant)

- If initial execution on `base` yields `COLLECTION_OR_SETUP_ERROR` (compile, syntax, or import resolution error), the generator may perform at most `maxBaseRepairAttempts` (default `1`) repair call.
- **Hard Anti-Leakage Rule:**
  1. Repair triggers **only** on `base` `COLLECTION_OR_SETUP_ERROR`—never on `base` `ASSERTION_FAILURE` (prevents oracle-flipping) and never on `head` outcomes.
  2. The repair prompt receives **only** the original candidate code, the `base` error/stderr excerpt, and the precomputed import paths. Zero `head` diff outcomes, `head` failures, or `head` stack traces are ever passed back into generation or repair.
  3. If the repaired candidate still fails on `base`, it is discarded as `INVALID_CANDIDATE`.

### 3. `@jittest-ts/assessor` — Calibrated Multi-Model Judge Ensemble & Unified Ranking

Add workspace package `@jittest-ts/assessor` depending only on `@jittest-ts/core`.

- **Pipeline Gate:** Only candidates with `receipt.verdict === 'VERIFIED_WEAK_CATCH'` **and** `rubFake.action !== 'KILL'` enter the Assessor.
- **Judge Dossier:** Every judge receives:
  1. Source diff hunks and `changeMetadata` (`prTitle`, `prBody`, `commitMessages`).
  2. Candidate code, generator `strategy`, and `hypothesis`.
  3. `CandidateVerificationReceipt` (`base = PASS`, `head` outcome class, `ClassifiedError` message, `actual`/`expected`, `topUserFrame`).
  4. `RubFakeVerdict` (`action`, `priorScore`, and all `findings[]`).
- **Parallel Multi-Judge Execution:** All configured judges (`JudgeSpec[]`, supporting 1..N distinct providers/models) execute in parallel with per-judge timeout and 1 JSON-parse retry. A single failed/malformed judge degrades gracefully (`parseStatus: 'FALLBACK_UNCERTAIN'`) rather than aborting the PR run; if all judges fail, the assessor emits `ensembleStatus: 'DEGRADED_RUBFAKE_ONLY'` using `rubFake.priorScore`.

#### Unified Ranking Formula & Triage Decision

For valid judge votes $v_1, \dots, v_k$ with probabilities $p_i \in [0, 1]$ and deterministic `RubFake` prior $r \in (0, 1)$:

$$\bar{p} = \frac{1}{k}\sum_{i=1}^{k} p_i, \qquad s = \max_i p_i - \min_i p_i$$

$$\text{finalScore} = \text{clamp}_{[0, 1]}\!\Big((1 - \alpha)\,\bar{p} + \alpha\,r - \beta\,\max(0,\, s - 0.40)\Big)$$

- **Defaults (configurable for Phase 4 ablations):**
  - `rubFakeWeight` ($\alpha$) = `0.25` (set to `0` for `without RubFake` ablation; semantic ensemble contributes `75%`, deterministic AST/trace prior anchors `25%`).
  - `disagreementPenalty` ($\beta$) = `0.15` (applied only when inter-judge spread $s > 0.40$).
  - `surfaceThreshold` = `0.70`, `borderlineThreshold` = `0.45`.
- **Majority Label Tie-Breaking (Precision-First):** Conservative precedence on ties: `INTENTIONAL_CHANGE` / `BRITTLE_OR_FAKE_TEST` > `UNCERTAIN` > `TRUE_REGRESSION`.
- **Triage Decisions (`AssessorDecision`):**
  - `SURFACE_CATCH`: `finalScore >= surfaceThreshold` AND `majorityLabel === 'TRUE_REGRESSION'`.
  - `BORDERLINE_REVIEW`: `borderlineThreshold <= finalScore < surfaceThreshold` (or `finalScore >= surfaceThreshold` without `TRUE_REGRESSION` majority).
  - `SUPPRESS`: `finalScore < borderlineThreshold` (or vetoed upstream by `RubFake` `KILL`).
- **PR Fatigue Guardrails:** Surviving candidates are sorted deterministically by `finalScore` desc → `rubFake.priorScore` desc → `candidateId` asc, deduplicated by `(primaryFilePath, targetSymbol, headOutcome)` keeping the highest-ranked catch, and capped at `maxSurfacedPerPr` (default `3`).

### 4. Shared Zod Schemas (`@jittest-ts/core`)

Add `packages/core/src/schemas/pipeline.ts` exported from `@jittest-ts/core`:

- `GenerationStrategySchema`: `'dodgy-diff' | 'intent-aware'`
- `GeneratedCandidateSchema`: `{ schemaVersion: '1.0', candidateId, strategy, provider, model, title, targetSymbol?, hypothesis, code, repairAttempts, generatedAt }`
- `JudgeLabelSchema`: `'TRUE_REGRESSION' | 'INTENTIONAL_CHANGE' | 'BRITTLE_OR_FAKE_TEST' | 'UNCERTAIN'`
- `JudgeSeveritySchema`: `'HIGH' | 'MEDIUM' | 'LOW'`
- `JudgeVoteSchema`: `{ judgeId, provider, model, label, regressionProbability, severity, rationale, citedRubFakeRules, parseStatus, latencyMs }`
- `AssessorDecisionSchema`: `'SURFACE_CATCH' | 'BORDERLINE_REVIEW' | 'SUPPRESS'`
- `CandidateAssessmentSchema`: `{ schemaVersion: '1.0', candidateId, decision, finalScore, meanJudgeProbability, voteSpread, majorityLabel, ensembleStatus, rubFakeAction, rubFakePriorScore, votes, assessedAt }` (with `.superRefine` enforcing score/threshold/decision invariants and `SURFACE_CATCH => majorityLabel === 'TRUE_REGRESSION'`)
- `PrVerificationReportSchema`: end-to-end `v0.1` artifact linking `diffContext`, `candidates`, `receipts`, `rubFakeVerdicts`, `assessments`, `surfacedCatches`, and `telemetry` (token counts, latency breakdown, stage drop-off funnel).

### 5. CLI End-to-End Entrypoint (`@jittest-ts/cli`)

Add `jittest-ts run --repo <path> --base <ref> --head <ref> [options]` composing all 5 stages:

- `--strategy <dodgy-diff|intent-aware|both>` (default `both`)
- `--max-candidates <n>` (default `6`)
- `--max-base-repairs <n>` (default `1`)
- `--generator-model <provider:model>` and repeatable `--judge <provider:model>` (supports `none` to run generator + sandbox + RubFake without LLM judging)
- `--max-surfaced <n>` (default `3`), `--surface-threshold <0..1>` (default `0.70`), `--rubfake-weight <0..1>` (default `0.25`)
- `--confirm <n>` (default `2`), `--clean-install`, `--fail-on-catch` (exit code `2` when `surfacedCatches.length > 0`), `--out <file>`, `--json`.

### 6. Phase 3 Exit Gate (`v0.1`)

1. **100%-Offline CI Test Suite (Zero API Keys):**
   - Prompt isolation tests proving `dodgy-diff` never includes `prTitle`/`prBody`/`commitMessages` while `intent-aware` includes them.
   - Anti-leakage repair test proving `base` `COLLECTION_OR_SETUP_ERROR` triggers at most 1 repair call containing zero `head` artifacts, while `base` `ASSERTION_FAILURE` never triggers repair.
   - Multi-judge ensemble tests covering unanimous regression, unanimous intentional change, high-spread disagreement penalty, single-judge malformed-JSON degradation, all-judges-down fallback, per-symbol deduplication, and `maxSurfacedPerPr` cap.
   - End-to-end `jittest-ts run` integration test on a real temporary Git + Vitest repository using `MockLlmClient`.
2. **Live Real-LLM Smoke Verification (`v0.1`):**
   - Execute `jittest-ts run` with real model credentials against ≥2 historical bug-introducing commits and ≥1 clean refactor commit from anchor OSS repos (`colinhacks/zod`, `modelcontextprotocol/typescript-sdk`) and audit the emitted `PrVerificationReport`.
3. **CI Verification:** `pnpm build`, `pnpm typecheck`, and `pnpm test` green on both `ubuntu-latest` and `windows-latest`.

## Consequences

- Delivers a complete, end-to-end, vendor-neutral Catching JiTTests engine (`v0.1`) from git diff to ranked PR verification report.
- Exposes every ablation knob (`--strategy`, `--judge`, `--rubfake-weight`) cleanly as first-class configuration for Phase 4's reproducible empirical benchmark.
- Strict `base`-only repair prevents generator reward-hacking against `head`, preserving high precision at the cost of occasionally discarding valid hypotheses that fail to assert on `base` due to subtle fixture mismatches (an intentional precision-first trade-off).

## Addendum (2026-12-01, review remediation)

- **Terminology:** the ensemble is a weighted blend of the mean judge probability and RubFake's prior with a disagreement penalty. It is **not yet calibrated**; Phase 4 will fit calibration parameters on labeled data.
- **Adapters moved:** provider adapters now live in `@jittest-ts/llm` (retries with backoff and `Retry-After`, Zod-validated responses, per-model capabilities, keyed record/replay). `@jittest-ts/core` keeps only the `LlmClient` contract.
- **Degraded-mode policy:** if every configured judge fails, the RubFake prior alone caps at `BORDERLINE_REVIEW` unless `allowRubFakeOnlySurfacing` is set; the explicit zero-judge ablation (`--judge none`) still ranks on the prior. RubFake/receipt-gated candidates report `ensembleStatus: 'GATED'`.
- **Concurrency:** judge calls share a bounded limiter (`llmConcurrency`, default 4).
- **Trust boundary:** untrusted inputs are fenced per [ADR-009](009-llm-trust-boundary.md).

## Addendum (2026-12-01, current-generation models)

Required before the [live pilot](../benchmarks/pilot-and-v2-study-plan.md) can use the November 2026 model releases:

- **No sampling parameters on reasoning models.** Claude Opus 4.7+ / Sonnet 5+ / Haiku 5+ / Fable / Mythos, OpenAI GPT-5+ (including GPT-6.2), and Gemini 3+/4 reject or ignore `temperature`. Each adapter infers this from the model id (`inferAnthropicCapabilities`, `inferOpenAiCapabilities`, `inferGeminiCapabilities`) and omits it. Older models still receive the requested temperature.
- **Determinism comes from recordings, not `temperature: 0`.** The generator and judge temperatures in this ADR now only apply to models that accept them. Reproducibility for current models comes from keyed record/replay (`--record` / `--replay`, benchmark `recordings/`), and published studies ship their recordings.
- **Reasoning effort is explicit and recorded.** `--generator-effort` / `--judge-effort` (and `generatorEffort` / `judgeEffort` in `jittest.config.json`) take `low | medium | high | xhigh | max` and map to:
  - Anthropic `output_config.effort`;
  - OpenAI `reasoning_effort`;
  - Gemini 4 `thinkingConfig.thinkingLevel` (`max` unsupported);
  - OpenRouter `reasoning.effort`.

  The setting appears in `provenance.llm.*.requestSettings` and in benchmark checkpoint fingerprints. Unset means each model's own default, and those differ (Claude Opus 5.5 defaults to `medium`).

- **Refusals are typed.** Anthropic `stop_reason: "refusal"`, OpenAI `message.refusal`, and Gemini safety finish reasons raise `LlmRefusalError` (with the provider's category). A refusing judge becomes a fallback vote whose rationale names the refusal, and a refusing generator becomes a strategy error, instead of a confusing parse failure.
- **Gemini thinking tokens are counted.** `thoughtsTokenCount` is billed as output but reported separately, and it is now added to output usage, so costs aren't under-reported.
- **`jittest-ts check-models`** sends one tiny JSON request through the exact adapter, model id, and effort a run would use, and exits 1 on any failure. Run it before any benchmark or pilot.
