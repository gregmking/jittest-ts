---
title: CLI reference
description: Subcommands, common flags, and exit codes for the jittest-ts CLI.
---

Run `jittest-ts <command> --help` for the complete option list of any subcommand.

## Commands

| Command | Purpose |
| :--- | :--- |
| `jittest-ts run` | Run the full diff-to-verdict pipeline on a PR or commit range |
| `jittest-ts check-models` | Verify provider credentials and model IDs with one small test request each |
| `jittest-ts view <path>` | Start the loopback-only (`127.0.0.1`) HTML receipt viewer for a JSON report or run directory |
| `jittest-ts report <file>` | Re-render a saved JSON report as `text`, `markdown`, or `html` |
| `jittest-ts extract-context` | Run Stage 1 only (git hunk + TypeScript compiler API symbol extraction) |
| `jittest-ts verify-candidate` | Run Stage 3 only (execute one candidate test file on `base` and `head`) |
| `jittest-ts filter-candidate` | Run Stage 4 only (evaluate RubFake rules on a candidate + receipt) |
| `jittest-ts benchmark <subcommand>` | `mine`, `validate`, `run`, and `ablate` benchmark corpora |

## Common `run` flags

| Flag | Description |
| :--- | :--- |
| `--repo <dir>` | Path to the target git repository (default `.`) |
| `--base <ref>` / `--head <ref>` | Base and head git refs to compare |
| `--github-event <path>` | Read base, head, PR number, title, and body from a GitHub Actions event JSON |
| `--generator-model <provider:model>` | Model spec for candidate test generation |
| `--judge <provider:model \| none>` | Judge model spec; repeat for an ensemble, or pass `none` |
| `--strategy <mode>` | `dodgy-diff`, `intent-aware`, or `both` (default `both`) |
| `--max-candidates <n>` | Maximum candidate tests generated per run (default `6`) |
| `--confirm <n>` | Additional confirmation runs per revision after an initial catch (default `2`) |
| `--sandbox <local \| docker>` | Execution sandbox backend |
| `--strict-fs` | Enable Node.js permission-model file-system restrictions in local mode |
| `--config <path>` | Explicit config file path (otherwise reads `jittest.config.json` at `--base`) |
| `--record <path>` / `--replay <path>` | Record or replay LLM JSONL traffic |
| `--out <path>` / `--html-out <path>` | Write JSON report and/or self-contained HTML receipt |
| `--format <text \| markdown \| json>` | Output format written to stdout |
| `--post-comment` | Post or update a PR comment using `GITHUB_TOKEN` |
| `--fail-on-catch` | Exit with code `2` if any likely regression is surfaced |

## Exit codes

| Code | Meaning |
| :--- | :--- |
| `0` | Success (no surfaced catches, or advisory mode without `--fail-on-catch`) |
| `1` | CLI usage error, configuration error, or runtime failure |
| `2` | One or more likely regressions surfaced with `--fail-on-catch` |
| `130` | Cancelled by `SIGINT` / `SIGTERM` after cleaning up temporary worktrees |

Set `JITTEST_DEBUG=1` to print stack traces on unexpected CLI errors.
