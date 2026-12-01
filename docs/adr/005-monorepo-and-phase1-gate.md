# ADR-005: Monorepo Layout, Toolchain & Phase 1 Verification Gate

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

To avoid premature abstraction or unverified "vibe-coded" scaffolding, the repository must enforce strict TypeScript boundaries and require an empirical verification gate before moving from deterministic execution infrastructure to LLM generation.

## Decision

1. **Toolchain:**
   - `pnpm` workspaces, Node 22+, TypeScript 5.x (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`), ESM-only, `zod` schema validation at package boundaries, Vitest for unit/integration tests, GitHub Actions CI on Linux + Windows.
2. **Phase 1 Package Boundaries:**
   - `@jittest-ts/core` — Zod schemas, `SandboxBackend` interface, shared types.
   - `@jittest-ts/diff-context` — Git diff parser & TypeScript Compiler API extractor.
   - `@jittest-ts/sandbox-runner` — `LocalWorktreeBackend`, overlay Vitest runner, 5-state classifier, flake verifier.
   - `@jittest-ts/cli` — CLI subcommands (`extract-context`, `verify-candidate`).
3. **Phase 1 Exit Gate (Zero LLMs):**
   - Execute `extract-context` and `verify-candidate` against 6–10 real historical bug-introducing commits from anchor OSS repos (`zod`, `modelcontextprotocol/typescript-sdk`, `vitest-dev/vitest` / `tanstack/query`) using their real ground-truth regression tests.
   - Execute 5 adversarial negative-control candidates (compile error on `base`, bug inside test body, uncaught SUT runtime crash, flaky `Math.random()` test, outbound `fetch` test) and verify 100% accurate 5-state classification and clean worktree teardown.
