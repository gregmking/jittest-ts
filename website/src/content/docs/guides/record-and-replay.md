---
title: Record and replay
description: Capture every LLM interaction to JSONL and replay runs offline with zero network access.
---

LLM outputs are nondeterministic and API calls cost money. `jittest-ts` lets you record every
model exchange during a run and replay it deterministically later.

## Recording a run

Pass `--record <path>` to write every LLM request and response to a JSONL file:

```bash
npx jittest-ts run \
  --repo . \
  --base main \
  --head my-branch \
  --generator-model anthropic:claude-opus-5-5 \
  --judge openai:gpt-6.2-sol \
  --record run-llm.jsonl \
  --out report.json
```

Each line stores the provider, model, request payload fingerprint, response text, token usage, and
serving metadata.

## Replaying offline

Pass `--replay <path>` to run the exact same pipeline with **no API keys and no network calls**:

```bash
npx jittest-ts run \
  --repo . \
  --base main \
  --head my-branch \
  --replay run-llm.jsonl \
  --out replayed-report.json
```

Tests still execute against real git worktrees (or Docker) unless you are only re-rendering a saved
report, so replay lets you:

- verify changes to RubFake rules, scoring weights, or thresholds against real past runs;
- debug a surprising judge score without paying for fresh completions;
- run offline smoke tests in CI with zero secrets.

The [Benchmarks guide](/jittest-ts/guides/benchmarks/) uses the same JSONL recordings to run
offline ablations and Leave-One-Rule-Out analysis across an entire corpus.
