# ADR-002: Execution Isolation & `SandboxBackend` Interface

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

LLM-generated catching tests are untrusted code executed automatically. Even benign hallucinations can trigger outbound HTTP requests, leak secrets from `process.env`, hang in infinite loops, or write files outside temporary paths.

## Decision

1. **`SandboxBackend` Contract:**
   - Define a backend-agnostic `SandboxBackend` interface (`prepare`, `runCandidate`, `cleanup`) in `@jittest-ts/core`.
   - Ship `LocalWorktreeBackend` in `v0.1`; add `DockerSandboxBackend` (`--network=none --read-only`) in `v0.2` without changing downstream orchestration.
2. **Defense-in-Depth in `LocalWorktreeBackend`:**
   - Force Vitest `pool: 'forks'` with `isolate: true`, per-test `testTimeout` (default `10_000ms`), and an outer hard process-tree kill timer (default `30_000ms`).
   - Scrub child process `env` to a minimal allowlist (`PATH`, `NODE_ENV=test`, `TEMP`/`TMP`, Windows system vars), explicitly stripping LLM/cloud/VCS credentials.
   - Prepend an internal Vitest `setupFiles` guard blocking all non-loopback `fetch`, `http.request`, `https.request`, `net.connect`, and `tls.connect` calls with tagged error code `ERR_SANDBOX_NET_BLOCKED`.
   - Expose Node `--permission` as an opt-in strict flag with explicit capability detection where target plugins permit it.

## Threat Model

- `LocalWorktreeBackend` protects against *accidental* LLM side effects (outbound network calls, secret leakage, hangs, repo mutation).
- Hostile or untrusted multi-tenant execution requires OS/container isolation via `DockerSandboxBackend`.
