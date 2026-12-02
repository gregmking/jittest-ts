# jittest-ts

An open-source **Catching JiTTests** (Just-in-Time Catching Test Generation) verification engine for TypeScript & Vitest pull requests.

Grounded in Meta's FSE 2026 architecture (_Just-in-Time Catching Test Generation at Meta_, Harman et al.), `jittest-ts` verifies pull requests by generating ephemeral differential tests designed to **pass on `base`** and **fail on `head`**, executing them hermetically across both revisions, filtering brittle or hollow candidates with a deterministic rule engine (`RubFake`), and ranking surviving weak catches with a multi-model judge ensemble fused with RubFake's deterministic prior.

## Design Principles

- **Executable proof over prose review:** Every surfaced PR finding carries a reproducible `base=PASS / head=FAIL` execution receipt verified across repeated runs.
- **Deterministic core first:** Diff/symbol extraction, dual-revision execution, 5-state error classification, flake elimination, and false-positive filtering (`RubFake`) are built and verified without any LLM calls.
- **Target-native execution:** Invokes the target repository's own Vitest installation via a `mergeConfig` overlay (with determinism-preserving overrides) to avoid runner/plugin version skew across real TypeScript monorepos.
- **Explicit threat model:** `LocalWorktreeBackend` prevents accidental side effects (non-loopback network/DNS/UDP, secret env leakage, working-tree mutation, hangs, and—opt-in—`--strict-fs`). For untrusted pull requests and shared CI, `DockerSandboxBackend` (`--sandbox docker`) enforces kernel-level isolation (`--network=none`, `--read-only`, `--cap-drop=ALL`, non-root user, read-only `/workspace`), and installs PR dependencies with base's package-manager configuration and no install-time scripts or hooks (the install container still has network access; see [ADR-012](docs/adr/012-install-trust-boundary-and-ci-distribution.md)). See [SECURITY.md](SECURITY.md) and [docs/ci-github-actions.md](docs/ci-github-actions.md).
- **Reproducible runs:** Reports carry provenance (tool/Node versions, effective config, models), receipts are free of run-specific paths, and LLM traffic can be recorded and replayed offline.

## Repository Layout

```text
packages/
  core/            Zod schemas, SandboxBackend & LlmClient contracts, verdict logic, shared pure utilities
  platform/        Node-only helpers: canonical git, batched blob reads, bounded process spawning, fs
  llm/             Zero-SDK provider adapters, retries/backoff, model capabilities, record/replay
  diff-context/    Git hunk parser + TypeScript Compiler API symbol/signature extractor (revision tsconfig)
  sandbox-runner/  LocalWorktreeBackend & DockerSandboxBackend, Vitest overlay + structured reporter, 5-state classifier
  rubfake/         Declarative rule registry: deterministic AST + receipt + diff false-positive filter
  generators/      Dodgy-Diff + Intent-Aware test generators with strict base-only 1-shot compile repair
  assessor/        Multi-model judge ensemble & unified PR catch ranker
  report/          Text, sticky PR-comment Markdown, and self-contained offline HTML receipt renderers
  benchmark/       Reproducible PR benchmark harness, offline ablation matrix, Wilson CIs, McNemar & fusion calibration
  cli/             `jittest-ts` (`run`, `report`, `view`, `extract-context`, `verify-candidate`, `filter-candidate`, `benchmark`)
action.yml         Composite GitHub Action (`gregmking/jittest-ts@v0.2`) with sticky PR comments & HTML artifacts
docs/
  adr/             Architecture Decision Records (ADR-001 through ADR-011)
  benchmarks/      Published empirical benchmark & ablation reports (v1-results.md)
  reviews/         Code reviews and remediation plans
  ci-github-actions.md  GitHub Actions & untrusted fork-PR security guide
```

## Usage

```bash
# Full pipeline (generator model also judges unless --judge is given)
jittest-ts run --repo . --base main --head my-branch \
  --generator-model anthropic:claude-opus-5-5 --judge openai:gpt-5 \
  --format markdown --fail-on-catch

# Inside GitHub Actions: read base/head/title/body from the event payload
jittest-ts run --github-event "$GITHUB_EVENT_PATH" --generator-model openai:gpt-5

# Check every configured model with one tiny live request (catches unsupported parameters early)
jittest-ts check-models --generator-model anthropic:claude-opus-5-5 --generator-effort high \
  --judge openai:gpt-6.2-sol --judge gemini:gemini-4-neon --judge-effort medium

# Record LLM traffic, then replay it deterministically with no network access
jittest-ts run ... --record llm.jsonl
jittest-ts run ... --replay llm.jsonl

# Containerized untrusted-PR verification + self-contained HTML receipt export
jittest-ts run --repo . --base main --head pr-branch --sandbox docker \
  --generator-model openai:gpt-5 --out report.json --html-out report.html

# Inspect execution receipts locally on 127.0.0.1 (single report or benchmark run dir)
jittest-ts view report.json
jittest-ts report report.json --format markdown --sticky-marker
```

API keys are read from environment variables only (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `OPENROUTER_API_KEY`). Non-secret settings can live in `jittest.config.json` at the repository root. It is read **as committed at `--base`** (never from the PR's working tree, so a PR cannot relax its own verification), or from an explicit `--config <file>`. Precedence: defaults < config file < CLI flags. The GitHub Action only forwards inputs you set, so the base config also wins over Action defaults ([docs/ci-github-actions.md](docs/ci-github-actions.md)).

```json
{
  "generatorModel": "anthropic:claude-opus-5-5",
  "judges": ["openai:gpt-5", "gemini:gemini-2.5-pro"],
  "maxCandidates": 6,
  "llmConcurrency": 4,
  "generatorEffort": "high",
  "judgeEffort": "medium",
  "strictFs": true,
  "rubfake": { "disabledRules": ["RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT"] }
}
```

Run `jittest-ts <command> --help` for every option. Exit codes: `0` success, `1` error, `2` catch surfaced with `--fail-on-catch`, `130` cancelled.

## Build Roadmap & Status

- **Phase 0 (Complete):** Architecture & ADRs ([docs/adr/](docs/adr/)).
- **Phase 1 (Complete):** Deterministic core (`core`, `diff-context`, `sandbox-runner`, `cli`) verified against unit/adversarial suites and real historical commits from `colinhacks/zod` and `modelcontextprotocol/typescript-sdk`.
- **Phase 2 (Complete):** Deterministic `@jittest-ts/rubfake` false-positive killer & true-positive booster (`ADR-006`) + `filter-candidate` CLI command, audited against labeled synthetic, adversarial, and OSS regression fixtures.
- **Phase 3 (Complete — `v0.1`):** Pluggable Dodgy-Diff & Intent-Aware generators, multi-model judge ensemble, model-agnostic `LlmClient` adapters (`ADR-007`), and end-to-end `jittest-ts run` CLI pipeline.
- **Review remediation (Complete):** All findings of the [2026-12-01 full review](docs/reviews/2026-12-01-full-code-review.md), including the Phase 4/5 foundations (keyed record/replay, RubFake weight/ablation config, report provenance, backend-neutral sandbox contract, Markdown reporting).
- **Phase 4 (Complete):** `@jittest-ts/benchmark` reproducible benchmark runner, offline ablation matrix (strategy, RubFake/LORO, single-judge vs ensemble), statistical significance (Wilson 95% CIs, exact McNemar), `dev`→`eval` fusion calibration (`ADR-010`), 52-PR balanced OSS corpus ([benchmarks/v1/manifest.json](benchmarks/v1/manifest.json)), and audited single-model baseline report ([docs/benchmarks/v1-results.md](docs/benchmarks/v1-results.md): **100.0% precision**, **74.1% recall**, **F1 0.851**, **0.0% FPR**, as captured; the run is committed under [benchmarks/v1/run](benchmarks/v1/run) and re-analyzed offline in §10).
- **Post-Phase-5 remediation (Complete):** All findings of the [post-Phase-5 review](docs/reviews/2026-12-01-post-phase5-code-review.md): Docker install trust boundary and sandbox-error classification, bundled Action releases, sanitized PR comments, DNS-rebinding-safe viewer, report schema 1.2 (per-role usage), and benchmark validity fixes ([ADR-012](docs/adr/012-install-trust-boundary-and-ci-distribution.md)).
- **Phase 5 (Complete — `v0.2`):** `DockerSandboxBackend` (`--sandbox docker`), composite GitHub Action ([action.yml](action.yml)) with sticky PR comment upserts & `$GITHUB_STEP_SUMMARY`, self-contained offline HTML export (`--format html` / `jittest-ts report`), and local loopback receipt viewer (`jittest-ts view`) ([ADR-011](docs/adr/011-phase5-docker-ci-and-receipt-viewer.md)).

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test:unit          # fast, with `pnpm test:coverage` for the coverage floor
pnpm test:integration   # real git worktrees + target-native Vitest (Docker suite on Linux)
pnpm bundle:action      # self-contained GitHub Action bundle in dist/action/
```

Set `JITTEST_DEBUG=1` to print stack traces for unexpected CLI errors.

For live model runs, copy [.env.example](.env.example) to `.env` (git-ignored), add your keys, and load it explicitly with Node's flag. The CLI never reads `.env` itself, because a PR checkout could ship one that redirects `*_BASE_URL` to collect your keys. Variables already set in your shell or OS take precedence over `.env`, so remove stale ones if a key seems to be ignored.

```bash
node --env-file=.env packages/cli/dist/bin.js check-models --generator-model anthropic:claude-opus-5-5
```
