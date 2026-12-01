# jittest-ts

An open-source **Catching JiTTests** (Just-in-Time Catching Test Generation) verification engine for TypeScript & Vitest pull requests.

Grounded in Meta's FSE 2026 architecture (*Just-in-Time Catching Test Generation at Meta*, Harman et al.), `jittest-ts` verifies pull requests by generating ephemeral differential tests designed to **pass on `base`** and **fail on `head`**, executing them hermetically across both revisions, filtering brittle or hollow candidates with a deterministic rule engine (`RubFake`), and ranking surviving weak catches with a calibrated multi-model assessor ensemble.

## Design Principles

- **Executable proof over prose review:** Every surfaced PR finding carries a reproducible `base=PASS / head=FAIL` execution receipt verified across repeated runs.
- **Deterministic core first:** Diff/symbol extraction, dual-revision execution, 5-state error classification, flake elimination, and false-positive filtering (`RubFake`) are built and verified without any LLM calls.
- **Target-native execution:** Invokes the target repository's own Vitest installation via a `mergeConfig` overlay to avoid runner/plugin version skew across real TypeScript monorepos.
- **Explicit threat model:** The `v0.1` `LocalWorktreeBackend` prevents accidental side effects (non-loopback network requests, secret env leakage, working-tree mutation, hangs). Untrusted multi-tenant CI requires `DockerSandboxBackend` (planned for `v0.2`) behind the same `SandboxBackend` interface.

## Repository Layout

```text
packages/
  core/            Zod-validated schemas, SandboxBackend contract, shared types
  diff-context/    Git hunk parser + TypeScript Compiler API symbol/signature extractor
  sandbox-runner/  LocalWorktreeBackend, Vitest overlay runner, 5-state classifier, flake check
  rubfake/         Deterministic AST + receipt + diff false-positive filter & true-positive booster
  cli/             Command-line entrypoints for each pipeline stage
docs/
  adr/             Architecture Decision Records (ADR-001 through ADR-006)
```

## Build Roadmap & Status

- **Phase 0 (Complete):** Architecture & ADRs ([docs/adr/](docs/adr/)).
- **Phase 1 (Complete):** Deterministic core (`core`, `diff-context`, `sandbox-runner`, `cli`) verified against unit/adversarial suites and real historical commits from `colinhacks/zod` and `modelcontextprotocol/typescript-sdk`.
- **Phase 2 (Complete):** Deterministic `@jittest-ts/rubfake` false-positive killer & true-positive booster (`ADR-006`) + `filter-candidate` CLI command, audited against 38 labeled synthetic, adversarial, and OSS regression fixtures.
- **Phase 3 (Next):** Pluggable Dodgy-Diff & Intent-Aware test generators + multi-model assessor ensemble (`v0.1`).
- **Phase 4 (Planned):** Reproducible empirical benchmark across historical bug-introducing and clean TypeScript PRs.
- **Phase 5 (Planned):** GitHub Action, `DockerSandboxBackend`, and local execution receipt viewer (`v0.2`).

## Development

```bash
pnpm install
pnpm build
pnpm test
```
