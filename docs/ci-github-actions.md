# GitHub Actions & CI Integration Guide (`v0.2`)

`jittest-ts` ships a composite GitHub Action (`action.yml`) that runs Catching JiTTests on pull requests, posts or updates a sticky PR comment with reproducible execution receipts, appends a summary to `$GITHUB_STEP_SUMMARY`, and writes a self-contained HTML execution receipt.

Tagged releases (`@v0`, `@v0.x.y`) contain a pre-built bundle, so the runner only needs Node.js 22+. Branch or SHA refs build the CLI from source with corepack the first time.

> Pin third-party actions to a full commit SHA, as this repository's own workflows do. The examples use tags for readability.

---

## Configuration precedence

| Source                                         | Wins over         |
| ---------------------------------------------- | ----------------- |
| An explicit Action input (non-empty)           | everything below  |
| `jittest.config.json` committed at the PR base | built-in defaults |
| Built-in defaults                              | —                 |

Tunable inputs (`generator-model`, `judges`, `sandbox`, `docker-image`, `max-candidates`, `confirm`, `strategy`) default to empty and are only forwarded when set, so the reviewed config on your base branch is the policy. `sandbox` falls back to the config, then to `docker` on Linux runners and `local` elsewhere. The config is never read from the PR head, so a PR cannot relax its own verification.

---

## 1. Same-repository pull requests (`pull_request`)

```yaml
name: Catching JiTTests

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
      - name: Checkout full history for base/head worktrees
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Run jittest-ts (Docker sandbox)
        id: jittest
        uses: gregmking/jittest-ts@v0
        with:
          generator-model: anthropic:claude-opus-5-5 # or set generatorModel in jittest.config.json
          judges: openai:gpt-6.2-sol,gemini:gemini-4-hydrogen
          fail-on-catch: false # advisory first; set true to gate merges
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

      - name: Upload execution receipt artifacts
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: jittest-receipts
          path: |
            ${{ steps.jittest.outputs.report-json-path }}
            ${{ steps.jittest.outputs.report-html-path }}
```

`fetch-depth: 0` (or fetching both `base.sha` and `head.sha`) is required: jittest creates detached worktrees for both commits and reads `jittest.config.json` from base.

Posting the comment is best-effort. If it fails (for example a read-only token), the step logs a warning and keeps the run's result. Set `require-comment: true` to fail instead.

---

## 2. Untrusted fork pull requests

Fork PRs run with a read-only `GITHUB_TOKEN` and no repository secrets on `pull_request`. Never give an untrusted PR's code a job that holds secrets and a write token. Rules:

1. **API keys only via `env:`**, never as inputs. They are never passed to sandboxed processes.
2. **Always `sandbox: docker`** for code you did not write. Candidates run with `--network=none`, a read-only root and workspace, no capabilities, and a non-root user. Dependency installs use base's package-manager configuration with scripts, pnpm hooks, and yarn builds disabled. See [SECURITY.md](../SECURITY.md) for the install phase's residual risk (it still has network access).
3. **Keep `allow-install-scripts: false`** (the default) unless the repository is trusted.

### Recommended: maintainer-gated `pull_request_target`

LLM verification needs API keys, which `pull_request` from forks does not have. Gate fork runs behind a label a maintainer applies after reading the diff:

```yaml
on:
  pull_request_target:
    types: [labeled, synchronize]

permissions:
  contents: read
  pull-requests: write

jobs:
  jittest:
    if: contains(github.event.pull_request.labels.*.name, 'run-jittest')
    runs-on: ubuntu-latest
    steps:
      # Check out BASE only. The head commit is fetched as data and only ever executed inside
      # the Docker sandbox, never on the runner.
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          fetch-depth: 0
      - run: git fetch origin "${{ github.event.pull_request.head.sha }}"
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: gregmking/jittest-ts@v0
        with:
          sandbox: docker
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

Remove the label on every new push (or trigger on `labeled` only) so new commits need a fresh review.

### Alternative: `pull_request` → artifact → `workflow_run`

Use this when the PR job needs no secrets (for example offline `replay`), or to keep comment posting away from PR code:

1. A `pull_request` workflow (read-only token, no secrets) runs jittest and uploads `jittest-report.json`, `jittest-report.html`, and the event payload (`$GITHUB_EVENT_PATH`) as an artifact.
2. A `workflow_run` workflow (has `pull-requests: write`) downloads the artifact, re-renders the comment with `jittest-ts report jittest-report.json --format markdown --sticky-marker`, and posts it. It never checks out or executes PR code. The Action's `event-path` input accepts the downloaded event file.

---

## 3. Viewing receipts locally and re-rendering reports

```bash
# Open the self-contained HTML file directly in any browser (works offline)
open jittest-report.html

# Or launch the loopback-only receipt viewer (prints a URL containing a session token)
jittest-ts view jittest-report.json

# Or browse an entire benchmark run directory
jittest-ts view /path/to/benchmark-run-dir

# Re-render a saved JSON report as sticky-marked Markdown or HTML
jittest-ts report jittest-report.json --format markdown --sticky-marker
jittest-ts report jittest-report.json --format html --out jittest-report.html
```
