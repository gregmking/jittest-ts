# GitHub Actions & CI Integration Guide (`v0.2`)

`jittest-ts` provides a root composite GitHub Action (`action.yml`) that runs Catching JiTTests on pull requests, posts/updates a sticky PR comment with reproducible execution receipts, appends a summary to `$GITHUB_STEP_SUMMARY`, and generates a self-contained HTML execution receipt artifact.

---

## 1. Standard Same-Repository Pull Requests (`pull_request`)

Use this workflow for repositories where PR branches live in the same repo (or private org repos):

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
        uses: gregmking/jittest-ts@v0.2
        with:
          generator-model: openai:gpt-5
          judges: anthropic:claude-sonnet-4-5,gemini:gemini-2.5-pro
          sandbox: docker
          max-candidates: 4
          confirm: 2
          fail-on-catch: false # Advisory mode first; set true to gate merges
          post-comment: true
          comment-mode: sticky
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

### Why `fetch-depth: 0`?

`jittest-ts` creates detached `git worktree` checkouts for both `pull_request.base.sha` and `pull_request.head.sha` and reads `jittest.config.json` strictly from `base` (never from the PR head). Fetching both commits (e.g. `fetch-depth: 0` or fetching `base` + `head`) ensures both SHAs are present locally.

---

## 2. Untrusted Fork Pull Requests (Security Best Practices)

Public open-source repositories receive pull requests from untrusted forks. Follow these rules strictly:

1. **Always pass API keys via `env:`**, never as action inputs. `jittest-ts` never passes `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `GITHUB_TOKEN` into test execution sandboxes.
2. **Never use `sandbox: local` on untrusted fork PRs** when secrets exist in the job environment. Always use `sandbox: docker`:
   - Candidate tests execute inside `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges:true` non-root containers with `/workspace` mounted read-only and zero access to host `$HOME` or secrets.
   - Dependency installs inside Docker pass `--ignore-scripts` by default so an untrusted PR head cannot execute arbitrary `postinstall` scripts.
   - `jittest.config.json` is loaded from `--base`, so a fork PR cannot weaken thresholds, isolation, or RubFake rules.
3. **Recommended workflow trigger for public forks:**
   - Trigger on `pull_request_target` **only** if you check out `base` first (never run unisolated host scripts from `head`!), fetch `github.event.pull_request.head.sha` without executing anything from it on the host, and invoke `jittest-ts` with `sandbox: docker` and `allow-install-scripts: false` (the default).
   - Alternatively, gate fork verification behind a maintainer-applied label (e.g. `if: contains(github.event.pull_request.labels.*.name, 'run-jittest')`) so untrusted forks cannot trigger LLM API spend without maintainer approval.

---

## 3. Viewing Receipts Locally & Re-Rendering Reports

Download the `jittest-receipts` artifact from any GitHub Actions run:

```bash
# Open the self-contained HTML file directly in any browser (works 100% offline)
open jittest-report.html

# Or launch the loopback-only (127.0.0.1) interactive receipt viewer
jittest-ts view jittest-report.json

# Or browse an entire 52-PR benchmark run directory
jittest-ts view /path/to/benchmark-run-dir

# Re-render a saved JSON report as sticky-marked Markdown or HTML
jittest-ts report jittest-report.json --format markdown --sticky-marker
jittest-ts report jittest-report.json --format html --out jittest-report.html
```
