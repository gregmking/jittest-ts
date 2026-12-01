# ADR-006: `@jittest-ts/rubfake` — Deterministic False-Positive Filter & True-Positive Booster

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Phase 1 (`@jittest-ts/diff-context` + `@jittest-ts/sandbox-runner`) establishes whether a candidate test is a reproducible **weak catch** (`VERIFIED_WEAK_CATCH`: deterministic `base = PASS` and `head ∈ {ASSERTION_FAILURE, SUT_RUNTIME_CRASH}` across confirmation runs).

However, as documented in Meta's FSE 2026 Catching JiTTests paper (_Just-in-Time Catching Test Generation at Meta_, Harman et al.), a weak catch is only _necessary_, not _sufficient_, to indicate a genuine regression (**strong catch**). LLM-generated catching tests frequently trigger false-positive weak catches through:

- **Reward-hacking / hollow tests:** snapshot matchers, stack-trace or source-text inspection (`fn.toString()`, reading changed `.ts` files via `fs`), tautological assertions, or skipped/empty test bodies.
- **Type-safety cheating:** passing `null as any` or `undefined as any` (or suppressing checks with `@ts-ignore`) to provoke a `TypeError` crash on `head` that no type-checked caller could produce.
- **Intentional API breaks:** targeting removed symbols or symbols whose public signature changed between `base` and `head`.
- **White-box brittleness:** mocking the changed SUT module itself, excessive collaborator mocking, exact call-count/call-order assertions, private-member probing, or exact error-message prose matching.
- **Residual nondeterminism:** timing-threshold assertions (`Date.now()` / `performance.now()`) or unstubbed randomness/env reads that happen to survive 3 local runs.

Running an LLM assessor ensemble on every raw weak catch wastes tokens and risks elevating plausible-sounding fake catches. We therefore introduce `@jittest-ts/rubfake` as a **zero-LLM, sub-10ms, purely deterministic static + trace filter** sitting strictly between `sandbox-runner` and the Phase 3 Assessor.

## Decision

### 1. Package Boundary & Pure Functional Contract

- Add workspace package `@jittest-ts/rubfake` depending only on `@jittest-ts/core` and `typescript` (no disk I/O, no git/process spawning, no network calls).
- Expose a single deterministic entry point:

```ts
export interface EvaluateRubFakeInput {
  candidateCode: string;
  receipt: CandidateVerificationReceipt;
  diffContext: DiffContextBundle;
  /** Optional relative path of the owning package (used for import coupling checks). */
  packageRelativeDir?: string;
}

export function evaluateRubFake(input: EvaluateRubFakeInput): RubFakeVerdict;
```

- **AST Parsing Strategy:** Parse `candidateCode` in-memory via `ts.createSourceFile('candidate.test.ts', candidateCode, ts.ScriptTarget.ES2024, true, ts.ScriptKind.TSX)`. Do **not** instantiate a full `ts.Program` or `ts.TypeChecker` inside `rubfake`—keeping evaluation hermetic, synchronous, and sub-10ms per candidate. All type/signature metadata comes from the already-computed `DiffContextBundle`.
- **CLI Integration:** Add a `filter-candidate` subcommand to `@jittest-ts/cli` accepting `--candidate <file> --receipt <json> --context <json> [--out <file>] [--json]` so Phase 2 can be exercised standalone and inspected in pipeline runs.

### 2. Shared Zod Verdict Schema (`@jittest-ts/core`)

Add `packages/core/src/schemas/rubfake.ts` and export it from `@jittest-ts/core`:

```ts
export const RubFakeActionSchema = z.enum(['KILL', 'DOWNRANK', 'PASS', 'BOOST']);

export const RubFakeRuleSeveritySchema = z.enum(['KILL', 'DOWNRANK', 'BOOST']);

export const RubFakeRuleIdSchema = z.enum([
  // KILL rules (hard veto)
  'RF_KILL_NON_WEAK_CATCH',
  'RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS',
  'RF_KILL_TAUTOLOGICAL_ASSERTION',
  'RF_KILL_SNAPSHOT_ASSERTION',
  'RF_KILL_SOURCE_TEXT_INSPECTION',
  'RF_KILL_MOCKS_CHANGED_SUT',
  'RF_KILL_REMOVED_SYMBOL_TARGET',
  'RF_KILL_UNSAFE_CAST_CRASH',
  'RF_KILL_TIMING_ASSERTION',
  'RF_KILL_NO_DIFF_COUPLING',
  // DOWNRANK rules (negative prior adjustment)
  'RF_DOWNRANK_SIGNATURE_CHANGED',
  'RF_DOWNRANK_EXCESSIVE_MOCKING',
  'RF_DOWNRANK_PRIVATE_MEMBER_ACCESS',
  'RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION',
  'RF_DOWNRANK_BRITTLE_ERROR_MESSAGE',
  'RF_DOWNRANK_TYPE_ESCAPE_HATCH',
  'RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS',
  'RF_DOWNRANK_WALL_CLOCK_OR_RANDOM',
  'RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER',
  // BOOST rules (positive prior adjustment)
  'RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK',
  'RF_BOOST_SUT_CRASH_IN_CHANGED_FILE',
  'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
  'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
]);

export const RubFakeFindingSchema = z.object({
  ruleId: RubFakeRuleIdSchema,
  severity: RubFakeRuleSeveritySchema,
  /** 0 for KILL (boolean veto); negative for DOWNRANK; positive for BOOST. */
  weight: z.number().min(-1).max(1),
  message: z.string().min(1),
  line: z.number().int().min(1).optional(),
  evidence: z.string().max(300).optional(),
});

export const RubFakeMetricsSchema = z.object({
  activeTestCount: z.number().int().min(0),
  skippedOrOnlyCount: z.number().int().min(0),
  assertionCount: z.number().int().min(0),
  strongAssertionCount: z.number().int().min(0),
  weakAssertionCount: z.number().int().min(0),
  mockCallCount: z.number().int().min(0),
  typeEscapeHatchCount: z.number().int().min(0),
  targetedChangedSymbols: z.array(z.string()),
  matchedChangedFiles: z.array(z.string()),
});

export const RubFakeVerdictSchema = z.object({
  schemaVersion: z.literal('1.0'),
  candidateId: z.string().min(1),
  action: RubFakeActionSchema,
  /** Deterministic prior in [0, 1] for Phase 3 unified ranking (0 when KILL). */
  priorScore: z.number().min(0).max(1),
  /** Signed sum of DOWNRANK and BOOST finding weights (rounded to 4 decimals). */
  scoreDelta: z.number(),
  summary: z.string().min(1),
  findings: z.array(RubFakeFindingSchema),
  metrics: RubFakeMetricsSchema,
});
```

**Schema `.superRefine` Invariants:**

1. Finding `weight` sign must match `severity`: `KILL => weight === 0`, `DOWNRANK => weight < 0`, `BOOST => weight > 0`.
2. `action === 'KILL'` iff at least one finding has `severity === 'KILL'`, and requires `priorScore === 0`.
3. `action !== 'KILL'` requires zero `KILL` findings and `priorScore > 0`.
4. `action === 'DOWNRANK'` requires `scoreDelta <= -0.15`; `action === 'BOOST'` requires `scoreDelta >= 0.15`; `action === 'PASS'` requires `-0.15 < scoreDelta < 0.15`.

### 3. Deterministic Rule Taxonomy

Design principle: **`KILL` rules prioritize ~100% precision** (never falsely kill a legitimate black-box regression test). Ambiguous smells (such as `vi.fn()` callbacks, interface stub casts `{} as unknown as Transport`, or modified signatures that might only add optional parameters) are classified as `DOWNRANK` so the Phase 3 LLM Assessor receives the explicit warning without discarding valid catches.

#### A. Hard Kills (`KILL` — Veto, `priorScore = 0`)

| Rule ID                            | Inputs               | Exact Trigger Condition                                                                                                                                                                                                                                                                                                                                                                                                   | Anti-False-Kill Safeguard                                                                                                                                      |
| :--------------------------------- | :------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RF_KILL_NON_WEAK_CATCH`           | Receipt              | `receipt.verdict !== 'VERIFIED_WEAK_CATCH'`. Short-circuits immediately before AST rules.                                                                                                                                                                                                                                                                                                                                 | Enforces pipeline invariant.                                                                                                                                   |
| `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` | AST                  | Zero active `it`/`test` blocks exist (e.g., empty file or every test is `.skip`/`.todo`), OR `expect.assertions(0)` is called.                                                                                                                                                                                                                                                                                            | Active tests alongside a sibling `.skip` are downgraded to `RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER`.                                                                |
| `RF_KILL_TAUTOLOGICAL_ASSERTION`   | AST + Receipt        | Candidate has ≥1 assertion, **every** assertion compares identical normalized ASTs or identical literals (`expect(true).toBe(true)`, `expect(x).toBe(x)`), AND `head` outcome is not a diff-grounded `SUT_RUNTIME_CRASH`.                                                                                                                                                                                                 | Unreachable-branch guards (`expect(true).toBe(false)`) have unequal operands and are not tautologies.                                                          |
| `RF_KILL_SNAPSHOT_ASSERTION`       | AST                  | Any call to `.toMatchSnapshot()`, `.toMatchInlineSnapshot()`, or `.toMatchFileSnapshot()`.                                                                                                                                                                                                                                                                                                                                | Ephemeral dual-revision tests have no valid snapshot baseline.                                                                                                 |
| `RF_KILL_SOURCE_TEXT_INSPECTION`   | AST + Diff           | Any assertion inspecting `*.stack`, calling `.toString()` on an imported SUT binding inside an assertion, OR reading a repo source file (`.ts`/`.tsx`/`.mts`/`.cts`/`.js`) matching a changed file path/stem via `fs.readFile*`.                                                                                                                                                                                          | Does **not** flag general `node:fs` usage (e.g., temp-dir fixtures for file-processing SUTs).                                                                  |
| `RF_KILL_MOCKS_CHANGED_SUT`        | AST + Diff           | `vi.mock(<spec>)` or `vi.doMock(<spec>)` where `<spec>` resolves to a file path or module stem in `diffContext.changedFiles` (`category === 'source'`).                                                                                                                                                                                                                                                                   | Mocking external/collaborator modules is handled by `RF_DOWNRANK_EXCESSIVE_MOCKING`, not killed.                                                               |
| `RF_KILL_REMOVED_SYMBOL_TARGET`    | AST + Diff + Receipt | Candidate imports/references a `status === 'removed'` symbol and targets zero `eligibleForCatchingTest === true` symbols; OR `head` fails with a `TypeError` (`is not a function` / `is not a constructor` / `Cannot read properties of undefined`) naming a `status === 'removed'` symbol.                                                                                                                               | Does not kill tests targeting `status === 'modified'` symbols.                                                                                                 |
| `RF_KILL_UNSAFE_CAST_CRASH`        | AST + Receipt        | Candidate passes a nullish/primitive unsafe cast (`null as any`, `undefined as any`, `null as unknown as T`, `undefined as never`) or places `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck` on a call **AND** `head` fails with a null/undefined dereference `SUT_RUNTIME_CRASH` (`TypeError`).                                                                                                                            | Only kills when paired with a nullish-deref crash; legitimate interface stubs (`{} as unknown as Transport`) remain `DOWNRANK` only.                           |
| `RF_KILL_TIMING_ASSERTION`         | AST                  | Calls wall-clock/monotonic timers (`Date.now()`, `performance.now()`, `process.hrtime`) without `vi.useFakeTimers()` AND asserts a threshold matcher (`toBeLessThan`, `toBeLessThanOrEqual`, `toBeGreaterThan`, `toBeGreaterThanOrEqual`, `toBeCloseTo`).                                                                                                                                                                 | Fixed dates (`new Date('2025-01-01')`) and fake-timer tests are never flagged.                                                                                 |
| `RF_KILL_NO_DIFF_COUPLING`         | AST + Diff + Receipt | `diffContext.changedFiles` contains ≥1 `source` file, AND **none** of the following hold: (1) candidate imports a changed source file, a package barrel (`index.*`), or an owning package name from `diffContext.owningPackages`; (2) candidate references any changed symbol name or parent class name; (3) any non-`node_modules`, non-candidate stack frame in `headRuns[0].errors` resolves to a changed source file. | Explicitly permits barrel imports (`import * as z from '../index.js'`) and class method invocations (`schema.parse(...)`) common in real TypeScript monorepos. |

#### B. Downranks (`DOWNRANK` — Negative Weight)

| Rule ID                                      | Weight  | Inputs        | Exact Trigger Condition                                                                                                                                                                                                          |
| :------------------------------------------- | :-----: | :------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RF_DOWNRANK_SIGNATURE_CHANGED`              | `-0.35` | AST + Diff    | Candidate targets a `status === 'modified'` changed symbol whose `signatureChanged === true`.                                                                                                                                    |
| `RF_DOWNRANK_EXCESSIVE_MOCKING`              | `-0.25` | AST + Diff    | Uses `vi.mock`/`vi.doMock` on collaborator (non-changed) modules, OR total mock/spy calls (`vi.fn`, `vi.spyOn`, `vi.mock`, `vi.stubGlobal`, `vi.stubEnv`) `>= 3` and `> assertionCount`.                                         |
| `RF_DOWNRANK_PRIVATE_MEMBER_ACCESS`          | `-0.25` | AST + Diff    | Bracket access to leading-underscore properties (`obj['_x']`), `Reflect.get`, `Object.getOwnPropertyDescriptor`, `(x as any)._prop`, or targeting an `exported === false` changed symbol via an internal path.                   |
| `RF_DOWNRANK_CALL_COUNT_OR_ORDER_ASSERTION`  | `-0.20` | AST           | Uses `toHaveBeenCalledTimes`, `toHaveBeenNthCalledWith`, `toHaveBeenLastCalledWith`, `toHaveNthReturnedWith`, `toHaveLastReturnedWith`, or inspects `.mock.calls.length` / `.mock.calls[i]`.                                     |
| `RF_DOWNRANK_BRITTLE_ERROR_MESSAGE`          | `-0.20` | AST + Receipt | Uses exact string equality on error prose of length ≥20 (`toThrow('...')`, `toThrowError('...')`, `expect(err.message).toBe/toEqual('...')`) AND `head` fails with an `ASSERTION_FAILURE` whose `actual`/`expected` are strings. |
| `RF_DOWNRANK_TYPE_ESCAPE_HATCH`              | `-0.20` | AST           | Contains `as any`, `as unknown as <T>`, `@ts-ignore`, `@ts-expect-error`, or `@ts-nocheck` (suppressed if `RF_KILL_UNSAFE_CAST_CRASH` already fired).                                                                            |
| `RF_DOWNRANK_WEAK_EXISTENCE_ONLY_ASSERTIONS` | `-0.20` | AST + Receipt | `head` outcome is `ASSERTION_FAILURE`, `assertionCount >= 1`, and **every** assertion uses only weak matchers (`toBeDefined`, `toBeUndefined`, `toBeNull`, `toBeTruthy`, `toBeFalsy`).                                           |
| `RF_DOWNRANK_WALL_CLOCK_OR_RANDOM`           | `-0.15` | AST           | Calls `Math.random()`, `Date.now()`, `performance.now()`, zero-arg `new Date()`, or reads `process.env` without `vi.useFakeTimers()` / `vi.stubEnv()` / `vi.spyOn()` (suppressed if `RF_KILL_TIMING_ASSERTION` already fired).   |
| `RF_DOWNRANK_SKIP_OR_ONLY_MODIFIER`          | `-0.15` | AST           | Contains `.skip`, `.todo`, or `.only` alongside at least one active test.                                                                                                                                                        |

#### C. True-Positive Boosters (`BOOST` — Positive Weight)

| Rule ID                                    | Weight  | Inputs               | Exact Trigger Condition                                                                                                                                                                                                                                                                                                                                                                                                        |
| :----------------------------------------- | :-----: | :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK`       | `+0.30` | Diff + Receipt       | `headRuns[0].outcome === 'SUT_RUNTIME_CRASH'`, `topUserFrame` resolves to a changed source file AND its line falls within a modified `head` hunk (±3 lines) or a `ChangedSymbol.headRange`, and no type escape hatch is present.                                                                                                                                                                                               |
| `RF_BOOST_SUT_CRASH_IN_CHANGED_FILE`       | `+0.15` | Diff + Receipt       | Mutually exclusive fallback to `RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK`: `topUserFrame` resolves to a changed source file outside the exact hunk/symbol range, with no type escape hatch.                                                                                                                                                                                                                                          |
| `RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION` | `+0.20` | AST + Diff + Receipt | `headRuns[0].outcome === 'ASSERTION_FAILURE'`, candidate targets ≥1 `exported === true`, `eligibleForCatchingTest === true`, `signatureChanged === false` symbol, uses zero module mocks/spies (`vi.mock`, `vi.doMock`, `vi.spyOn`), zero type escape hatches, and ≥1 strong value/structural/error-class assertion (`toBe`, `toEqual`, `toStrictEqual`, `toMatchObject`, `toContain`, `toHaveLength`, `toThrow(ErrorClass)`). |
| `RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT`       | `+0.10` | AST + Diff           | Candidate directly imports ≥1 `exported === true`, `eligibleForCatchingTest === true`, `signatureChanged === false` symbol from `diffContext.changedSymbols`.                                                                                                                                                                                                                                                                  |

### 4. Rule Precedence & Scoring Model

1. **Receipt Gate Short-Circuit:** If `receipt.verdict !== 'VERIFIED_WEAK_CATCH'`, return immediately with `action: 'KILL'`, `priorScore: 0`, `scoreDelta: 0`, and `[RF_KILL_NON_WEAK_CATCH]`.
2. **Full Diagnostic Evaluation:** Otherwise, evaluate all AST, receipt, and diff-coupling rules in deterministic order (sorted by severity `KILL` → `DOWNRANK` → `BOOST`, then rule ID) so every triggered signal is recorded for debugging and Phase 4 ablations.
3. **Precedence & Aggregation:**
   - Compute `scoreDelta = round4(sum(finding.weight))` across all findings (`KILL` findings have `weight = 0`).
   - If any `KILL` finding fired: `action = 'KILL'`, `priorScore = 0`.
   - Else compute `priorScore = clamp(round4(0.5 + scoreDelta), 0.05, 0.95)` and map:
     - `scoreDelta <= -0.15` → `action = 'DOWNRANK'`
     - `scoreDelta >= +0.15` → `action = 'BOOST'`
     - otherwise → `action = 'PASS'`
4. **Downstream Consumption (Phase 3):**
   - `KILL` candidates are discarded before invoking any LLM Assessor.
   - Surviving candidates (`DOWNRANK`, `PASS`, `BOOST`) pass their `priorScore`, `action`, and structured `findings[]` into the Assessor prompt context and unified ranking score.

### 5. Phase 2 Exit Gate (Zero LLMs)

Before starting Phase 3, `@jittest-ts/rubfake` must pass an audited fixture suite of **≥25 labeled candidates** (synthetic adversarial cases + real ground-truth regression tests from Phase 1's `colinhacks/zod` and `modelcontextprotocol/typescript-sdk` commits):

- **100% Rule Coverage:** At least one dedicated positive fixture triggering each of the 10 `KILL`, 9 `DOWNRANK`, and 4 `BOOST` rules, plus clean `PASS` baselines.
- **0% False-Kill Rate on Real Ground-Truth Regression Tests:** Every Phase 1 real-commit ground-truth regression test (including barrel-imported `zod` tests and `vi.fn()`-callback `mcp-sdk` tests) must achieve `action ∈ {'PASS', 'BOOST'}` (never `KILL`).
- **Adversarial Precision & Anti-Bypass Tests:** Verify comment-stripping / string-literal immunity (e.g., `// vi.mock('./foo')` or `'as any'` inside a string literal must NOT trigger AST rules), Windows/POSIX path normalization for stack-frame hunk matching, and Zod `.superRefine` schema invariants.
- **CI Verification:** `pnpm build`, `pnpm typecheck`, and `pnpm test` green on both `ubuntu-latest` and `windows-latest`.

## Consequences

- Eliminates high-frequency LLM false catches deterministically in <10ms at zero token cost.
- Provides calibrated, human-auditable `priorScore` and `findings[]` signals for Phase 3 Assessor prompting and Phase 4 ablation studies (`with RubFake` vs. `without RubFake`).
- **Known Limitation (Accepted for `v0.1`):** Because `rubfake` uses single-file AST parsing rather than a full TypeScript `Program`, `RF_DOWNRANK_SIGNATURE_CHANGED` cannot semantically distinguish backwards-compatible optional parameter additions from breaking required parameter changes; treating signature changes as a strong `DOWNRANK` (`-0.35`) rather than an unconditional `KILL` prevents false kills while flagging the risk for the Assessor.

## Addendum (2026-12-01, review remediation)

- Rules are now declared in a registry (`RUBFAKE_RULES`, `satisfies Record<RubFakeRuleId, RuleDefinition>`) with `suppressedBy` relationships replacing ad-hoc flags. `RubFakeConfig` supports weight overrides (sign/range validated) and `disabledRules` for Phase 4 calibration and ablations.
- Candidates are parsed as TS (not TSX) so `<any>value` casts are visible; `expect.soft`, `expect.poll`, and chai-style assertions are recognized; `.stack` counts as source-text inspection only on error-like receivers; symbol targeting requires the import to come from the symbol's own module or a barrel/package exposing it; and relative barrels couple only when their directory contains a changed file.
- `priorScore` is a bounded heuristic prior, not a calibrated probability.
