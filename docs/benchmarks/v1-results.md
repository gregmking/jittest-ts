# jittest-ts v1 Empirical Benchmark & Ablation Report

**Date:** 2026-12-01  
**Manifest:** [`benchmarks/v1/manifest.json`](../../benchmarks/v1/manifest.json) (`jittest-ts-benchmark-v1`)  
**Tool / Harness:** `@jittest-ts/benchmark` ([ADR-010](../adr/010-benchmark-and-ablations.md)), `jittest-ts` `v0.1.0` + commit `7eb19d8`  
**Configuration:** Single-model budget baseline — `openrouter:deepseek/deepseek-v4.1-flash-1017` as both generator and judge (`--max-candidates 4 --confirm 1 --concurrency 4 --assess-killed`)

**Captured run:** [`benchmarks/v1/run`](../../benchmarks/v1/run) (all 52 case reports and LLM recordings; regenerate any table below offline with `jittest-ts benchmark ablate --manifest benchmarks/v1/manifest.json --run-dir benchmarks/v1/run`)

> [!IMPORTANT]
> **Read this first: v1 is a preliminary pilot, not a validated accuracy estimate.** A review after
> publication (2026-12-02) found problems that likely overstate precision, understate the
> false-positive rate, and may overstate recall. The numbers below are reported as captured, for transparency. Do not read
> them as how `jittest-ts` performs on real pull requests. [§9](#9-threats-to-validity--next-steps)
> has the details. In short:
>
> 1. **The PR title leaked the label.** All 27 bug-introducing cases have a constructed title
>    starting with `refactor:` and a body saying "no intended behavioral change". None of the 25
>    clean cases do; they keep their real `fix:` / `feat:` / `refactor:` titles. The judge prompt
>    includes this PR intent metadata, and its task is to tell unintended regressions from intended
>    changes. Its rationales cite the claim directly (for example on `hono-bug-01`: the failure
>    contradicts "the PR's stated no-behavioral-change intent").
> 2. **The judge was the generator's own model**, so self-preference bias is unmeasured.
> 3. **Possible training-data overlap.** 17 of the 52 cases were committed before the model's
>    2026-10-17 release, and its training cutoff is not published.
> 4. **Small sample.** 52 cases give wide confidence intervals: recall's 95% CI is 55%–87%.
>
> The [v2 study plan](pilot-and-v2-study-plan.md) addresses each of these. It uses label-blind
> titles built from changed paths only (`benchmark mine`), post-release cases, a cross-family judge
> panel, and a larger corpus.
>
> **Re-analysis note (post-Phase-5 review, 2026-12-01):** §1–§9 are the results as captured and
> published. [§10](#10-re-analysis-with-post-review-tooling-2026-12-01) regenerates the offline
> analysis from the committed run with the corrected tooling. Its baseline recall is one case
> higher (77.8%), because a RubFake fix made after seeing an `eval` case now applies; that number is
> therefore **not** a clean held-out estimate.

---

## 1. Executive Summary

_As captured. These numbers are affected by the label leak described at the top of this report, so
treat them as a pilot, not as expected real-world accuracy._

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

1. **Concrete AST edge case in `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS`:** On `tanstack-query-bug-04` (`@tanstack/eslint-plugin-query`), the generator wrote a valid `@typescript-eslint/rule-tester` test calling `ruleTester.run(...)`, which registers Vitest tests dynamically at runtime (`numTotalTests > 0`) without a static `it(...)` call in the AST. `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` killed this verified `0.92` `TRUE_REGRESSION` catch (`+7.7pp` recall on `eval` when fixed). **Fixed after publication** (`6ad3593`, narrowed in the post-Phase-5 review to require a known dynamic test harness import): see §10 for its effect, and why it is not a held-out result.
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

1. **Label leakage through PR metadata (found after publication; the most serious threat):** Every
   positive was given a constructed `refactor: simplify …` title and a "no intended behavioral change"
   body, while every negative kept its real upstream title. The judge receives PR intent metadata, and
   its question (unintended regression versus intentional change) is almost answered by that claim.
   The `intent-aware` generator also sees it; only `dodgy-diff` withholds PR metadata. This likely
   explains much of the 100% precision and 0% false-positive rate. It also weakens takeaway 2 in §1
   ("LLM judging is indispensable"): the judge-versus-RubFake-only gap partly measures the judge's
   access to the leaked label. A fair re-test needs label-blind titles for every case. `benchmark
mine` now generates these by default.
2. **Possible training-data overlap:** Case commits span 2026-03-07 to 2026-11-30, and 17 of 52
   predate the model's 2026-10-17 release. Its training cutoff is not published, so some fixes may
   be in its training data. v2 restricts cases to commits after the cutoff of every model in the run.
3. **Single-model self-judge baseline:** This budget run used `deepseek/deepseek-v4.1-flash-1017` for both generation and judging. A heterogeneous cross-family judge ensemble (e.g., Claude + GPT + Gemini, or DeepSeek + Qwen + Claude) is required to measure self-judge bias and inter-judge disagreement calibration (`disagreementPenalty` is inactive with 1 judge).
4. **`reverted_fix_proxy` positive construction:** All `27` positive cases were constructed by reversing historical bugfix commits (`fixCommit -> fixCommit~1`) and pairing them with plausible PR titles. While faithful for differential execution, `true_historical_bug` commits (original bug-introducing commits before a later fix) carry natural non-reverted diffs and real author PR descriptions; adding `true_historical_bug` cases is planned for `v2`.
5. **Single confirmation run (`--confirm 1`):** Used to fit the single-model budget run; production CI defaults to `--confirm 2` (3 total runs per revision) to catch low-probability flakes.
6. **Immediate engineering follow-ups surfaced by this benchmark:**
   - ~~Gate `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` so dynamic test runners (`@typescript-eslint/rule-tester`) are never falsely killed.~~ Done (§10).
   - Run a heterogeneous multi-model judge ensemble study on `benchmarks/v1/manifest.json` to compare cross-family ensemble calibration against this single-model baseline.

---

## 10. Re-analysis with Post-Review Tooling (2026-12-01)

The captured run was recovered from the machine that produced it and committed to
[`benchmarks/v1/run`](../../benchmarks/v1/run). Absolute paths of that machine's temp directory
were replaced with `<capture-tmp>`; nothing else was changed, and the committed copy reproduces the
analysis of the original byte for byte. No LLM calls were made: every number below is an offline
re-scoring of the same 52 captured reports.

### What changed versus §3–§6

| Change                                                                                                | Effect on the tables                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RubFake is re-evaluated for **every** arm with current rules (V2), instead of reusing stored verdicts | The `full` baseline now includes the RuleTester fix below, so baseline and LORO arms are compared on the same rules.                                                             |
| `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` no longer kills dynamic test harnesses (`6ad3593`)                 | `tanstack-query-bug-04` (`eval`) flips from missed to caught: baseline recall 74.1% → **77.8%** (all), 69.2% → **76.9%** (`eval`). The rule's LORO delta drops from +3.7pp to 0. |
| Holm-adjusted McNemar p-values (V5)                                                                   | Only `judges:rubfake-only` differs significantly from `full` (all: Holm p < 0.0001; on `eval` alone Holm p = 0.094). Unchanged conclusion.                                       |
| Per-arm token attribution (V1)                                                                        | **Not recoverable for this run:** its reports predate schema 1.2, so every arm still shows the full-run totals (marked `*`). Only a re-capture can cost arms individually.       |
| Calibration snippet includes `disagreementPenalty` (V3)                                               | Calibrated parameters are unchanged: `rubFakeWeight=0`, `surfaceThreshold=0.7`, `disagreementPenalty=0.15`.                                                                      |

**Held-out caveat.** The RuleTester fix was identified by inspecting `tanstack-query-bug-04`, which
is in the `eval` split (§5). Any number that includes that fix has been informed by an `eval`
case, so the as-captured §1 results (74.1% all, 69.2% `eval`) stay the headline. A clean held-out
estimate of the fix needs either new `eval` cases or moving `tanstack-query-bug-04` to `dev` in a
future manifest version.

**Mixed reasoning settings.** As disclosed in §2, cases were captured under three OpenRouter
reasoning settings (default, `effort: low`, `enabled: false`). These reports predate per-model
request settings in provenance, so the setting per case is recorded only in §2.

### 10.1 Full corpus (`split = all`, N = 52)

| Arm                                        |   Precision (95% CI)   |   Recall (95% CI)    |  F1   |     FPR (95% CI)     | PR-AUC | McNemar p (Holm) vs full |
| :----------------------------------------- | :--------------------: | :------------------: | :---: | :------------------: | :----: | :----------------------: |
| `full`                                     | 100.0% [84.5%, 100.0%] | 77.8% [59.2%, 89.4%] | 0.875 |  0.0% [0.0%, 13.3%]  | 0.927  |            —             |
| `strategy:dodgy-diff`                      | 100.0% [81.6%, 100.0%] | 63.0% [44.2%, 78.5%] | 0.773 |  0.0% [0.0%, 13.3%]  | 0.847  |     0.1250 (0.6250)      |
| `strategy:intent-aware`                    | 100.0% [82.4%, 100.0%] | 66.7% [47.8%, 81.4%] | 0.800 |  0.0% [0.0%, 13.3%]  | 0.884  |     0.2500 (1.0000)      |
| `rubfake:kill-only`                        | 100.0% [85.1%, 100.0%] | 81.5% [63.3%, 91.8%] | 0.898 |  0.0% [0.0%, 13.3%]  | 0.927  |     1.0000 (1.0000)      |
| `rubfake:none`                             | 100.0% [85.1%, 100.0%] | 81.5% [63.3%, 91.8%] | 0.898 |  0.0% [0.0%, 13.3%]  | 0.927  |     1.0000 (1.0000)      |
| `judges:rubfake-only`                      |  56.0% [37.1%, 73.3%]  | 51.8% [34.0%, 69.3%] | 0.538 | 44.0% [26.7%, 62.9%] | 0.475  |     0.0000 (0.0000)      |
| `judge:openrouter:deepseek/…` (self-judge) | 100.0% [84.5%, 100.0%] | 77.8% [59.2%, 89.4%] | 0.875 |  0.0% [0.0%, 13.3%]  | 0.927  |     1.0000 (1.0000)      |

### 10.2 Held-out `eval` split (N = 25)

| Arm                     |   Precision (95% CI)   |   Recall (95% CI)    |  F1   |     FPR (95% CI)     | McNemar p (Holm) vs full |
| :---------------------- | :--------------------: | :------------------: | :---: | :------------------: | :----------------------: |
| `full`                  | 100.0% [72.3%, 100.0%] | 76.9% [49.7%, 91.8%] | 0.870 |  0.0% [0.0%, 24.3%]  |            —             |
| `strategy:dodgy-diff`   | 100.0% [70.1%, 100.0%] | 69.2% [42.4%, 87.3%] | 0.818 |  0.0% [0.0%, 24.3%]  |     1.0000 (1.0000)      |
| `strategy:intent-aware` | 100.0% [64.6%, 100.0%] | 53.8% [29.1%, 76.8%] | 0.700 |  0.0% [0.0%, 24.3%]  |     0.2500 (1.0000)      |
| `rubfake:kill-only`     | 100.0% [72.3%, 100.0%] | 76.9% [49.7%, 91.8%] | 0.870 |  0.0% [0.0%, 24.3%]  |     1.0000 (1.0000)      |
| `rubfake:none`          | 100.0% [72.3%, 100.0%] | 76.9% [49.7%, 91.8%] | 0.870 |  0.0% [0.0%, 24.3%]  |     1.0000 (1.0000)      |
| `judges:rubfake-only`   |  61.5% [35.5%, 82.3%]  | 61.5% [35.5%, 82.3%] | 0.615 | 41.7% [19.3%, 68.0%] |     0.0156 (0.0936)      |

### 10.3 LORO (current rules, `split = all`)

Only two rules still change any metric when disabled: `RF_DOWNRANK_TYPE_ESCAPE_HATCH` and
`RF_DOWNRANK_BRITTLE_ERROR_MESSAGE` (each +3.7pp recall, no precision or FPR change). Every other
rule, including `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS`, now has a 0.0pp effect on this corpus. The
conclusion of §5 stands: on this single-model run, RubFake's prior costs recall without preventing
any false positive, and calibration on `dev` again selects `rubFakeWeight = 0`.
