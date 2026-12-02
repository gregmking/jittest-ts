# jittest-ts Live Pilot & v2 Real-World Study Plan

- **Date:** 2026-12-01
- **Status:** Proposed
- **Tool version under test:** `v0.2.1` (adapter fixes in §2 ship as `v0.3.0` before any run)
- **Builds on:** [v1 results](v1-results.md) (52 reverted-fix PRs, single budget model, offline re-analysis in §10)

The v1 benchmark showed the idea works (20/27 reintroduced bugs caught, 0/25 false alarms). It
could not show whether jittest-ts is useful on **real pull requests**, with **current models**, at a
scale that supports a published claim. This plan does that in two stages:

1. **Phase A — Pilot (≈6 weeks):** choose models by measurement, then run jittest-ts on ~200 live
   PRs in shadow mode and ~2 friendly repos in comment mode. Goal: find out what breaks and whether
   real developers find the catches worth reading.
2. **Phase B — v2 study (≈12 weeks):** a pre-registered, larger study (~1,000 live PRs plus a
   ~300-case labeled benchmark) designed to be published as the project's real-world evidence.

---

## 1. Model Landscape (verified 2026-12-01)

My training data ends mid-2026, so every entry below was checked against the lab's own docs or
announcement where one exists. Third-party leaderboards disagree with each other and are used only
for rough ranking.

### 1.1 Current releases

| Lab                  | Model (API id)                          | Released                   | Price in / out per 1M tok | Positioning (vendor)                                                        |
| -------------------- | --------------------------------------- | -------------------------- | ------------------------- | --------------------------------------------------------------------------- |
| Anthropic            | Claude Fable 5.2 (`claude-fable-5-2`)   | Nov 9                      | $8 / $40                  | Most capable widely released Claude; long-horizon agentic work              |
| Anthropic            | Claude Mythos 5.2 (`claude-mythos-5-2`) | Nov 9                      | $8 / $40                  | Same as Fable 5.2, **verified organizations only**                          |
| Anthropic            | Claude Opus 5.5 (`claude-opus-5-5`)     | before Nov 3               | $4 / $20                  | Current Opus; default model                                                 |
| Anthropic            | Claude Sonnet 5.5 (`claude-sonnet-5-5`) | before Nov 3               | $2 / $10                  | Everyday coding and agents                                                  |
| Anthropic            | Claude Haiku 5.5 (`claude-haiku-5-5`)   | before Nov 3               | $0.10 / $0.50             | Fastest, cheapest Claude                                                    |
| OpenAI               | GPT-6.2 Astra (`gpt-6.2-astra`)         | Nov 17                     | $8 / $40                  | Frontier model for the hardest work                                         |
| OpenAI               | GPT-6.2 Sol (`gpt-6.2-sol`)             | Nov 17                     | $2 / $10                  | "Go-to model for everyday work"; within 0.5 pt of Astra on FrontierCode 2.0 |
| Google               | Gemini 4 Carbon (`gemini-4-carbon`)     | Nov 10                     | $4 / $20 (from Dec 1)     | Strongest reasoning; complex software engineering                           |
| Google               | Gemini 4 Neon (`gemini-4-neon`)         | Nov 18                     | $3 / $15                  | Frontier intelligence with fast end-to-end task completion                  |
| Google               | Gemini 4 Hydrogen (`gemini-4-hydrogen`) | Nov 12                     | $1.50 / $7.50             | Everyday coding and agentic workflows                                       |
| Google               | Gemini 4 Argon (`gemini-4-argon`)       | not found                  | not found                 | Efficient reasoning, fewer tokens than Carbon                               |
| Moonshot (open)      | Kimi K3.1 Pro                           | Oct 23 (weights early Nov) | ~$2 / $10                 | Newest open-weight flagship; top open coding scores                         |
| Z.ai (open)          | GLM-5.3                                 | Aug                        | ~$1.40 / $4.40            | Top open coding model; license moved off MIT                                |
| DeepSeek (open, MIT) | DeepSeek V4.1-Flash-1017                | Oct 17                     | ~$0.15 / $0.60            | Current DeepSeek build; the v1 baseline model                               |
| Alibaba (open)       | Qwen3.8 (27B dense, Apache-2.0)         | Aug                        | ~$0.04 / $1.50            | Cheapest credible open coder                                                |

Open-model prices are OpenRouter/aggregator figures and vary by host; confirm on the provider page
at run time.

### 1.2 What independent results say about coding (rough, conflicting)

- **BenchLeader coding score (Nov 25):** Opus 5.5 77.7, Gemini 4 Neon 75.0, Fable 5.2 74.9,
  GPT-6.2 Astra 73.3, Gemini 4 Carbon 72.9.
- **Terminal-Bench 4.1 (Nov 22):** Opus 5.5 and Fable 5.2 tied at 65.8%, GPT-6.2 Sol 61.5%.
  Artificial Analysis's independent Terminal-Bench 4.0 run puts Opus 5.5 and GPT-6 Astra level.
- **Agent-level index (Nov 19):** Gemini 4 Neon 59, Claude (Fable 5.2 / Opus 5.5) 58,
  GPT-6.2 Astra 53.
- **Open weights:** Kimi K3 and GLM-5.3 lead open-model coding benchmarks.

**Takeaway:** the top five frontier models are within a few points of each other. For our job
(write a small Vitest test from a diff), **price and output-token appetite matter more than a
3-point leaderboard gap**, and the right generator should be chosen by measurement on our own
task, not from leaderboards.

> **Disclosure:** this plan was written by Claude (Anthropic). To keep vendor bias out of the
> result, the generator is chosen by a measured bake-off (§3.1), and no judge may come from the
> generator's lab.

---

## 2. Blocking Fixes Before Any Run (ship as `v0.3.0`)

Checking the adapters against the current APIs found that **the newest models would fail today**:

| #   | Problem                                                                                                                                                        | Effect                                                                              | Fix                                                                                                                                                              |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | The Anthropic adapter always sends `temperature`; current Claude models (Fable 5.x, Opus 5.5, Sonnet 5.5, Haiku 5.5) reject sampling parameters with HTTP 400. | Every Claude 5.x call fails.                                                        | Infer capabilities per Claude model id (no `temperature` on 4.6+ and all 5.x), the same way `inferOpenAiCapabilities` does for OpenAI.                           |
| M2  | OpenAI reasoning detection only matches `o*` and `gpt-5*`.                                                                                                     | `gpt-6.2-*` gets `temperature` and `max_tokens` instead of `max_completion_tokens`. | Match any `gpt-[5-9]` (and future majors).                                                                                                                       |
| M3  | No way to set reasoning effort per model (Opus 5.5 defaults to `medium`, GPT-6.2 effort cannot be `none`).                                                     | Runs silently use vendor defaults that differ by model.                             | Add per-model `effort` in config/flags (`output_config.effort`, `reasoning_effort`, Gemini thinking level), and record it in `provenance.llm.*.requestSettings`. |
| M4  | Anthropic `stop_reason: "refusal"` is treated as a normal response with no text.                                                                               | A refusal looks like a parse failure.                                               | Surface refusals as a typed error with the category, and count them in telemetry.                                                                                |
| M5  | Gemini 4 request shape (thinking config, temperature) is untested.                                                                                             | Unknown.                                                                            | Smoke-test, then fix whatever it needs.                                                                                                                          |
| M6  | Determinism used to rely on `temperature: 0`, which reasoning models no longer accept.                                                                         | Live runs aren't repeatable.                                                        | Already covered: every run records LLM traffic (`--record`), and the published recordings are the reproducibility mechanism. State this in ADR-007.              |

**Exit check:** `jittest-ts check-models` passes for every candidate model, then a 3-case smoke run per candidate (§3.1) completes with zero adapter errors.

**Status (v0.3.0, 2026-12-01):** M1–M6 are released in `v0.3.0`, along with Gemini thinking-token accounting and the `check-models` command. A live `check-models` run passed for:

- Claude Opus 5.5 at effort `high`;
- GPT-6.2 Sol at `medium`;
- Gemini 4 Hydrogen at thinking level `MEDIUM`, which confirms the Gemini 4 request shape (M5);
- Kimi K3.1 Pro via OpenRouter at `medium`.

That run also found and fixed an `ANTHROPIC_BASE_URL` incompatibility (the host-only form). Gemini 4 Neon is reachable only on a paid Gemini tier; enable billing before the bake-off.

**Low-cost OpenRouter run tooling (2026-12-02):** three additions support a ~150-case run for $10–20 before the frontier pilot:

- `--openrouter-provider <model>=<host>` (repeatable, on `run`, `benchmark run`, and `check-models`) pins each OpenRouter model to one host and quantization (for example `deepinfra/fp8`) with fallbacks disabled. The pin is recorded in `requestSettings` and feeds the checkpoint fingerprint. Each response's actual host is recorded as `servedBy`. A live `check-models` run confirmed pinned routing for DeepSeek V4.1 Flash (DeepInfra), GLM-5.3 (SiliconFlow), Qwen3.8-27B (Chutes), and Kimi K3.1 Pro (Moonshot AI).
- `--generation-max-tokens`, `--repair-max-tokens`, and `--judge-max-tokens` cap output tokens per call. The caps are recorded in the run config.
- `benchmark mine` proposes post-cutoff cases from a clone's first-parent history:
  - Fix commits whose package also gains test lines become `reverted_fix_proxy` positives, with that test as ground truth.
  - Refactor and feature commits become clean negatives.
  - Titles are label-blind by default: they are built from the changed source paths only, which removes the v1 leak where positives had fabricated "no behavioral change" titles.
  - Splits come from a stable hash. Mined cases are drafts: filter them with `benchmark validate --verify-ground-truth` and curate them before pre-registration.

---

## 3. Model Selection

### 3.1 Generator bake-off (decide by measurement)

**Candidates:**

- **Frontier, mid-price:** Claude Opus 5.5 (effort `high`), GPT-6.2 Sol (`high`), Gemini 4 Neon (`high`).
- **Budget:** Claude Haiku 5.5, DeepSeek V4.1-Flash-1017 (the v1 model, for continuity).

**Protocol:**

- Run `benchmark run` on the v1 **dev split only** (27 cases), so the eval split is never touched.
- Each candidate generates; the same fixed judge panel (§3.2) scores everything.
- `--confirm 2`, `--max-candidates 6`, Docker sandbox.

**Metrics, in priority order:**

1. **Catches per true bug:** the fraction of positive cases with at least one verified, surfaced catch.
2. **False alarms:** surfaced catches on negative cases (must stay 0 to be eligible).
3. **Candidate quality:** the share of generated tests that compile and run on base, plus the RubFake survival rate.
4. **Cost per true catch** and median wall-clock per PR.

**Decision rule:**

- Pick the frontier candidate with the most true catches and zero false alarms; break ties on cost per true catch.
- Keep the best budget candidate as the "budget arm" for Phase B.

**Caveat:** v1 cases are historical commits that may be in these models' training data. This
inflates absolute numbers but should not change the _relative_ ranking much. Phase B fixes it with
post-cutoff PRs.

**Estimated cost:** ~$40–70 for all five candidates (27 cases × 5).

### 3.2 Judge panel (fixed, cross-family)

The judges decide whether a verified catch is a real regression or an intended change. They must
be **independent of the generator** (v1 used one model for both, which inflates confidence) and of
**each other** (different labs).

| Seat    | Model                              | Why                                                                        |
| ------- | ---------------------------------- | -------------------------------------------------------------------------- |
| Judge A | **GPT-6.2 Sol** (effort `medium`)  | Strong and cheap ($2/$10); a different lab from Anthropic and Google       |
| Judge B | **Gemini 4 Neon** (`medium`)       | Strongest Gemini on independent coding scores; mid price                   |
| Judge C | **Kimi K3.1 Pro** (via OpenRouter) | Newest open-weight flagship, so anyone can re-run the judging; a third lab |

**Rules:**

- If the bake-off picks a generator from one of these labs, swap that judge for the next-best model from another lab: Claude Sonnet 5.5, then GLM-5.3.
- Judges see the same fenced prompt as today.
- `disagreementPenalty` becomes active for the first time (it is inert with one judge).

### 3.3 Models deliberately excluded

- **Claude Mythos 5.2, GPT-6 Cyber:** restricted access, so others can't reproduce results with them.
- **Fable 5.2, GPT-6.2 Astra, Gemini 4 Carbon as primary:**
  - each costs 2–4× the mid-price tier for a few points on leaderboards;
  - Fable 5.2 also runs long turns, which hurts per-PR latency.
  - They are used only as a **ceiling arm** on a subset in Phase B, answering "does a frontier flagship catch more?"
- **Gemini 4 Argon:** no public price found; revisit once documented.

### 3.4 Expected cost per PR (primary configuration)

The estimate assumes about 2 generator calls, about 1 repair, and about 2 verified catches per PR,
with 3 judges each.

| Role                  | Tokens in / out (est.) | Cost (Opus 5.5 generator) | Cost (GPT-6.2 Sol generator) |
| --------------------- | ---------------------- | ------------------------- | ---------------------------- |
| Generation + repair   | ~21k / ~15k            | ~$0.38                    | ~$0.19                       |
| 3 judges × ~2 catches | ~36k / ~9k             | ~$0.19                    | ~$0.19                       |
| **Total per PR**      |                        | **~$0.55**                | **~$0.40**                   |

Schema-1.2 reports record real per-role usage, so the pilot replaces these estimates with measured
numbers in its first week.

---

## 4. Phase A — Pilot on Live Pull Requests (≈6 weeks)

### 4.1 Goals

1. **Real-world precision:** when jittest-ts surfaces a catch on a real PR, how often is it a real,
   worth-knowing regression?
2. **Noise:** on how many PRs does it post a wrong warning?
3. **Operations:** how often installs, Docker or providers fail, plus latency and cost per PR.
4. **Usefulness:** would maintainers act on it?

Recall on live PRs is hard to measure and is mostly left to Phase B.

### 4.2 Two tracks

**A1. Shadow mode (no one is bothered), ~200 PRs:**

- Pick 6–8 public TypeScript + Vitest repositories with steady PR traffic. Use the four v1 repos plus a few more (for example Vitest's own ecosystem packages and mid-size libraries).
- For each new upstream PR, a scheduled workflow in **our own fork** checks out base and head and runs jittest-ts with comments posted **only to the fork**.
- Nothing reaches upstream maintainers.
- Runs on GitHub-hosted Linux runners with `sandbox: docker`, network `none`, and advisory mode only.

**A2. Comment mode (2–3 friendly repos), ~4 weeks:**

- Install the Action on jittest-ts itself and 1–2 repos whose maintainers opt in.
- Sticky comments are on; `fail-on-catch` is off.
- Each surfaced catch asks the maintainer for a one-click verdict (👍 real / 👎 not a bug / 🤷 unsure reaction on the comment), collected via the GitHub API at the end.

### 4.3 Labeling

- Every **surfaced** catch, and a random 20% of **borderline** ones, is labeled by **two
  reviewers independently**: _real regression_ / _intended change_ / _bad test_.
- Disagreements are adjudicated, and agreement (Cohen's κ) is reported.
- Reviewers see the catch receipt and the PR, but not the judges' scores.

### 4.4 Engineering needed for the pilot

- **P1:** a `pilot` workflow template for shadow forks (fetch upstream PR refs, run on schedule, rate-limit spend).
- **P2:** `jittest-ts pilot export`, which collects reports, comment reactions and labels into one CSV/JSON dataset.
- **P3:** a per-run spend cap (`--max-cost-usd`), so a runaway PR can't burn the budget. This uses the measured per-role usage.

### 4.5 Success criteria (to proceed to Phase B)

| Metric                                                   | Target                       |
| -------------------------------------------------------- | ---------------------------- |
| Precision of surfaced catches (label = real regression)  | ≥ 70%                        |
| PRs with a wrong surfaced warning                        | ≤ 5%                         |
| Runs that fail operationally (install, Docker, provider) | ≤ 5%                         |
| Median time per PR                                       | ≤ 10 min                     |
| Cost per PR (primary config)                             | ≤ $1                         |
| Maintainer verdicts in A2                                | ≥ 50% 👍 on surfaced catches |

If precision or noise misses its target, Phase A ends with an error analysis and fixes, not with
Phase B.

### 4.6 Budget

| Item                                  | Estimate                                               |
| ------------------------------------- | ------------------------------------------------------ |
| Generator bake-off (§3.1)             | $40–70                                                 |
| A1 shadow, ~200 PRs at ~$0.55         | ~$110                                                  |
| A2 comment mode, ~100 PRs             | ~$55                                                   |
| Buffer (retries, ceiling spot checks) | ~$50                                                   |
| **Total LLM spend**                   | **~$250–300**                                          |
| GitHub Actions minutes                | Free on public forks; ~3–8 min per PR on Linux runners |
| Human labeling                        | ~1–2 min per catch × 2 reviewers                       |

---

## 5. Phase B — v2 Real-World Study for Publication (≈12 weeks)

The goal is a result a skeptical reader can trust and reproduce.

### 5.1 Pre-registration (before any Phase B run)

Commit and tag (`study-v2-prereg`) a protocol fixing:

- the tool version (`v0.3.x`, frozen; **no rule or prompt changes during the study**);
- the model ids and effort settings, and the date window;
- the repositories and PR selection rules;
- the primary metrics and the analysis plan, including the tests, Holm correction and confidence intervals;
- the labeling guide;
- the success and failure thresholds.

Anything decided after seeing results is reported as exploratory. This directly addresses the
RuleTester issue found in v1, where a fix was informed by an eval case.

### 5.2 Component B1 — live shadow study (~1,000 PRs)

- **Repos:** ~20 public TypeScript + Vitest repositories, stratified by size (small, medium, large) and domain (web framework, validation, data fetching, SDKs, tooling). Selection rules are published.
- **PRs:** every PR opened in the study window, run once at its final head commit before merge. Draft, bot and docs-only PRs are excluded by pre-registered rules.
- **Contamination:** all PRs are opened after every model's knowledge cutoff (for example GPT-6.2 Sol's is 2026-06-01), so no model can have memorized them.
- **Labels:** as in §4.3, two blinded reviewers for every surfaced catch and a random sample of borderline and suppressed ones.
- **Delayed ground truth for recall:** 60 days after merge, collect fix commits, reverts and issues that reference the PR (an SZZ-style link). PRs that later needed a bug fix are "known-buggy". Report the share of them jittest-ts flagged, and the share flagged before merge that the project's own CI missed.
- **Sample size:**
  - Precision at ±5% (95% confidence) needs ~250 surfaced catches.
  - A per-PR false-warning rate near 5% at ±2% needs ~450 clean PRs.
  - At the v1 surfacing rate, ~1,000 PRs covers both.

### 5.3 Component B2 — labeled benchmark v2 (~300 cases)

- **True historical bugs:** bug-introducing commits found from later fix commits (SZZ), not only reverted fixes, plus clean changes, balanced about 50/50.
- **Splits:** a dev/eval split by repository. **The eval split is sealed and run once, at the end.**
- **Contamination:** only commits after the models' knowledge cutoffs.
- **Ablations** come offline from the recordings (no extra spend):
  - generation strategy;
  - RubFake on/off and rule-by-rule (LORO);
  - single judge vs the 3-judge ensemble;
  - calibration from dev to eval.

### 5.4 Model arms

| Arm               | Generator                                                                | Judges       | Runs on                     |
| ----------------- | ------------------------------------------------------------------------ | ------------ | --------------------------- |
| **Primary**       | Bake-off winner (§3.1)                                                   | Panel (§3.2) | All of B1 and B2            |
| **Budget**        | Bake-off budget winner                                                   | Panel        | B2, plus a 200-PR B1 sample |
| **Ceiling**       | Claude Fable 5.2 _or_ GPT-6.2 Astra (whichever is not the primary's lab) | Panel        | B2, plus a 100-PR B1 sample |
| **v1 continuity** | DeepSeek V4.1-Flash-1017 (single model, as in v1)                        | Same model   | B2 only                     |

### 5.5 Baselines (what jittest-ts must beat)

1. **The project's own CI:** did existing tests fail on the PR? jittest-ts only adds value on bugs CI missed.
2. **An LLM code reviewer without execution:**
   - the primary generator model is asked to review the same diff and flag bugs;
   - this is scored with the same labeling, and shows what executable receipts add in precision.

### 5.6 What gets published

- A results report (`docs/benchmarks/v2-results.md`) with:
  - the pre-registration link;
  - every metric with confidence intervals and Holm-adjusted tests;
  - per-repo and per-arm tables, plus cost and latency distributions;
  - error analysis of every false warning and a sample of misses;
  - threats to validity.
- **The full dataset:** every report, every LLM recording, labels with reviewer agreement, the manifest, and the scripts to regenerate every table offline.
- Model ids, effort settings and run dates, since providers change models under the same name.

### 5.7 Budget

| Item                                    | Estimate                    |
| --------------------------------------- | --------------------------- |
| B1 primary, 1,000 PRs × ~$0.55          | ~$550                       |
| B1 budget and ceiling samples (300 PRs) | ~$250                       |
| B2, 300 cases × 4 arms                  | ~$500                       |
| Code-review baseline                    | ~$100                       |
| Buffer                                  | ~$200                       |
| **Total LLM spend**                     | **~$1,500–1,700**           |
| Human labeling                          | ~2 reviewers × ~20–30 hours |

---

## 6. Timeline

| Weeks | Work                                                                                            |
| ----- | ----------------------------------------------------------------------------------------------- |
| 1     | Adapter fixes M1–M6 and pilot tooling P1–P3; release `v0.3.0`; smoke test every candidate model |
| 2     | Generator bake-off on the v1 dev split; lock the primary configuration                          |
| 3–6   | Phase A: A1 shadow (~200 PRs) and A2 comment mode; weekly labeling                              |
| 7     | Pilot review against §4.5 and error analysis; go or no-go for Phase B                           |
| 8     | Pre-register Phase B; build the v2 manifest and repository list                                 |
| 9–16  | Phase B data collection: B1 live, B2 benchmark, all arms                                        |
| 17–18 | Delayed ground-truth collection (B1, 60 days after the earliest PRs)                            |
| 19–20 | Analysis, sealed eval run, write-up and publication                                             |

---

## 7. Decisions Needed

1. **Pilot repositories for A2 comment mode:** which 1–2 repos besides jittest-ts itself can we ask?
2. **Labelers:** who are the two independent reviewers (you plus one other person, or a paid reviewer)?
3. **Budget approval:** ~$300 for Phase A, then ~$1,600 for Phase B.
4. **OpenRouter vs direct provider keys** for the open-weight judge. OpenRouter is simpler, but its routing between hosts can change outputs. Pinning a provider is recommended for Phase B.

---

## Sources

- Anthropic model lineup, ids, pricing, and sampling/effort behavior: Anthropic's Claude API reference (models table cached 2026-11-03)
- [Introducing GPT-6.2 Astra and Sol](https://openai.com/index/introducing-gpt-6-2-astra-sol/), [GPT-6.2 Sol model page](https://developers.openai.com/api/docs/models/gpt-6.2-sol), [GPT-6.2 Astra model page](https://developers.openai.com/api/docs/models/gpt-6.2-astra), [OpenAI pricing](https://developers.openai.com/api/docs/pricing)
- [Gemini models](https://aistudio.google.com/docs/models), [Gemini 4 Carbon is now available](https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-carbon-now-available/), [Introducing Gemini 4 Neon](https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/), [Introducing Gemini 4 Hydrogen](https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-hydrogen/), [Google Cloud model pricing](https://cloud.google.com/model-garden/pricing)
- Release trackers: [November 2026 AI model releases](https://tecadmin.net/november-2026-ai-model-releases/), [AI Model Release Tracker](https://www.evertune.ai/resources/ai-model-tracker)
- Open-weight models: [Open-weight models 2026: Kimi K3, Qwen3.8, DeepSeek V4.1](https://slash-digital.io/en/insights/open-weight-models-2026/), [Best Open Source LLMs (November 2026)](https://www.thundercompute.com/blog/best-open-source-llms), [Open-Weight LLMs in 2026](https://www.secondtalent.com/resources/open-weight-llms/)
- Coding comparisons: [BenchLeader best LLM for coding](https://www.benchleader.com/best/llm-for-coding), [Morph best AI model for coding](https://www.morphllm.com/best-ai-model-for-coding), [Morph best AI coding agents](https://www.morphllm.com/best-ai-coding-agents-2026), [vals.ai SWE-bench](https://www.vals.ai/benchmarks/swebench), [llm-stats SWE-bench Verified](https://llm-stats.com/benchmarks/swe-bench-verified)
- Open-model pricing: [OpenRouter pricing on benchlm](https://benchlm.ai/hosts/openrouter), [Open-model API prices](https://getoffgridai.co/api-prices/)
