---
title: RubFake filter
description: The 23 deterministic rules that reject hollow or brittle candidate tests before any judge model runs.
---

LLMs frequently write tests that pass on `base` and fail on `head` for bad reasons: asserting on
source text, mocking the module under test, testing a removed function, or relying on wall-clock
timing. `@jittest-ts/rubfake` inspects each candidate's TypeScript AST, diff coupling, and
execution receipt deterministically before paying for judge tokens.

Rules fall into three severities:

- **`KILL`** rules immediately reject a candidate (never sent to judges).
- **`DOWNRANK`** rules apply a negative weight to the RubFake prior.
- **`BOOST`** rules apply a positive weight for clean, high-signal catches.

## Kill rules (10)

| Rule ID | What it rejects |
| :--- | :--- |
| `RF_KILL_NON_WEAK_CATCH` | Receipt verdict is not `VERIFIED_WEAK_CATCH` |
| `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` | Zero active `it()`/`test()` blocks (except allowlisted dynamic harnesses like ESLint `RuleTester`) or `expect.assertions(0)` |
| `RF_KILL_TAUTOLOGICAL_ASSERTION` | Every assertion is syntactically tautological (unless head threw an uncaught crash inside a changed file) |
| `RF_KILL_SNAPSHOT_ASSERTION` | Snapshot matchers (`toMatchSnapshot`, etc.), invalid for ephemeral tests |
| `RF_KILL_SOURCE_TEXT_INSPECTION` | Inspects `.toString()`, volatile stack traces, or reads repo source files via `fs` |
| `RF_KILL_MOCKS_CHANGED_SUT` | Calls `vi.mock(...)` on a file changed by the PR |
| `RF_KILL_REMOVED_SYMBOL_TARGET` | Fails because it calls a symbol intentionally removed in `head` |
| `RF_KILL_UNSAFE_CAST_CRASH` | Uses `as any` / `@ts-ignore` / nullish unsafe cast to induce a null-dereference crash |
| `RF_KILL_TIMING_ASSERTION` | Asserts a threshold over unmocked wall-clock or monotonic timers |
| `RF_KILL_NO_DIFF_COUPLING` | Neither imports/references a changed file/symbol nor executes through one in the head stack trace |

## Downrank rules (9)

| Rule ID | Default weight | Signal |
| :--- | ---: | :--- |
| `RF_DOWNRANK_SIGNATURE_CHANGED` | `-0.35` | Targets a symbol whose TypeScript signature changed |
| `RF_DOWNRANK_EXCESSIVE_MOCKING` | `-0.25` | Mocks collaborator modules or has more mocks than assertions |
| `RF_DOWNRANK_PRIVATE_MEMBER_ACCESS` | `-0.25` | Probes private/internal members or non-exported symbols |
| `RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION` | `-0.20` | Asserts exact spy call counts or invocation order |
| `RF_DOWNRANK_BRITTLE_ERROR_MESSAGE` | `-0.20` | Exact equality check on long error message prose |
| `RF_DOWNRANK_TYPE_ESCAPE_HATCH` | `-0.20` | Uses `as any`, `as unknown as`, or `@ts-*` directives |
| `RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS` | `-0.20` | Only uses weak truthiness/existence matchers |
| `RF_DOWNRANK_WALL_CLOCK_OR_RANDOM` | `-0.15` | Reads unstubbed `Date`, `Math.random`, or `process.env` |
| `RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER` | `-0.15` | Contains `.skip`, `.todo`, or `.only` alongside active tests |

## Boost rules (4)

| Rule ID | Default weight | Signal |
| :--- | ---: | :--- |
| `RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK` | `+0.30` | Type-safe input causes uncaught SUT crash inside a modified diff hunk |
| `RF_BOOST_SUT_CRASH_IN_CHANGED_FILE` | `+0.15` | Type-safe input causes uncaught SUT crash inside a changed source file |
| `RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION` | `+0.20` | Mock-free value/contract assertion against an unchanged exported symbol |
| `RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT` | `+0.10` | Directly imports an unchanged eligible changed symbol |

## Customizing rules

Any rule can be disabled or reweighted in `jittest.config.json` (committed on `base`):

```json
{
  "rubfake": {
    "disabledRules": ["RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT"],
    "weights": {
      "RF_DOWNRANK_BRITTLE_ERROR_MESSAGE": -0.1
    }
  }
}
```
