---
title: How it works
description: The five stages of the jittest-ts pipeline, from git diff to scored PR receipt.
---

`jittest-ts` separates deterministic execution from LLM judgment. Steps 1, 3, and 4 involve no
language models and have their own unit and integration test suites.

## Stage 1: Diff context extraction

Given `--base` and `--head`, `@jittest-ts/diff-context` parses the unified git diff and loads the
changed TypeScript files through the TypeScript compiler API. It resolves:

- changed functions, methods, classes, and exported symbols (modified, added, or removed);
- before-and-after TypeScript type signatures, flagging signature changes explicitly;
- the owning package directory in monorepos and the exact relative import specifier a test in the
  ephemeral test folder should use.

## Stage 2: Candidate generation

`@jittest-ts/generators` splits the `--max-candidates` budget across two strategies:

- **`dodgy-diff`:** sees only the diff and extracted symbols. It hunts for edge cases, boundary
  changes, and subtle regressions without being anchored by the author's PR description.
- **`intent-aware`:** also sees the PR title and body, targeting behaviors that should stay
  unchanged under the PR's stated goal.

If a generated test fails to compile on `base`, it gets up to `--max-base-repairs` (default 1)
compiler-guided repair attempt before being discarded.

## Stage 3: Dual-revision execution

`@jittest-ts/sandbox-runner` checks out detached git worktrees of `base` and `head` and runs each
candidate using the target repository's own Vitest binary and config. Every run is classified into
one of five outcomes:

| Outcome | Meaning |
| :--- | :--- |
| `PASS` | Test compiled and all assertions passed |
| `ASSERTION_FAILURE` | Test ran and a Vitest expectation failed |
| `SUT_RUNTIME_CRASH` | Uncaught exception thrown inside the code under test |
| `TEST_ERROR` | Compile error, import error, or error in test setup |
| `SANDBOX_VIOLATION` | Blocked by network, filesystem, or timeout policy |

A candidate becomes a **weak catch** only if it passes on `base` and fails with
`ASSERTION_FAILURE` or `SUT_RUNTIME_CRASH` on `head`. Every initial weak catch is re-run
`--confirm` additional times (default 2) on both revisions. Any flake drops the candidate.
`SANDBOX_VIOLATION` never counts as a regression.

## Stage 4: Deterministic RubFake filter

Surviving weak catches pass through `@jittest-ts/rubfake`, a declarative 23-rule AST and execution
receipt filter. It kills hollow tests (no assertions, snapshots, source-text reads, mocking the
changed module, timing thresholds) and downranks or boosts remaining catches. See
[RubFake filter](/jittest-ts/concepts/rubfake/).

## Stage 5: Judge ensemble and reporting

`@jittest-ts/assessor` sends surviving catches to one or more judge models. Each judge labels the
catch (`TRUE_REGRESSION`, `INTENDED_CHANGE`, `TEST_FLAW`, or `UNCERTAIN`) with a confidence score.
Scores are combined across judges (with a disagreement penalty when judges split) and filtered
against `surfaceThreshold`. Only catches above the threshold appear in the PR comment and report.
