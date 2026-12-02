# jittest-ts v1 Empirical Benchmark & Ablation Report

**Date:** 2026-12-01  
**Manifest:** [`benchmarks/v1/manifest.json`](../../benchmarks/v1/manifest.json) (`jittest-ts-benchmark-v1`)  
**Tool / Harness:** `@jittest-ts/benchmark` ([ADR-010](../adr/010-benchmark-and-ablations.md)), `jittest-ts` `v0.1.0` + commit `7eb19d8`  
**Configuration:** Single-model budget baseline — `openrouter:deepseek/deepseek-v4.1-flash-1017` as both generator and judge (`--max-candidates 4 --confirm 1 --concurrency 4 --assess-killed`)

> **Status note (post-Phase-5 review, 2026-12-01):** these numbers were produced before the
> [V1–V5 validity fixes](../reviews/2026-12-01-post-phase5-code-review.md#8-benchmark--statistical-validity-phase-4).
> Precision, recall, FPR, and the confusion matrices are unaffected by V1 (costs) and V5 (labels);
> the **per-arm token/cost columns in §3 are full-run copies** (V1), **LORO deltas mix rule removal
> with package-scope drift** (V2), and the corpus was captured under **three OpenRouter reasoning
> settings** (§2, V4). The captured run directory is not committed to this repository; regenerate
> §3 offline with `jittest-ts benchmark ablate --manifest benchmarks/v1/manifest.json --run-dir <run>`
> (no LLM calls) once it is available. Reports from that run predate schema 1.2, so token columns
> will stay marked as full-run totals until the corpus is re-captured.

---

## 1. Executive Summary

Across **52 real open-source TypeScript + Vitest pull requests** spanning four production repositories (`modelcontextprotocol/typescript-sdk`, `honojs/hono`, `open-circle/valibot`, and `TanStack/query`), `jittest-ts` achieved:

- **100.0% PR-level Precision** (`20 / 20`, 95% Wilson CI `[83.9%, 100.0%]`)
- **74.1% Recall** (`20 / 27`, 95% Wilson CI `[55.3%, 86.8%]`) — **F1 = 0.851**, **PR-AUC = 0.907**
- **0.0% False Positive Rate** (`0 / 25`, 95% Wilson CI `[0.0%, 13.3%]`) across all three negative strata (`11` forward intentional bugfixes, `5` clean refactors, `9` clean features)
- **Held-out `eval` split (`N = 25`):** Precision **100.0%** (`9 / 9`), Recall **69.2%** (`9 / 13`), **F1 = 0.818**, **PR-AUC = 0.843**, **0.0% FPR** (`0 / 12`)
- **Cost & Token Efficiency:** `399,406` input tokens + `458,397` output tokens across all 52 PRs (mean `7,681` in / `8,815` out per PR; estimated total cost ~\$0.23, or ~\$0.0044/PR on OpenRouter DeepSeek V4.1 Flash)
- **100% Offline Deterministic Replay:** Verified exact score-for-score reproducibility (`4 / 4` cases across all 4 repositories) with `--replay-dir` and `OPENROUTER_API_KEY` unset

### Key Scientific Takeaways

1. **Dual-strategy generation is strictly complementary:** Combining `dodgy-diff` (diff-only) and `intent-aware` (diff + PR metadata) catches more bugs (`74.1%` recall, F1 `0.851`) than either strategy alone (`dodgy-diff`: `59.3%`, F1 `0.744`; `intent-aware`: `66.7%`, F1 `0.800`), both overall and on held-out `eval` (`69.2%` vs `61.5%` / `53.8%`).
2. **Semantic LLM judging is statistically indispensable (`p < 0.0001`):** Running `RubFake` without an LLM judge (`judges:rubfake-only`) drops precision to `56.0%` and spikes FPR to `44.0%` (`11 / 25` false positives; exact McNemar `p < 0.0001`, `17/0` discordant pairs on `all`; `p = 0.0313`, `6/0` on `eval`). Dual-revision execution alone eliminates 100% of pure `clean_refactor` PRs (`0 / 5` weak catches), whereas `intentional_bugfix` PRs deliberately change behavior (`10 / 11` produced weak catches) and require semantic judging to suppress (`0 / 11` FP).
3. **Actionable RubFake discoveries from LORO & calibration:** Leave-One-Rule-Out (LORO) ablation and `dev → eval` calibration uncovered two concrete precision-vs-recall friction points on this corpus:
   - `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` falsely killed a genuine `0.92`-confidence regression catch (`tanstack-query-bug-04`) because `@typescript-eslint/rule-tester`'s `ruleTester.run(...)` dynamically registers Vitest tests at runtime rather than containing a literal `it(...)` call in the AST.
   - Blending `rubFakeWeight = 0.25` into `finalScore` pulled high-confidence judge scores downward (increasing ECE from `0.121` to `0.231` and pushing one true regression, `hono-bug-02`, from `0.85` to `0.6875`, just shy of `0.70`). Calibrating on `dev` selected `rubFakeWeight = 0`, raising `dev` F1 (`0.880 → 0.923`) and reducing held-out `eval` ECE (`0.256 → 0.176`).

---

## 2. Corpus & Experimental Setup

### Corpus Composition (`benchmarks/v1/manifest.json`)

| Repository                                        | Total  | `bug_introducing` (`reverted_fix_proxy`) | `clean_change` (`intentional_bugfix` / `clean_refactor` / `clean_feature`) | `dev` / `eval` |
| :------------------------------------------------ | :----: | :--------------------------------------: | :------------------------------------------------------------------------: | :------------: |
| `modelcontextprotocol/typescript-sdk` (`mcp-sdk`) |   16   |                    8                     |                                     8                                      |     8 / 8      |
| `honojs/hono` (`hono`)                            |   16   |                    8                     |                                     8                                      |     8 / 8      |
| `open-circle/valibot` (`valibot`)                 |   14   |                    7                     |                                     7                                      |     6 / 8      |
| `TanStack/query` (`tanstack-query`)               |   6    |                    4                     |                                     2                                      |     5 / 1      |
| **Total**                                         | **52** |                  **27**                  |                         **25** (`11` / `5` / `9`)                          |  **27 / 25**   |

Manifest validation (`jittest-ts benchmark validate`) passed with **zero warnings** and **zero `dev`/`eval` commit-pair leakage** (forward and reversed commit pairs are strictly isolated to one split).

### Execution Protocol & Reasoning-Budget Disclosure

- **Pipeline flags:** `--generator-model openrouter:deepseek/deepseek-v4.1-flash-1017 --judge openrouter:deepseek/deepseek-v4.1-flash-1017 --max-candidates 4 --confirm 1 --concurrency 4 --assess-killed`.
- **Unbiased `rubfake:none` capture:** `--assess-killed` recorded judge votes even on `RubFake KILL` candidates (while keeping `decision: SUPPRESS, finalScore: 0` in the primary report), eliminating selection bias during offline ablations.
- **Reasoning-budget truncation behavior (transparent disclosure):** `deepseek/deepseek-v4.1-flash-1017` on OpenRouter ignores `reasoning.max_tokens` and can exhaust the 16k output window in internal thinking before emitting JSON content—especially on clean PRs where no regression exists (`10` of `12` initial truncations were `clean_change` PRs). Using the resumable checkpoint runner (reusing all already-captured reports and keyed recordings without changing prompts, temperature, or replay keys):
  - **40 / 52 cases** completed on the initial pass (default reasoning effort).
  - **5 / 52 cases** completed on resume with `reasoning: { effort: "low" }`.
  - **7 / 52 cases** (`mcp-sdk-bug-05`, `mcp-sdk-bug-08`, `mcp-sdk-clean-03`, `mcp-sdk-clean-04`, `mcp-sdk-clean-05`, `valibot-clean-02`, `tanstack-query-clean-02`) completed on resume with `OPENROUTER_REASONING_EFFORT=none` (`reasoning: { enabled: false }`).
  - Final capture: **`52 / 52` completed, `0` failed**.

---

## 3. Ablation Matrices (Offline Rescoring Over Captured Reports)

### 3.1 Full Corpus (`split = all`, `N = 52`: 27 Positives / 25 Negatives)

| Arm                                                                 |   Precision (95% CI)   |   Recall (95% CI)    |  F1   |     FPR (95% CI)     | PR-AUC | Brier |  ECE  | McNemar p vs `full` |
| :------------------------------------------------------------------ | :--------------------: | :------------------: | :---: | :------------------: | :----: | :---: | :---: | :-----------------: |
| `full`                                                              | 100.0% [83.9%, 100.0%] | 74.1% [55.3%, 86.8%] | 0.851 |  0.0% [0.0%, 13.3%]  | 0.907  | 0.129 | 0.231 |          —          |
| `strategy:dodgy-diff`                                               | 100.0% [80.6%, 100.0%] | 59.3% [40.7%, 75.5%] | 0.744 |  0.0% [0.0%, 13.3%]  | 0.826  | 0.202 | 0.293 |    0.1250 (4/0)     |
| `strategy:intent-aware`                                             | 100.0% [82.4%, 100.0%] | 66.7% [47.8%, 81.4%] | 0.800 |  0.0% [0.0%, 13.3%]  | 0.884  | 0.147 | 0.190 |    0.5000 (2/0)     |
| `rubfake:kill-only`                                                 | 100.0% [84.5%, 100.0%] | 77.8% [59.2%, 89.4%] | 0.875 |  0.0% [0.0%, 13.3%]  | 0.907  | 0.106 | 0.139 |    1.0000 (0/1)     |
| `rubfake:none`                                                      | 100.0% [85.1%, 100.0%] | 81.5% [63.3%, 91.8%] | 0.898 |  0.0% [0.0%, 13.3%]  | 0.927  | 0.086 | 0.121 |    0.5000 (0/2)     |
| `judges:rubfake-only`                                               |  56.0% [37.1%, 73.3%]  | 51.8% [34.0%, 69.3%] | 0.538 | 44.0% [26.7%, 62.9%] | 0.468  | 0.323 | 0.286 |  **0.0000** (17/0)  |
| `judge:openrouter:deepseek/deepseek-v4.1-flash-1017` _(self-judge)_ | 100.0% [83.9%, 100.0%] | 74.1% [55.3%, 86.8%] | 0.851 |  0.0% [0.0%, 13.3%]  | 0.907  | 0.129 | 0.231 |    1.0000 (0/0)     |

### 3.2 Held-Out Evaluation Split (`split = eval`, `N = 25`: 13 Positives / 12 Negatives)

| Arm                                                                 |   Precision (95% CI)   |   Recall (95% CI)    |  F1   |     FPR (95% CI)     | PR-AUC | Brier |  ECE  | McNemar p vs `full` |
| :------------------------------------------------------------------ | :--------------------: | :------------------: | :---: | :------------------: | :----: | :---: | :---: | :-----------------: |
| `full`                                                              | 100.0% [70.1%, 100.0%] | 69.2% [42.4%, 87.3%] | 0.818 |  0.0% [0.0%, 24.3%]  | 0.843  | 0.178 | 0.256 |          —          |
| `strategy:dodgy-diff`                                               | 100.0% [67.6%, 100.0%] | 61.5% [35.5%, 82.3%] | 0.762 |  0.0% [0.0%, 24.3%]  | 0.799  | 0.218 | 0.293 |    1.0000 (1/0)     |
| `strategy:intent-aware`                                             | 100.0% [64.6%, 100.0%] | 53.8% [29.1%, 76.8%] | 0.700 |  0.0% [0.0%, 24.3%]  | 0.799  | 0.214 | 0.262 |    0.5000 (2/0)     |
| `rubfake:kill-only`                                                 | 100.0% [70.1%, 100.0%] | 69.2% [42.4%, 87.3%] | 0.818 |  0.0% [0.0%, 24.3%]  | 0.843  | 0.164 | 0.176 |    1.0000 (0/0)     |
| `rubfake:none`                                                      | 100.0% [72.3%, 100.0%] | 76.9% [49.7%, 91.8%] | 0.870 |  0.0% [0.0%, 24.3%]  | 0.884  | 0.124 | 0.140 |    1.0000 (0/1)     |
| `judges:rubfake-only`                                               |  61.5% [35.5%, 82.3%]  | 61.5% [35.5%, 82.3%] | 0.615 | 41.7% [19.3%, 68.0%] | 0.470  | 0.318 | 0.326 |  **0.0313** (6/0)   |
| `judge:openrouter:deepseek/deepseek-v4.1-flash-1017` _(self-judge)_ | 100.0% [70.1%, 100.0%] | 69.2% [42.4%, 87.3%] | 0.818 |  0.0% [0.0%, 24.3%]  | 0.843  | 0.178 | 0.256 |    1.0000 (0/0)     |

---

## 4. Stratified Breakdown & Defense-in-Depth Funnel (`full`)

### 4.1 By Construction Method (Layer-by-Layer Filtering)

| Construction Method  | Label             | PRs (`N`) | PRs w/ Weak Catch | Total Weak Catches | TP  | FP  | TN  | FN  |   Recall / FPR   |
| :------------------- | :---------------- | :-------: | :---------------: | :----------------: | :-: | :-: | :-: | :-: | :--------------: |
| `reverted_fix_proxy` | `bug_introducing` |    27     |   23 (`85.2%`)    |         65         | 20  |  0  |  0  |  7  | **74.1% Recall** |
| `intentional_bugfix` | `clean_change`    |    11     |   10 (`90.9%`)    |         20         |  0  |  0  | 11  |  0  |   **0.0% FPR**   |
| `clean_refactor`     | `clean_change`    |     5     |    0 (`0.0%`)     |         0          |  0  |  0  |  5  |  0  |   **0.0% FPR**   |
| `clean_feature`      | `clean_change`    |     9     |    5 (`55.6%`)    |         11         |  0  |  0  |  9  |  0  |   **0.0% FPR**   |

This directly validates the two-stage Catching JiTTests defense-in-depth thesis:

- **Stage 3 (Dual-Revision Sandbox Execution)** eliminated `100%` of `clean_refactor` PRs (`0` weak catches across all 5 refactors).
- **Stage 5 (Intent-Aware LLM Judge)** eliminated `100%` of weak catches triggered by legitimate behavioral changes (`20 / 20` on `intentional_bugfix`, `11 / 11` on `clean_feature`).

### 4.2 By Repository (`split = all`)

| Repository       |  N  | Precision | Recall |  F1   | FPR  |
| :--------------- | :-: | :-------: | :----: | :---: | :--: |
| `valibot`        | 14  |  100.0%   | 100.0% | 1.000 | 0.0% |
| `tanstack-query` |  6  |  100.0%   | 75.0%  | 0.857 | 0.0% |
| `hono`           | 16  |  100.0%   | 62.5%  | 0.769 | 0.0% |
| `mcp-sdk`        | 16  |  100.0%   | 62.5%  | 0.769 | 0.0% |

### 4.3 Candidate Funnel & Runtime Efficiency (`full`, `N = 52`)

- **Funnel:** `generated = 132` (`repairedOnBase = 13`) → `verifiedWeakCatches = 96` (`72.7%` of generated) → `survivedRubFake = 95` → `assessed = 93` → `surfaced = 27` (across `20` PRs)
- **Wall-clock latency per PR:** median `111.7s`, p95 `397.4s` (dominated by DeepSeek reasoning latency on the 40 initial cases and Vitest startup inside monorepo worktrees)
- **Token usage:** `399,406` input / `458,397` output (mean `7,681` in / `8,815` out per PR)

---

## 5. RubFake Leave-One-Rule-Out (LORO) Impact (`split = all`)

| Rule ID                                      | Hits (Pos) | Hits (Neg) | Δ Precision (if disabled) | Δ Recall (if disabled) | Δ FPR (if disabled) |
| :------------------------------------------- | :--------: | :--------: | :-----------------------: | :--------------------: | :-----------------: |
| `RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT`         |     55     |     26     |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION`   |     42     |     22     |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_BOOST_SUT_CRASH_IN_CHANGED_FILE`         |     1      |     0      |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK`         |     0      |     2      |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_DOWNRANK_TYPE_ESCAPE_HATCH`              |     13     |     4      |           0.0pp           |       **+3.7pp**       |        0.0pp        |
| `RF_DOWNRANK_SIGNATURE_CHANGED`              |     4      |     5      |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS` |     6      |     0      |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_DOWNRANK_BRITTLE_ERROR_MESSAGE`          |     3      |     0      |           0.0pp           |       **+3.7pp**       |        0.0pp        |
| `RF_DOWNRANK_EXCESSIVE_MOCKING`              |     2      |     2      |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION`  |     0      |     2      |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_DOWNRANK_WALL_CLOCK_OR_RANDOM`           |     0      |     2      |           0.0pp           |         0.0pp          |        0.0pp        |
| `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS`           |     1      |     0      |           0.0pp           |       **+3.7pp**       |        0.0pp        |

### Why RubFake Did Not Prevent Additional FPs on This Run — And What We Learned

1. **Concrete AST edge case in `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS`:** On `tanstack-query-bug-04` (`@tanstack/eslint-plugin-query`), the generator wrote a valid `@typescript-eslint/rule-tester` test calling `ruleTester.run(...)`, which registers Vitest tests dynamically at runtime (`numTotalTests > 0`) without a static `it(...)` call in the AST. `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` killed this verified `0.92` `TRUE_REGRESSION` catch (`+7.7pp` recall on `eval` when fixed). **Planned fix:** gate `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` on `activeTestCount === 0 && receipt.baseRuns[0].numTotalTests === 0`.
2. **Prior-blending pull-down on well-calibrated judges:** Because DeepSeek's judge already achieved `0.0%` FPR on all 25 negative PRs, the `0.25` prior blend pulled `0.85–0.95` judge probabilities toward `0.50–0.80` (worsening ECE from `0.121` to `0.231` and pushing `hono-bug-02` from `0.85` to `0.6875`).
3. **Why RubFake remains valuable:** Note that `RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION` (`2` neg / `0` pos) and `RF_DOWNRANK_WALL_CLOCK_OR_RANDOM` (`2` neg / `0` pos) fired exclusively on clean-change candidates, and RubFake's structural findings are passed into the assessor prompt as explicit rubric context. Testing weaker/faster non-reasoning generators or higher-recall thresholds in future multi-model runs will test RubFake's KILL guardrails under higher candidate noise.

---

## 6. Fusion Calibration (`dev` → `eval`, Constraint: `dev` FPR ≤ 10.0%)

Grid-search calibration (`jittest-ts benchmark calibrate --max-fpr 0.10`, `224` grid points on `dev`, evaluated untouched on held-out `eval`):

- **Default parameters:** `rubFakeWeight = 0.25`, `surfaceThreshold = 0.70`, `disagreementPenalty = 0.15`
- **Calibrated parameters:** `rubFakeWeight = 0.00`, `surfaceThreshold = 0.70`, `disagreementPenalty = 0.15`
- **Held-out `eval` McNemar p-value (default vs calibrated):** `1.0000` (discordant `0/0`)

| Split / Config      |   Precision (95% CI)   |     Recall (95% CI)      |    F1     |    FPR (95% CI)    |   Brier   |    ECE    |
| :------------------ | :--------------------: | :----------------------: | :-------: | :----------------: | :-------: | :-------: |
| `dev` (default)     | 100.0% [74.1%, 100.0%] |   78.6% [52.4%, 92.4%]   |   0.880   | 0.0% [0.0%, 22.8%] |   0.083   |   0.207   |
| `dev` (calibrated)  | 100.0% [75.8%, 100.0%] | **85.7%** [60.1%, 96.0%] | **0.923** | 0.0% [0.0%, 22.8%] | **0.052** | **0.105** |
| `eval` (default)    | 100.0% [70.1%, 100.0%] |   69.2% [42.4%, 87.3%]   |   0.818   | 0.0% [0.0%, 24.3%] |   0.178   |   0.256   |
| `eval` (calibrated) | 100.0% [70.1%, 100.0%] |   69.2% [42.4%, 87.3%]   |   0.818   | 0.0% [0.0%, 24.3%] | **0.164** | **0.176** |

---

## 7. Complete Error Analysis of All 7 False Negatives

Out of `27` `bug_introducing` PRs, `20` were surfaced and `7` were missed:

| Failure Stage              | Case ID                 | Split  | Weak Catches | Root Cause                                                                                                                                               |
| :------------------------- | :---------------------- | :----: | :----------: | :------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stage 2/3 (Execution)      | `mcp-sdk-bug-05`        | `eval` |   `0 / 2`    | Both candidates `INVALID_CANDIDATE` (complex SSE `EventSource` auth mocking failed base setup)                                                           |
| Stage 2/3 (Execution)      | `mcp-sdk-bug-06`        | `eval` |   `0 / 1`    | Candidate imported workspace-internal `@modelcontextprotocol/core-internal` (base collection error)                                                      |
| Stage 2/3 (Generation)     | `hono-bug-04`           | `dev`  |   `0 / 1`    | Generated candidate passed on both revisions (`NO_CATCH`) without triggering the exact bug branch                                                        |
| Stage 2/3 (Generation)     | `hono-bug-06`           | `eval` |   `0 / 2`    | Both generated candidates passed on both revisions (`NO_CATCH`)                                                                                          |
| Stage 4 (RubFake Downrank) | `hono-bug-02`           | `dev`  |   `3 / 3`    | Judge voted `TRUE_REGRESSION` (`meanP = 0.85`), pulled to `0.6875` (`BORDERLINE_REVIEW`) by `rubFakePrior = 0.20`                                        |
| Stage 4 (RubFake Kill)     | `tanstack-query-bug-04` | `eval` |   `1 / 2`    | Judge voted `TRUE_REGRESSION` (`meanP = 0.92`), falsely killed by `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` on `RuleTester.run(...)`                            |
| Stage 5 (Judge Semantics)  | `mcp-sdk-bug-03`        | `dev`  |   `4 / 4`    | Signature-changed PR (`RF_DOWNRANK_SIGNATURE_CHANGED`); judge misclassified regression as `INTENTIONAL_CHANGE` / `BRITTLE_OR_FAKE_TEST` (`meanP = 0.55`) |

---

## 8. Offline Deterministic Replay Verification

To verify full experimental reproducibility without network access or API credentials, we ran `jittest-ts benchmark run --replay-dir <recordings> --filter bug-01` with `OPENROUTER_API_KEY` unset across one PR from each repository:

| Case ID                 | Live Surfaced | Replayed Surfaced |        Assessment Scores Match         | `provenance.replay` |
| :---------------------- | :-----------: | :---------------: | :------------------------------------: | :-----------------: |
| `hono-bug-01`           |       1       |         1         |  Exact (`[0.79, 0.745, 0.665, 0.59]`)  |       `true`        |
| `mcp-sdk-bug-01`        |       1       |         1         | Exact (`[0.8975, 0.89, 0.8375, 0.74]`) |       `true`        |
| `tanstack-query-bug-01` |       1       |         1         |                 Exact                  |       `true`        |
| `valibot-bug-01`        |       3       |         3         | Exact (`[0.89, 0.875, 0.875, 0.845]`)  |       `true`        |

---

## 9. Threats to Validity & Next Steps

1. **Single-model self-judge baseline:** This budget run used `deepseek/deepseek-v4.1-flash-1017` for both generation and judging. A heterogeneous cross-family judge ensemble (e.g., Claude + GPT + Gemini, or DeepSeek + Qwen + Claude) is required to measure self-judge bias and inter-judge disagreement calibration (`disagreementPenalty` is inactive with 1 judge).
2. **`reverted_fix_proxy` positive construction:** All `27` positive cases were constructed by reversing historical bugfix commits (`fixCommit -> fixCommit~1`) and pairing them with plausible PR titles. While faithful for differential execution, `true_historical_bug` commits (original bug-introducing commits before a later fix) carry natural non-reverted diffs and real author PR descriptions; adding `true_historical_bug` cases is planned for `v2`.
3. **Single confirmation run (`--confirm 1`):** Used to fit the single-model budget run; production CI defaults to `--confirm 2` (3 total runs per revision) to catch low-probability flakes.
4. **Immediate engineering follow-ups surfaced by this benchmark:**
   - Gate `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` on `receipt.baseRuns[0].numTotalTests === 0` so dynamic test runners (`@typescript-eslint/rule-tester`, `test.each` wrappers) are never falsely killed.
   - Run a heterogeneous multi-model judge ensemble study on `benchmarks/v1/manifest.json` to compare cross-family ensemble calibration against this single-model baseline.
