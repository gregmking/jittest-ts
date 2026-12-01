# ADR-004: `diff-context` — Git Hunk Parsing & TypeScript Compiler API Extraction

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

LLM test generators fail to compile on `base` when given only raw `git diff` patches—they guess import paths, miss helper types, or target symbols that did not exist on `base` or changed signatures between `base` and `head`.

## Decision

1. **Structured Git Hunk Extraction:**
   - Parse `git diff --unified=0 --find-renames <baseSha>..<headSha>` into file-level hunks.
   - Partition files into `sourceFiles` (`.ts`, `.tsx`, `.mts`, `.cts` excluding tests and `.d.ts`), `testFiles`, and `configOrManifestFiles`.
2. **Dual-Program TypeScript Compiler API Analysis:**
   - Load the target package's `tsconfig.json` and construct TypeScript `Program` instances on both `base` and `head`.
   - Map modified line ranges to enclosing declarations (functions, methods, exported arrow functions, class members).
   - Extract `baseSignature` vs. `headSignature`, compute `status: 'modified' | 'added' | 'removed'` and `signatureChanged: boolean`, collect depth-bounded referenced type declarations, and discover up to 2 nearby existing test files importing the changed module.
3. **Deterministic Contract:**
   - Emit a Zod-validated `DiffContextBundle` JSON artifact usable independently of any LLM.

## Consequences

- Generators know upfront which symbols exist on `base` and whether public signatures changed.
- `RubFake` (Phase 2) can deterministically filter signature-mismatch false positives using `signatureChanged`.
