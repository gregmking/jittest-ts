---
title: GitHub Actions
description: Run jittest-ts on pull requests, upload execution receipts, and handle untrusted fork PRs safely.
---

`jittest-ts` ships a composite GitHub Action (`gregmking/jittest-ts@v0`) that verifies pull
requests, posts or updates a sticky PR comment, writes a summary to `$GITHUB_STEP_SUMMARY`, and
outputs JSON and HTML execution receipts.

Tagged releases (`@v0`, `@v0.4.0`) contain a pre-built bundle, so the runner only needs Node.js
22+. Branch or SHA refs build from source via corepack.

## Same-repository pull requests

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
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # both base and head commits are required

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Run jittest-ts
        id: jittest
        uses: gregmking/jittest-ts@v0
        with:
          generator-model: anthropic:claude-opus-5-5
          judges: openai:gpt-6.2-sol,gemini:gemini-4-hydrogen
          fail-on-catch: false # start advisory; switch to true to gate merges
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
          GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

      - name: Upload execution receipts
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: jittest-receipts
          path: |
            ${{ steps.jittest.outputs.report-json-path }}
            ${{ steps.jittest.outputs.report-html-path }}
```

On Linux runners, `sandbox` defaults to `docker` unless overridden by `jittest.config.json` on the
base branch or by an explicit Action input.

## Precedence

Tunable inputs (`generator-model`, `judges`, `sandbox`, `docker-image`, `max-candidates`,
`confirm`, `strategy`) default to empty strings and are forwarded only when explicitly set:

1. Explicit Action `with:` input (highest priority)
2. `jittest.config.json` committed at `--base`
3. Built-in defaults

## Untrusted fork pull requests

Fork PRs run with a read-only `GITHUB_TOKEN` and no secrets on `pull_request`. Never check out and
run untrusted PR code directly in a job that holds API keys.

### Maintainer-gated `pull_request_target`

Gate runs behind a label that a maintainer applies after reading the diff, and check out **only
`base`** on the runner. `head` is fetched as git data and executed solely inside Docker:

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
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

Remove the label on new pushes (or trigger on `labeled` only) so new commits require a fresh check.

### Alternative: `pull_request` + `workflow_run`

When running offline replays or isolating comment permissions from PR execution:

1. Run `jittest-ts` in a `pull_request` workflow with read-only permissions and upload
   `jittest-report.json`, `jittest-report.html`, and `$GITHUB_EVENT_PATH` as artifacts.
2. In a separate `workflow_run` workflow (with `pull-requests: write`), download the artifact and
   render/post the comment without checking out PR code.

See the [GitHub Action reference](/jittest-ts/reference/github-action/) for every input and output.
