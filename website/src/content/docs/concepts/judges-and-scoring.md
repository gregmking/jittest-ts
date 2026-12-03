---
title: Judges and scoring
description: How judge models classify surviving weak catches, handle disagreement, and decide what surfaces.
---

Dual-revision execution proves that a PR changed behavior. It cannot tell whether that change was
a deliberate bug fix, a planned feature, or an accidental regression. That is the judge ensemble's
job.

## Cross-family judging

Whenever possible, configure `--judge` with one or more models from different families than
`--generator-model`:

```bash
jittest-ts run --repo . --base main --head my-branch \
  --generator-model anthropic:claude-opus-5-5 \
  --judge openai:gpt-6.2-sol \
  --judge gemini:gemini-4-hydrogen
```

If no `--judge` is supplied, `jittest-ts` falls back to the generator model and prints a warning.
Using the same model to write and judge tests introduces unmeasured self-preference bias.

## Labels and score fusion

Each judge inspects the diff, the PR metadata (treated as untrusted data, never instructions), the
candidate test, the base/head execution receipts, and the RubFake summary, then outputs:

- a label: `TRUE_REGRESSION`, `INTENDED_CHANGE`, `TEST_FLAW`, or `UNCERTAIN`;
- a confidence score in `[0, 1]`;
- a short rationale.

`@jittest-ts/assessor` combines judge scores into a single catch score:

1. **Ensemble aggregation:** averages judge regression probabilities across the panel.
2. **Disagreement penalty:** when judges diverge beyond `disagreementThreshold`, subtracts
   `disagreementPenalty` so split decisions do not noisily page reviewers.
3. **RubFake blending:** mixes the RubFake prior according to `rubfakeWeight`.
4. **Thresholding:** catches at or above `surfaceThreshold` are surfaced in the report (capped by
   `maxSurfaced`). Catches between `borderlineThreshold` and `surfaceThreshold` are recorded in the
   JSON/HTML report for inspection without cluttering the PR comment.

## Running without a judge

You can pass `--judge none` to skip judge calls. By default, catches are not surfaced without a
judge (`allowRubFakeOnlySurfacing: false`) because intentional bugfixes also pass on `base` and
fail on `head`. Set `"allowRubFakeOnlySurfacing": true` in `jittest.config.json` only when you
explicitly want raw weak-catch receipts (for example, during offline debugging or ablations).
