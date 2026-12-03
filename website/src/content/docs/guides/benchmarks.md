---
title: Benchmarks
description: Mining label-blind cases, validating ground truth, running evaluations, and running offline ablations.
---

`@jittest-ts/benchmark` ships inside the CLI under `jittest-ts benchmark` so accuracy claims can
be reproduced, inspected, and re-scored offline.

## Workflow

### 1. Mine label-blind cases

`benchmark mine` inspects a repository's git history after a cutoff date (for example, after your
models' training cutoffs) and builds a manifest with neutral titles derived only from changed file
paths, preventing title leakage to the judge:

```bash
npx jittest-ts benchmark mine \
  --repo ../hono \
  --repo-id hono \
  --repo-url https://github.com/honojs/hono.git \
  --since 2026-11-01 \
  --out manifest.json
```

### 2. Validate the manifest

Check that every commit exists, builds, and (with `--verify-ground-truth`) that ground-truth
tests reproduce the expected pass/fail behavior:

```bash
npx jittest-ts benchmark validate \
  --manifest manifest.json \
  --repos-dir ../repos \
  --verify-ground-truth
```

### 3. Run the benchmark

```bash
npx jittest-ts benchmark run \
  --manifest manifest.json \
  --repos-dir ../repos \
  --out-dir run/ \
  --generator-model anthropic:claude-opus-5-5 \
  --judge openai:gpt-6.2-sol \
  --judge gemini:gemini-4-hydrogen
```

Every case writes its full JSON report and JSONL LLM recording under `run/`. Checkpoints are
fingerprinted so interrupted runs resume cleanly without mixing incompatible configs.

### 4. Analyze and ablate offline

`benchmark ablate` recomputes precision, recall, F1, PR-AUC, false-positive rate, Wilson 95%
confidence intervals, paired McNemar tests, Leave-One-Rule-Out RubFake ablations, and `dev -> eval`
threshold calibration from the recorded run directory with no API calls:

```bash
npx jittest-ts benchmark ablate \
  --manifest manifest.json \
  --run-dir run/
```

## v1 pilot status

The repository includes the full 52-case v1 pilot run and recordings under `benchmarks/v1/`. A
post-run review found that v1's constructed PR titles leaked the label to the judge, so v1's
numbers should not be cited as real-world accuracy. Read the
[v1 report and limitations](https://github.com/gregmking/jittest-ts/blob/main/docs/benchmarks/v1-results.md)
and the [v2 study plan](https://github.com/gregmking/jittest-ts/blob/main/docs/benchmarks/pilot-and-v2-study-plan.md)
for details.
