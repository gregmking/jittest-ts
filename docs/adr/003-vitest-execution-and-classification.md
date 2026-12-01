# ADR-003: Target-Native Vitest Execution, 5-State Outcome & 3-Way Error Classification

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Importing our own bundled copy of Vitest to run tests inside arbitrary target repositories causes ESM and Vite plugin mismatches across Vitest major versions. Separately, treating any non-zero exit on `head` as a catch creates noisy false positives (compile/import errors, bugs inside the generated test), while checking only for `AssertionError` misses genuine uncaught runtime crashes in the System Under Test (SUT).

## Decision

1. **Target-Native Vitest Invocation:**
   - Spawn the target repository's own `vitest` binary (`<worktree>/node_modules/.bin/vitest`) via `child_process.spawn`.
   - Generate a temporary overlay config (`__ephemeral_catch__/vitest.overlay.mts`) using `mergeConfig` over the target package's existing `vitest.config.*` to scope `include` to the candidate file, prepend our network guard `setupFiles`, force `pool: 'forks'`, and emit structured JSON via `--reporter=json --outputFile=<receiptPath>`.
2. **5-State Revision Outcome Classification:**
   - `PASS`: Exit `0`, `numPassedTests >= 1`, `numFailedTests === 0`, zero suite/file errors.
   - `ASSERTION_FAILURE`: Task-level `AssertionError` (`actual`/`expected`/`showDiff` present or `name === 'AssertionError'`).
   - `SUT_RUNTIME_CRASH`: Task-level non-assertion runtime exception whose top user-land stack frame (excluding `node_modules` and `vitest`) resolves inside the SUT (outside `__ephemeral_catch__/`).
   - `COLLECTION_OR_SETUP_ERROR`: `numTotalTests === 0`, suite/file/hook errors, TS/Vite transform/import errors, or non-assertion errors whose top user-land stack frame originates inside `__ephemeral_catch__/`.
   - `SANDBOX_VIOLATION`: `ERR_SANDBOX_NET_BLOCKED` or hard timeout/OOM kill.
3. **Verified Weak Catch & Flake Elimination:**
   - A candidate is `VERIFIED_WEAK_CATCH` iff Run 1 produces `base = PASS` and `head ∈ {ASSERTION_FAILURE, SUT_RUNTIME_CRASH}`, AND `confirmationRuns` (default `2`, total `3` runs on each revision) reproduce the exact same outcome class with zero flips. Any flip yields `FLAKY`.

## Consequences

- Eliminates Vitest version skew across target repositories.
- Separates genuine SUT crashes from bugs inside generated candidate tests.
- Guarantees every surfaced weak catch is deterministically reproducible.
