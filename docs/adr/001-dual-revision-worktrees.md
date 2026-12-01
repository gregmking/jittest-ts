# ADR-001: Dual-Revision Materialization, Workspace Discovery & Lockfile Divergence

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

A Catching JiTTest must execute identically against both `base` (parent commit) and `head` (proposed PR commit) without mutating the caller's working tree, index, or untracked files. Real TypeScript repositories are frequently pnpm/npm workspaces with custom `tsconfig.json` path aliases and occasional dependency changes between `base` and `head`.

## Decision

1. **Isolated Detached Worktrees:**
   - Materialize `base` and `head` via `git worktree add --detach <tmpDir>/<runId>/base <baseSha>` and `.../head <headSha>`.
   - Guarantee teardown via `try / finally` (`git worktree remove --force` + `git worktree prune`) plus stale worktree cleanup for prior crashed runs.
2. **Owning Package & Config Discovery:**
   - Walk upward from changed source file(s) to locate the nearest `package.json`, `tsconfig.json`, and `vitest.config.{ts,mts,cts,js,mjs,cjs}` (stopping at git root).
   - Detect the package manager from root lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`).
3. **Lockfile Fast Path vs. Divergent Install Path:**
   - Hash root lockfiles (and owning package dependency manifests) on `base` and `head`.
   - **Fast path:** When hashes match and caller `node_modules` exist, link `node_modules` into both worktrees using OS-safe junctions on Windows (`fs.symlink(..., 'junction')`) and symlinks on POSIX.
   - **Divergent path:** When lockfile hashes differ (or `--clean-install` is requested), run a frozen install (`pnpm install --frozen-lockfile` / `npm ci`) in the divergent worktree.
4. **Ephemeral Test Placement:**
   - Place injected candidate tests under `<owningPackageRoot>/__ephemeral_catch__/<candidateId>.test.ts` inside each worktree so relative imports, workspace references, and path aliases resolve identically to native tests.

## Consequences

- Zero mutation of the caller's working tree or git index.
- Sub-second setup on the common same-lockfile case while preserving correctness when dependencies change.
- Vite symlink/realpath behavior on Windows junctions must be explicitly verified in Phase 1 integration tests.

## Addendum (2026-12-01, review remediation)

- **Stale cleanup implemented:** every run directory records an `owner.json` (`pid`, `createdAt`, `repoRoot`). `prepare()` sweeps only directories with a valid `owner.json` that are older than 10 minutes and not live (owning process gone, or same PID but not an active run of this process), removing their worktree registrations and directories. The CLI also aborts cooperatively on `SIGINT`/`SIGTERM` so sessions dispose normally.
- **Lockfile scope clarified:** only the root lockfile is hashed. Package manifests are not hashed separately because every supported install path is frozen against the lockfile, which already captures manifest dependency changes.
- **Workspace diffs:** linking the caller's `node_modules` resolves workspace sibling packages to the caller's checkout, not the revision under test. When a workspace diff touches packages other than the target, dependencies are installed per revision instead of linked.
- **Per-revision config:** the Vitest/Vite config is resolved independently in each worktree (the PR may add, rename, or delete it), using the diff-context bundle's path as a hint.
- **Install provenance:** a non-frozen pnpm fallback on lockfile-config skew is recorded as `installStrategy: 'unfrozen-install'` in every receipt.
