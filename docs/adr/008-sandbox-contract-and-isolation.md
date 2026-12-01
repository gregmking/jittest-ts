# ADR-008: Backend-Neutral Sandbox Contract & Isolation Model

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

The v0.1 `PreparedRevisions` exposed local-worktree paths (`baseWorktreeDir`, `tempRunDir`) and `RunCandidateRequest` carried a Node-specific `strictNodePermissions` flag that no backend implemented. The planned `DockerSandboxBackend` (Phase 5) would have had to fake both, and callers could not express isolation requirements independently of how a backend enforces them.

## Decision

1. **Common session description.** `PreparedRevisions` contains only backend-neutral fields: run id, repo root, SHAs, package directory, package manager, per-revision Vitest config path, lockfile change flag, `installStrategy` (`linked-node-modules` | `frozen-install` | `unfrozen-install`), and `isolation`.
2. **Typed backend state.** Backend-specific data lives in `backendState`, a discriminated union on `backend` (`LocalWorktreeState` today, `DockerSandboxState` reserved). Backends reject sessions that belong to another backend.
3. **Isolation as requirements, not mechanisms.** `SandboxIsolation = { network: 'loopback-only' | 'none'; fsWrite: 'unrestricted' | 'ephemeral-only' }` is requested at `prepare()` time and applies to every run in the session. Each backend maps it to its own mechanism (Node permission model + in-process guards locally; `--network=none --read-only` mounts in containers) and must fail during `prepare()` if it cannot honor it.
4. **Receipts record the environment.** `CandidateVerificationReceipt.environment` captures install strategy, lockfile change, and effective isolation so reviewers can see exactly what a catch was verified under.
5. **Lifecycle.** `openSandboxSession()` returns an `AsyncDisposable`; callers use `await using` so cleanup runs on success, failure, and cooperative cancellation (`AbortSignal` on `prepare`/`runCandidate`).

## Consequences

- A container backend can be added without changing the generators, RubFake, assessor, or CLI.
- `--strict-fs` is honest: if the runtime cannot enforce it, the run fails before any candidate executes.
- Report consumers can distinguish catches verified under weaker isolation or non-frozen installs.
