# jittest-ts

[![CI](https://github.com/gregmking/jittest-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/gregmking/jittest-ts/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/jittest-ts)](https://www.npmjs.com/package/jittest-ts)
[![GitHub Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-jittest--ts-blue?logo=github)](https://github.com/marketplace/actions/jittest-ts-catching-pr-verification)
[![Release](https://img.shields.io/github/v/release/gregmking/jittest-ts)](https://github.com/gregmking/jittest-ts/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Executable evidence for pull-request review.** `jittest-ts` reads a TypeScript pull request and
writes throwaway tests aimed at the change. It runs each test against the code before the PR
(`base`) and after it (`head`). A test that **passes on base and fails on head**, repeatedly, is
direct evidence that the PR changed behavior. A judge model then decides whether that change looks
intended or like a regression. Only likely regressions are reported, each with the test and an
execution receipt.

LLM review bots give opinions. This gives a failing test you can run yourself.

- **[Documentation](https://gregmking.github.io/jittest-ts/):** quick start, GitHub Actions setup,
  security model, RubFake rules, and CLI / configuration reference.
- **[Project page](https://gregmking.com/projects/jittest-ts):** overview, design decisions, sample
  HTML receipt, and benchmark review.
- **[Essay](https://gregmking.com/writing/how-my-benchmark-fooled-its-judge):** how the v1 pilot
  benchmark leaked labels to its own LLM judge, and what changed in v2.

`jittest-ts` is an independent, open-source implementation of the _Catching JiTTests_ approach in
_Just-in-Time Catching Test Generation at Meta_ (Harman et al., FSE 2026), adapted for TypeScript
and Vitest. It is not affiliated with Meta.

## What a finding looks like

An excerpt of a real PR comment. This case comes from the v1 benchmark: an earlier Hono fix to
`getMimeType` was reverted so that the bug comes back.

<!-- prettier-ignore -->
> ### getMimeType does not leak inherited Object.prototype members
>
> - **Candidate:** `dodgy-diff-02` targeting `getMimeType`
> - **Score:** 0.79 (judges: TRUE_REGRESSION, RubFake: PASS 0.40)
> - **Receipt:** base `PASS, PASS` → head `ASSERTION_FAILURE, ASSERTION_FAILURE`
> - **Head failure:** AssertionError: expected [Function Object] to be undefined
>
> ```ts
> import { describe, it, expect } from 'vitest'
> import { getMimeType } from '../src/utils/mime.js'
>
> describe('getMimeType prototype safety', () => {
>   it('returns undefined for a filename whose extension matches an inherited prototype member', () => {
>     expect(getMimeType('file.constructor')).toBeUndefined()
>   })
> })
> ```

The same report can be exported as a self-contained HTML receipt or browsed locally with
`jittest-ts view`.

## How it works

```mermaid
flowchart LR
  A[PR diff] --> B[Extract changed symbols<br/>TypeScript compiler API]
  B --> C[Generate candidate tests<br/>two LLM strategies]
  C --> D[Run on base and head<br/>isolated worktrees, repeated]
  D -->|pass on base, fail on head| E[RubFake<br/>deterministic filter]
  E --> F[Judge ensemble<br/>intended or regression?]
  F --> G[PR comment + receipts]
```

1. **Diff context.** A git hunk parser and the TypeScript compiler API find the changed functions
   and their signatures, and resolve import paths for the owning package.
2. **Generation.** Two strategies write Vitest tests. `dodgy-diff` sees only the code change, while
   `intent-aware` also sees the PR's title and description. Candidates that fail to compile on base
   get one repair attempt.
3. **Dual-revision execution.** Each candidate runs in detached worktrees of both revisions, using
   the repository's own Vitest installation and a five-state outcome classifier. Repeated runs
   filter out flaky tests.
4. **RubFake.** A declarative rule engine rejects hollow or brittle tests, such as tests with no
   assertions, wall-clock or randomness dependence, or over-specified call order. It also boosts
   strong signals. No LLM is involved.
5. **Assessment.** One or more judge models label each surviving catch. Their scores are fused with
   RubFake's prior, and only catches above a calibrated threshold are reported.

The deterministic core (steps 1, 3 and 4) was built and tested before any LLM code. Model calls can
be recorded and replayed offline, so a run can be reproduced exactly.

## Status

`v0.4.0` is the current release. The full pipeline works end to end as an npm CLI (`jittest-ts`) and
as a GitHub Action (`gregmking/jittest-ts@v0`):

- adapters for Anthropic, OpenAI, Gemini, OpenRouter, and Ollama, with reasoning-effort control;
- a Docker sandbox for untrusted PRs;
- sticky PR comments, HTML receipts, and a local receipt viewer;
- a reproducible benchmark harness with ablations, confidence intervals, and calibration.

**Results so far are preliminary.** The [v1 benchmark](docs/benchmarks/v1-results.md) is a 52-case
pilot with a budget model. A later review found that its constructed PR titles leaked the correct
label to the judge, so its headline numbers likely overstate accuracy. Read that report's
limitations before citing it. The next study fixes these problems
([plan](docs/benchmarks/pilot-and-v2-study-plan.md)):

- label-blind titles (`benchmark mine` now generates them);
- cases from commits made after the models' training cutoffs, across more repositories;
- a cross-family judge panel;
- a larger corpus.

## Quick start

### GitHub Action

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  jittest:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # both revisions are needed
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: gregmking/jittest-ts@v0
        with:
          generator-model: anthropic:claude-opus-5-5
          judges: openai:gpt-6.2-sol,gemini:gemini-4-hydrogen
          fail-on-catch: false # advisory first
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

On Linux runners the Action uses the Docker sandbox by default, and it posts one sticky comment per
PR. See the [GitHub Actions guide](https://gregmking.github.io/jittest-ts/guides/github-actions/)
for fork PRs, artifacts, and every input.

### CLI (npm)

Requires Node.js 22+ and a TypeScript + Vitest repository.

```bash
# Confirm your models and keys work (one tiny request each)
npx jittest-ts check-models \
  --generator-model anthropic:claude-opus-5-5 --judge openai:gpt-6.2-sol

# Verify a branch against main and write an HTML receipt
npx jittest-ts run --repo . --base main --head my-branch \
  --generator-model anthropic:claude-opus-5-5 --judge openai:gpt-6.2-sol --html-out report.html
```

Or install globally with `npm install -g jittest-ts`. API keys are read from environment variables
only (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`,
`OPENROUTER_API_KEY`). The CLI never reads `.env` on its own, because an untrusted PR checkout could
ship one that redirects `*_BASE_URL` to collect your keys.

## Usage

```bash
# Full pipeline (the generator model also judges unless --judge is given, with a warning)
jittest-ts run --repo . --base main --head my-branch \
  --generator-model anthropic:claude-opus-5-5 --judge openai:gpt-6.2-sol \
  --format markdown --fail-on-catch

# Inside GitHub Actions: read base/head/title/body from the event payload
jittest-ts run --github-event "$GITHUB_EVENT_PATH" --generator-model anthropic:claude-opus-5-5

# Untrusted PRs: kernel-level isolation, plus a self-contained HTML receipt
jittest-ts run --repo . --base main --head pr-branch --sandbox docker \
  --generator-model anthropic:claude-opus-5-5 --out report.json --html-out report.html

# Record LLM traffic, then replay it deterministically with no network access
jittest-ts run ... --record llm.jsonl
jittest-ts run ... --replay llm.jsonl

# Inspect receipts locally on 127.0.0.1, or re-render a saved report
jittest-ts view report.json
jittest-ts report report.json --format markdown --sticky-marker

# Benchmarks: mine label-blind cases, validate them, run, and analyze offline
jittest-ts benchmark mine --repo ../hono --repo-id hono --repo-url https://github.com/honojs/hono.git \
  --since 2026-11-01 --out manifest.json
jittest-ts benchmark validate --manifest manifest.json --repos-dir ../repos --verify-ground-truth
jittest-ts benchmark run --manifest manifest.json --repos-dir ../repos --out-dir run/ ...
jittest-ts benchmark ablate --manifest manifest.json --run-dir run/
```

Other commands: `extract-context`, `verify-candidate`, and `filter-candidate` run single pipeline
stages. Run `jittest-ts <command> --help` for every option. Exit codes: `0` success, `1` error,
`2` catch surfaced with `--fail-on-catch`, `130` cancelled.

### Configuration

Non-secret settings can live in `jittest.config.json`, which is read **as committed at `--base`**,
so a PR cannot relax its own verification. Precedence: defaults < config file < CLI flags.

```json
{
  "generatorModel": "anthropic:claude-opus-5-5",
  "judges": ["openai:gpt-6.2-sol", "gemini:gemini-4-hydrogen"],
  "maxCandidates": 6,
  "generatorEffort": "high",
  "judgeEffort": "medium",
  "strictFs": true,
  "rubfake": { "disabledRules": ["RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT"] }
}
```

## Security model

Generated tests and the PR's own code run on your machine or runner, so isolation is part of the
design:

- **`LocalWorktreeBackend`** (default for local use) guards against accidental side effects. It
  blocks non-loopback network access, keeps secret environment variables out of test processes,
  prevents changes to your working tree, and enforces timeouts. `--strict-fs` adds file-system
  restrictions.
- **`DockerSandboxBackend`** (`--sandbox docker`; the Action's default on Linux runners) is for
  untrusted PRs. It runs tests with `--network=none`, a read-only root, all capabilities dropped,
  and a non-root user. Dependencies are installed using base's package-manager config, with install
  scripts disabled.

Model output is treated as untrusted input throughout: PR text cannot change the judge's labeling
rules, and comments are sanitized before posting. See [SECURITY.md](SECURITY.md) and
[ADR-012](docs/adr/012-install-trust-boundary-and-ci-distribution.md) for the remaining trust
boundaries.

## Repository layout

```text
packages/
  core/            Zod schemas, sandbox and LLM contracts, verdict logic, shared utilities
  platform/        Node helpers: canonical git, batched blob reads, bounded process spawning
  llm/             SDK-free provider adapters, retries, model capabilities, record/replay
  diff-context/    Git hunk parser and TypeScript compiler API symbol extractor
  sandbox-runner/  Local worktree and Docker backends, Vitest overlay, outcome classifier
  rubfake/         Deterministic rule engine for hollow or brittle tests
  generators/      dodgy-diff and intent-aware generators with one-shot compile repair
  assessor/        Judge ensemble and catch ranking
  report/          Text, PR-comment Markdown, and offline HTML renderers
  benchmark/       Case mining, benchmark runner, ablations, statistics, calibration
  cli/             The jittest-ts command
action.yml         Composite GitHub Action (gregmking/jittest-ts@v0)
benchmarks/v1/     v1 manifest and the full captured run (reports and LLM recordings)
website/           Starlight documentation site (gregmking.github.io/jittest-ts)
```

## Documentation

The documentation site is **[gregmking.github.io/jittest-ts](https://gregmking.github.io/jittest-ts/)**,
built from [`website/`](website/) on every push to `main`.

- **Design:** [Architecture decision records](docs/adr/) (ADR-001 to ADR-012) cover worktrees,
  sandboxing, classification, RubFake, the LLM trust boundary, benchmarking, and CI distribution.
- **Security:** [SECURITY.md](SECURITY.md) and the
  [GitHub Actions guide](https://gregmking.github.io/jittest-ts/guides/github-actions/), including
  fork PRs.
- **Benchmarks:** [v1 pilot results and limitations](docs/benchmarks/v1-results.md) and the
  [v2 study plan](docs/benchmarks/pilot-and-v2-study-plan.md).
- **Process:** [code reviews and remediation plans](docs/reviews/) written during development.

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test:unit          # fast; `pnpm test:coverage` enforces the coverage floor
pnpm test:integration   # real git worktrees and target-native Vitest (Docker suite on Linux)
pnpm bundle:action      # self-contained Action bundle in dist/action/
pnpm bundle:npm         # publishable npm CLI package in dist/npm/
```

Set `JITTEST_DEBUG=1` to print stack traces for unexpected CLI errors. When running from a local
checkout with a `.env` file, pass `node --env-file=.env packages/cli/dist/bin.js ...`; shell and OS
environment variables take precedence over `--env-file=.env`.

## License

[MIT](LICENSE) © 2026 Gregory King
