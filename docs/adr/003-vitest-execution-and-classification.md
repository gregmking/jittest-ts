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

## Addendum (2026-12-01, review remediation)

- **Structured reporter:** Vitest's built-in JSON reporter only exposes flattened `failureMessages`, so the original `AssertionError`/`actual`/`expected`/`showDiff` checks never had data and classification fell back to message regexes. A generated reporter implementing both `onTestRunEnd` (Vitest >= 3) and the deprecated `onFinished` (Vitest 1.x–3.x) now records each error's `name`, `actual`, `expected`, `showDiff`, `code`, and `stack`; Vitest's JSON reporter still runs alongside it, and its `failureMessages` (with regex heuristics) are used only when the structured report is missing.
- **Overlay overrides:** in addition to the original settings, the overlay forces `retry: 0`, disables coverage and typecheck, disables shuffling/concurrent sequencing and `.only`, and collapses Vitest `projects`/`workspace` onto the project that owns the target package. A target `retry` would otherwise hide exactly the flakiness this ADR's confirmation runs are meant to detect.
- **Reproducible receipts:** worktree, run-directory, and caller-repo paths plus per-run file nonces are replaced with stable placeholders (`<worktree>`, `<run>`, `<repo>`, including realpath spellings such as macOS `/private/var/...`) before classification, so receipts and the prompts built from them are byte-identical across runs.
