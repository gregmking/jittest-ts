---
title: GitHub Action reference
description: Inputs and outputs of the gregmking/jittest-ts composite GitHub Action.
---

Defined in [`action.yml`](https://github.com/gregmking/jittest-ts/blob/main/action.yml). Pin to
`gregmking/jittest-ts@v0` (or a specific release tag / commit SHA).

## Inputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `generator-model` | `""` | Generator spec `<provider>:<model>`. Optional if `jittest.config.json` sets `generatorModel`. |
| `judges` | `""` | Comma- or newline-separated judge specs (or `none`). |
| `sandbox` | `""` | `docker` or `local`. Defaults to config, then `docker` on Linux runners and `local` elsewhere. |
| `docker-image` | `""` | Container image for Docker mode (default `node:22-bookworm-slim`). |
| `max-candidates` | `""` | Maximum candidate tests generated per PR (default `6`). |
| `confirm` | `""` | Additional confirmation runs per revision (default `2`). |
| `strategy` | `""` | `dodgy-diff`, `intent-aware`, or `both` (default `both`). |
| `allow-install-scripts` | `"false"` | Allow install scripts inside Docker install container (trusted repos only). |
| `fail-on-catch` | `"false"` | Fail the step (exit code `2`) if any likely regression is surfaced. |
| `post-comment` | `"true"` | Post or update a PR comment using `GITHUB_TOKEN` from `env`. |
| `comment-mode` | `"sticky"` | `sticky`, `new`, or `none`. |
| `require-comment` | `"false"` | Fail the step if posting the PR comment fails (default logs a warning). |
| `config` | `""` | Explicit path to `jittest.config.json` (default reads from `--base`). |
| `replay` | `""` | Path to a JSONL LLM recording for offline replay. |
| `event-path` | `""` | Explicit pull-request event JSON (default `GITHUB_EVENT_PATH`). |
| `base` / `head` | `""` | Explicit Git ref overrides (default read from event payload). |
| `working-directory` | `"."` | Path to the target Git repository. |
| `output-dir` | `".jittest-out"` | Directory where `jittest-report.json` and `jittest-report.html` are written. |

## Outputs

| Output | Description |
| :--- | :--- |
| `surfaced-count` | Number of surfaced likely regressions |
| `weak-catch-count` | Number of verified `base=PASS` / `head=FAIL` weak catches |
| `exit-code` | Exit code from `jittest-ts run` (`0` clean/advisory, `2` catch surfaced with `fail-on-catch`) |
| `report-json-path` | Path to the generated `PrVerificationReport` JSON file |
| `report-html-path` | Path to the self-contained HTML execution receipt |
