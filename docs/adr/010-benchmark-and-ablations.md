# ADR-010: `@jittest-ts/benchmark` — Reproducible Empirical Benchmark, Ablation Suite & Fusion Calibration

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Phases 1–3 (`v0.1.0`) and the subsequent full-repository review remediation established a hardened, end-to-end Catching JiTTests engine with Phase 4 foundations already in place:

- Keyed LLM record/replay (`RecordingLlmClient`, `ReplayLlmClient`, `llmRequestKey`) and path-redacted, replay-stable receipts.
- Report provenance (`REPORT_SCHEMA_VERSION = '1.1'`) capturing tool/Node versions, effective config, model references, and `judgeIsGenerator`.
- Declarative `RubFake` rule registry (`RubFakeConfig.weights`, `RubFakeConfig.disabledRules`) and tunable `AssessorConfig` (`rubFakeWeight`, `disagreementPenalty`, `surfaceThreshold`, `borderlineThreshold`).

Before building Phase 5 integrations (`DockerSandboxBackend`, GitHub Action, receipt viewer), we need rigorous empirical evidence answering four questions from Meta's FSE 2026 paper (_Just-in-Time Catching Test Generation at Meta_, Harman et al.):

1. What are `jittest-ts`'s PR-level **Precision**, **Recall**, **F1**, and **False Positive Rate (FPR)** on real TypeScript + Vitest pull requests?
2. How much do **`dodgy-diff`** vs. **`intent-aware`** vs. **`both`** strategies contribute?
3. How much false-positive reduction and precision gain comes from **`RubFake`** (overall and per-rule leave-one-rule-out)?
4. Does a **multi-model judge ensemble** fused with `RubFake`'s prior outperform single judges and uncalibrated defaults—and what are the empirically calibrated fusion parameters on a held-out split?

## Decision

### 1. Package Boundary & Clean Dependency Graph

Add workspace package `@jittest-ts/benchmark` (`packages/benchmark/`) depending only on `@jittest-ts/core`, `@jittest-ts/platform`, `@jittest-ts/llm`, `@jittest-ts/rubfake`, `@jittest-ts/assessor`, and `zod`:

- `@jittest-ts/benchmark` defines a backend/CLI-agnostic `CaseExecutor` interface (`(spec, options) => Promise<PrVerificationReport>`) rather than depending on `@jittest-ts/cli`, keeping the workspace dependency graph strictly acyclic and making all benchmark orchestration, metrics, ablation, and calibration logic 100% unit-testable.
- `@jittest-ts/cli` wires `runPrVerificationPipeline` into `@jittest-ts/benchmark` under a new `jittest-ts benchmark <validate|run|ablate|calibrate>` subcommand family.

### 2. Balanced Corpus Schema & Methodological Hygiene

Define Zod-validated `BenchmarkCaseSchema` and `BenchmarkManifestSchema` in `@jittest-ts/benchmark`:

- **Target Corpus:** 50–100 balanced TypeScript + Vitest PR cases (~50% `bug_introducing` positives, ~50% `clean_change` negatives) drawn from 4–6 anchor OSS repositories with pnpm/npm + Vitest (e.g., `modelcontextprotocol/typescript-sdk`, `vitest-dev/vitest`, `tanstack/query`, `trpc/trpc`, `honojs/hono`, and pre-`nub` Vitest commits of `colinhacks/zod`).
- **Explicit Provenance Tagging (`constructionMethod`):**
  - Positive (`label: 'bug_introducing'`):
    - `'true_historical_bug'` — real commit `C_bug` whose bug was later fixed by `C_fix`.
    - `'reverted_fix_proxy'` — reversed bug-fix commit (`base = C_fix`, `head = C_fix~1`) paired with neutral refactor PR metadata.
  - Negative (`label: 'clean_change'`):
    - `'intentional_bugfix'` — forward bug-fix commit (`base = C_fix~1`, `head = C_fix`) with its real PR title/body (tests whether `intent-aware` and the assessor suppress intentional behavioral changes).
    - `'clean_refactor'` — behavior-preserving refactor PR with no subsequent regression revert.
    - `'clean_feature'` — additive feature/enhancement PR with its real PR title/body.
  - Every benchmark evaluation reports **both** overall metrics and stratified breakdowns by `constructionMethod` so reversed-fix proxies are never conflated with true historical bug-introducing PRs.
- **Train/Eval Split Isolation (`split: 'dev' | 'eval'`):**
  - Every case is assigned to `'dev'` (calibration/tuning) or `'eval'` (held-out reporting), stratified by repository and label.
  - `validateManifest()` enforces zero duplicate case IDs, zero `(repo, baseSha, headSha)` or commit-pair overlap across `dev` and `eval`, and frozen PR metadata (`prTitle`, `prBody`) free of post-hoc fix references.
- **Eligibility Pre-Check (`benchmark validate`):**
  - Verifies locally mirrored repositories contain `baseSha` and `headSha` with ≥1 `eligibleForCatchingTest === true` symbol via `extractDiffContext`.
  - When a `bug_introducing` case specifies a ground-truth regression test (`groundTruthTestPath` + `groundTruthTestRef`), optionally verifies via `sandbox-runner` that the ground-truth test achieves `VERIFIED_WEAK_CATCH`, proving catchability before spending LLM tokens.

### 3. Two-Layer Reproducibility: Recorded Capture + Zero-Cost Offline Ablations

#### Layer 1 — Resumable Execution & Keyed Recording (`benchmark run`)

- Executes cases with bounded per-repository concurrency (preventing worktree lock contention on the same clone) and cooperative `AbortSignal` cancellation.
- Writes one checkpoint artifact per case (`<outDir>/cases/<caseId>.report.json` + `<outDir>/recordings/<caseId>.llm.jsonl` via `RecordingLlmClient`) so interrupted 100-PR runs resume cleanly without re-spending tokens on finished cases.
- Records per-case errors (`status: 'ok' | 'error' | 'skipped'`) in `BenchmarkRunResult` without aborting remaining cases.
- Supports `--replay-dir <dir>` to re-execute the entire suite offline via `ReplayLlmClient.fromRecording(...)` with zero network access.

#### Unconfounded `without RubFake` Capture Mode

- Add an opt-in, benchmark-only flag `assessKilledCandidatesForAblation?: boolean` (default `false`) to `RunPrPipelineInput` and `AssessCandidateInput`:
  - **Production default (`false`):** `RubFake KILL` candidates remain `GATED` with zero judge calls (unchanged).
  - **Benchmark capture (`true`):** `RubFake KILL` candidates still output `rubFakeAction: 'KILL'` and `decision: 'SUPPRESS'` in the primary report (preserving `CandidateAssessmentSchema` v1.1 invariants), while **also recording judge votes** in `votes[]`. This enables an exact, zero-confounder offline `with RubFake` vs. `without RubFake` comparison without extra LLM spend or selection bias.

#### Layer 2 — Zero-Cost Offline Ablation Matrix (`benchmark ablate`)

Given a directory of captured `PrVerificationReport` artifacts and the manifest, `runAblationSuite()` deterministically re-scores and compares the full ablation matrix in milliseconds with zero LLM calls:

1. **Generator Strategy Ablation:** `dodgy-diff` only vs. `intent-aware` only vs. `both`.
2. **RubFake Filter Ablation:**
   - Full `RubFake` (`KILL` gate + `α = 0.25` prior fusion)
   - `RubFake KILL` gate only (`rubFakeWeight = 0`)
   - `No RubFake` (no `KILL` veto, `rubFakeWeight = 0`, using recorded votes from `assessKilledCandidatesForAblation`)
   - **Leave-One-Rule-Out (LORO)** per-rule audit via `RubFakeConfig.disabledRules`, reporting each rule's trigger count on positive vs. negative PRs and net precision/recall impact.
3. **Assessor Ensemble Ablation:**
   - `rubfake-only` (0 judges, `allowRubFakeOnlySurfacing: true`)
   - Each configured `judgeId` individually (explicitly tagging `judgeIsGenerator` self-preference cases)
   - Full multi-model ensemble.

### 4. Statistical Metrics & Held-Out Fusion Calibration (`benchmark calibrate`)

Every arm in `BenchmarkEvaluationSchema` reports:

- **PR-Level Primary Metrics** (a PR is predicted positive iff `surfacedCatches.length > 0`):
  - `precision`, `recall`, `f1`, `falsePositiveRate` (FPR on `clean_change` PRs), `specificity`.
  - **Wilson 95% confidence intervals** for `precision`, `recall`, and `falsePositiveRate`.
  - **Exact two-sided McNemar's test** ($p$-value on paired discordant PR outcomes) comparing each ablation arm against the full system baseline.
- **Ranking & Calibration Metrics** (using per-PR top candidate score $\in [0, 1]$, `0` when no candidate survived):
  - `prAuc` (Average Precision), `brierScore`, and 10-bin Expected Calibration Error (`ece`).
- **Funnel, Latency & Cost Telemetry:**
  - Stage conversion rates (generated → base-compiled → base-repaired → verified weak catch → RubFake-survived → surfaced), median/p95 duration per PR, mean input/output tokens per PR, and estimated USD cost per PR via a configurable model price table.
- **Held-Out Calibration (`benchmark calibrate`):**
  - Grid-searches `(rubFakeWeight α, surfaceThreshold τ, disagreementPenalty β)` strictly on `split === 'dev'` optimizing F1 subject to a configurable FPR ceiling (default `maxFpr = 0.10`), then evaluates the chosen parameters untouched on `split === 'eval'` and emits a ready-to-paste `jittest.config.json` snippet.

### 5. CLI Entrypoints & Markdown Reporting

Add `jittest-ts benchmark <subcommand>` to `@jittest-ts/cli`:

- `jittest-ts benchmark validate --manifest <file> --repos-dir <dir> [--verify-ground-truth]`
- `jittest-ts benchmark run --manifest <file> --repos-dir <dir> --out-dir <dir> --generator-model <spec> [--judge <spec>...] [--replay-dir <dir>] [--assess-killed] [--concurrency <n>] [--filter <pattern>] [--force]`
- `jittest-ts benchmark ablate --manifest <file> --run-dir <dir> [--split dev|eval|all] [--out <file>] [--format text|markdown|json]`
- `jittest-ts benchmark calibrate --manifest <file> --run-dir <dir> [--max-fpr 0.10] [--out <file>] [--format text|markdown|json]`

Render publication-quality Markdown tables (overall + stratified metrics with Wilson 95% CIs, McNemar $p$-values, ablation deltas, per-rule RubFake LORO table, and calibration summary) from `packages/benchmark/src/markdown.ts`.

### 6. Phase 4 Exit Gate

1. **100%-Offline Unit & Integration Suite (CI-Safe, Zero API Keys):**
   - Manifest validation tests covering duplicate IDs, `dev`/`eval` leakage rejection, and schema invariants.
   - Pure statistical tests verifying Wilson 95% CIs, exact two-sided McNemar $p$-values, PR-AUC, Brier score, and ECE against analytical reference values and edge cases (zero positives, zero predictions).
   - Offline ablation & calibration tests covering strategy filtering, `with/without RubFake` (with `assessKilledCandidatesForAblation`), LORO per-rule deltas, single-judge vs. ensemble, and `dev` → `eval` calibration transfer.
   - End-to-end `runBenchmark` + `--replay-dir` integration test on a real temporary multi-case Git + Vitest repo fixture proving resumability and byte-stable offline replay.
2. **Curated Real-OSS Corpus (`benchmarks/v1/manifest.json`):**
   - Balanced manifest of 50–100 real TypeScript + Vitest PR cases across anchor OSS repos, stratified into `dev` and `eval`, passing `jittest-ts benchmark validate`.
3. **Audited Empirical Results (`docs/benchmarks/v1-results.md`):**
   - Recorded benchmark run across the curated corpus with full ablation tables, Wilson 95% CIs, McNemar $p$-values, and calibrated `dev` → `eval` fusion parameters.
4. **Repository Quality Gates:**
   - `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test:coverage`, and `pnpm test:integration` all green on `ubuntu-latest` and `windows-latest`.

## Consequences

- Produces defensible, reproducible empirical numbers (with confidence intervals, paired significance tests, and explicit `true_historical_bug` vs. `reverted_fix_proxy` stratification) rather than anecdotal cherry-picked examples.
- Keyed recording plus `assessKilledCandidatesForAblation` eliminates redundant LLM spend across the entire ablation and calibration matrix.
- Keeping `@jittest-ts/benchmark` decoupled from `@jittest-ts/cli` preserves a clean workspace DAG and high unit-test coverage.
- **Known Limitation (Accepted for `v0.1`):** Offline strategy ablation filters candidates from a `both` capture run (which deduplicates identical tests across strategies); when a duplicate test was generated by both strategies, `deduplicateCandidates` keeps only the first strategy's record unless `--preserve-strategy-provenance` or separate per-strategy capture is used. We will preserve `generatedByStrategies?: GenerationStrategy[]` (or run per-strategy deduplication after tagging) during Phase 4 implementation so offline `dodgy-diff` vs. `intent-aware` ablations have zero deduplication bias!

## Addendum (2026-12-01, post-Phase-5 review)

Validity fixes from the [post-Phase-5 review](../reviews/2026-12-01-post-phase5-code-review.md) (V1–V5):

- **Arm costs (V1):** reports (schema 1.2) carry `telemetry.usageByRole`; offline arms count only the generation strategies and judges they keep. Reports without it fall back to full-run totals and are flagged. Latency in offline arms is always the full captured run.
- **Uniform RubFake re-scoring (V2):** every arm, baseline included, re-evaluates RubFake with the candidate's recorded execution package and the current rules, so LORO deltas isolate the removed rule.
- **Calibration output (V3):** `disagreementPenalty` (and `disagreementThreshold`) are configurable and included in the calibration snippet.
- **Checkpoint fingerprints (V4):** `benchmark run` resumes a case only when its fingerprint (case spec, run config, models and request settings, tool version) matches; `--resume-any` reuses mismatched checkpoints and marks the summary `mixedConfig`.
- **Statistics (V5):** McNemar p-values are reported with Holm adjustment across arms. Brier/ECE are computed on the top fused score (a ranking score, not a calibrated probability), and single-strategy arms are a lower bound because they reuse candidates generated under the shared budget.
- `benchmark run` supports `--sandbox docker` and the other sandbox flags; prefer it for third-party corpora.
