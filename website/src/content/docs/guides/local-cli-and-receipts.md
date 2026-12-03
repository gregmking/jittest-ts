---
title: Local CLI and receipts
description: Run jittest-ts against local branches, export HTML receipts, and browse saved reports.
---

## Verifying a local branch

Pass `--repo`, `--base`, and `--head` to verify any two commits or branches in a TypeScript +
Vitest repository:

```bash
npx jittest-ts run \
  --repo ../my-app \
  --base main \
  --head feature/billing-fix \
  --generator-model anthropic:claude-opus-5-5 \
  --judge openai:gpt-6.2-sol \
  --out report.json \
  --html-out report.html
```

To fail a local script or pre-push hook when a likely regression is caught, add `--fail-on-catch`
(exits with code `2` on a surfaced catch).

## Docker isolation locally

If you are checking out an untrusted contributor branch on your laptop, switch to the Docker
backend:

```bash
npx jittest-ts run \
  --repo . \
  --base main \
  --head pr-42 \
  --sandbox docker \
  --generator-model anthropic:claude-opus-5-5 \
  --judge openai:gpt-6.2-sol \
  --html-out report.html
```

## Inspecting receipts

Every run can produce a JSON report (`--out`) and a self-contained HTML report (`--html-out`) that
needs no external scripts, fonts, or network access.

You can also browse one report or an entire benchmark directory through the local loopback viewer:

```bash
# Single report
npx jittest-ts view report.json

# Benchmark run directory
npx jittest-ts view ./benchmark-run/
```

The viewer binds only to `127.0.0.1`, prints a URL containing a random session token, and sets a
strict Content-Security-Policy header.

## Re-rendering saved reports

Turn an existing JSON report into terminal text, sticky-marked GitHub Markdown, or HTML without
re-running tests or calling models:

```bash
npx jittest-ts report report.json --format markdown --sticky-marker
npx jittest-ts report report.json --format html --out report.html
```

## Running single stages

For debugging or custom tooling, three commands run individual pipeline stages:

- `jittest-ts extract-context --repo . --base main --head my-branch`
- `jittest-ts verify-candidate --repo . --base main --head my-branch --candidate candidate.test.ts`
- `jittest-ts filter-candidate --context context.json --receipt receipt.json --candidate candidate.test.ts`
