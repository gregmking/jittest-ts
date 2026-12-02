# ADR-011: Phase 5 — `DockerSandboxBackend`, GitHub Action Integration & Local Receipt Viewer (`v0.2`)

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

Phases 1–4 (`v0.1.0` through the 52-PR empirical benchmark in [v1-results.md](../benchmarks/v1-results.md)) established a verified, empirically validated Catching JiTTests engine (`100.0%` precision, `74.1%`–`77.8%` recall, `0.0%` FPR across 52 real OSS pull requests) with a backend-neutral `SandboxBackend` contract ([ADR-008](008-sandbox-contract-and-isolation.md)), structured PR-comment Markdown rendering (`@jittest-ts/report`), and deterministic keyed LLM replay.

Three gaps remain before `jittest-ts` can be deployed safely on untrusted pull requests in CI and audited comfortably by engineers:

1. **Untrusted-PR Isolation Gap ([SECURITY.md](../../SECURITY.md)):** `LocalWorktreeBackend` prevents accidental side effects, but cannot prevent LLM-generated code from reading `$HOME` (`.npmrc`, cloud credentials) or spawning unguarded child processes. Untrusted fork PRs and shared CI runners require OS/container-level isolation (`DockerSandboxBackend`).
2. **CI Turnkey Adoption Gap:** Teams today must wire up checkout, Node/pnpm setup, CLI invocation, `--github-event`, exit codes, sticky PR comment upserts, and artifact uploads manually. A first-class composite GitHub Action (`action.yml`) makes adoption a 10-line workflow step while enforcing fork-safe security defaults.
3. **Human Triage & Auditability Gap:** `PrVerificationReport` JSON contains rich dual-revision execution receipts, structured diffs, RubFake AST findings, and per-judge rationales, but inspecting raw JSON or collapsed PR comments is cumbersome when triaging borderline catches or auditing benchmark runs.

## Decision

Phase 5 (`v0.2`) delivers three cohesive, clean-room deliverables built directly on existing workspace contracts without changing the core verification pipeline (`diff-context → generators → sandbox-runner → rubfake → assessor`).

---

### 1. `DockerSandboxBackend` — Containerized Untrusted-PR Sandbox

Implement `DockerSandboxBackend` in `packages/sandbox-runner/src/docker-backend.ts` implementing the existing `SandboxBackend` interface (`name = 'docker'`), exported from `@jittest-ts/sandbox-runner`.

#### 1.1 State & Contract Compatibility

Extend `DockerSandboxState` in `@jittest-ts/core/src/contracts/sandbox.ts` cleanly (keeping `PreparedRevisions` backend-neutral per ADR-008):

```ts
export interface DockerSandboxState {
  backend: 'docker';
  image: string;
  baseWorktreeDir: string;
  headWorktreeDir: string;
  tempRunDir: string;
  /** Docker volume or bind-mount root holding container-compatible node_modules per revision. */
  volumes: Record<Revision, string>;
}
```

#### 1.2 Two-Stage Isolation Lifecycle (`prepare()` vs. `runCandidate()`)

Separating dependency installation from untrusted candidate execution ensures **zero network access** and **read-only repository mounts** during test execution:

1. **`prepare(req)`:**
   - Verifies Docker CLI and daemon availability (`docker info`) and ensures the configured image is available locally (pulling only when `pullPolicy !== 'never'`), failing fast with an actionable diagnostic if Docker is unavailable.
   - Materializes detached `base` and `head` git worktrees on the host under `tempRunDir` (identical to `LocalWorktreeBackend`; caller checkout is never mutated).
   - **Container-native dependency installation:**
     - Host `node_modules` frequently contain host-OS native binaries (Windows/macOS) or symlinks outside the mount. By default, `DockerSandboxBackend` runs package-manager installation (`pnpm install --frozen-lockfile --ignore-scripts` / `npm ci --ignore-scripts` / `yarn install --immutable`) inside a short-lived install container using the same image, storing per-revision dependencies in isolated named volumes (or per-run container-native directories) with an optional shared package-store cache mount (`--docker-cache-volume`).
     - **`--ignore-scripts` is mandatory by default** so an untrusted PR head cannot execute arbitrary `postinstall` hooks during `prepare()`. Operators may opt out via `--allow-install-scripts` only for trusted repositories; this choice is recorded in `receipt.environment`.
     - On matching Linux hosts when `lockfileChanged === false` and `cleanInstall === false`, an opt-in `--docker-reuse-host-modules` flag may bind-mount the caller's `node_modules` read-only (`installStrategy: 'linked-node-modules'`) for fast local iteration.
   - Probes Vitest availability inside the container and resolves `vitestConfigPath` independently per revision.

2. **`runCandidate(req)`:**
   - Writes the candidate test file, generated overlay config (`generateVitestOverlayConfigSource`), structured reporter (`generateStructuredReporterSource`), and in-worker network guard (`generateNetworkGuardSetupSource`, retained as defense-in-depth) into a per-invocation host ephemeral directory.
   - Launches `docker run --rm` with a deterministic name (`jittest-<runId>-<rev>-<idx>`) and label (`jittest.runId=<runId>`) enforcing kernel-level isolation:
     - `--network=none` — completely severs external and host-LAN network access (loopback `127.0.0.1` inside the container's isolated network namespace remains functional when `isolation.network === 'loopback-only'` so target-repo HTTP servers like Hono or MCP SSE tests work without exposing the host network; when `isolation.network === 'none'`, the in-worker guard also blocks loopback).
     - `--read-only` — immutable container root filesystem.
     - `--tmpfs /tmp:rw,nosuid,nodev,size=256m` — bounded ephemeral `/tmp` for Vitest/Vite transform cache.
     - `-v <worktree>:/workspace:ro` — repository source tree mounted strictly **read-only**.
     - `-v <ephemeralHostDir>:/workspace/<pkg>/__ephemeral_catch__:rw` and `-v <reportOutHostDir>:/jittest-out:rw` — only the candidate directory and structured report output directory are writable.
     - `--user <uid>:<gid>` (non-root container user) + `--cap-drop=ALL` + `--security-opt=no-new-privileges:true`.
     - Resource caps: `--pids-limit=256`, `--memory=2g`, `--cpus=2` (all configurable via CLI and `jittest.config.json`).
     - Minimal environment via `buildSanitizedEnv` (zero host env inheritance, zero API keys or `GITHUB_TOKEN`).
   - **Hard timeout & cooperative cancellation:** On `processTimeoutMs` expiry or `AbortSignal`, explicitly executes `docker rm -f <containerName>` to guarantee zero orphaned containers even if the `docker run` CLI child is terminated.
   - Parses the structured/JSON Vitest reports using the existing `classifyVitestExecution` pipeline and redacts `/workspace` paths to `<worktree>` so receipts remain 100% path-neutral and replay-stable.

3. **`cleanup(prepared)` & `sweepStaleRuns()`:**
   - Force-removes any containers matching `label=jittest.runId=<runId>`, removes per-run volumes, detaches/deletes host worktrees, and removes `tempRunDir`.
   - `DockerSandboxBackend.sweepStaleRuns()` cleans up orphaned `jittest-*` containers/volumes from dead PIDs mirroring `LocalWorktreeBackend.sweepStaleRuns()`.

#### 1.3 CLI & Config Surface

- Add `--sandbox local|docker` (default `local` in CLI for zero-Docker developer ergonomics; `docker` default in the GitHub Action on Linux runners).
- Add `--docker-image <image>` (default `node:22-bookworm-slim`), `--docker-memory <limit>` (default `2g`), `--docker-cpus <n>` (default `2`), `--docker-pids-limit <n>` (default `256`), and `--allow-install-scripts` (default `false`).
- Mirror all non-secret options in `jittest.config.json` (read strictly from `--base`, never from the PR head).
- When `--sandbox docker` is selected, default `isolation` upgrades automatically to `{ network: 'none', fsWrite: 'ephemeral-only' }` unless explicitly overridden, and `receipt.environment` records `backend: 'docker'` and the effective isolation.

---

### 2. First-Class GitHub Action & CI Integration

Add a root composite GitHub Action ([`action.yml`](../../action.yml)) consumable as `gregmking/jittest-ts@v0.2`, paired with thin, pure GitHub helpers in `@jittest-ts/cli` and `@jittest-ts/report`.

#### 2.1 Composite Action Interface (`action.yml`)

- **Inputs:**
  - `generator-model` (required): `<provider>:<model>` spec.
  - `judges` (optional): comma- or newline-separated `<provider>:<model>` list (defaults to generator model).
  - `sandbox` (default `docker` on Linux, `local` otherwise): `docker` | `local`.
  - `docker-image` (default `node:22-bookworm-slim`).
  - `max-candidates` (default `4`), `confirm` (default `2`), `strategy` (default `both`).
  - `fail-on-catch` (default `false` — advisory mode by default so teams can roll out smoothly before gating merges).
  - `post-comment` (default `true`), `comment-mode` (`sticky` | `new` | `none`, default `sticky`).
  - `upload-artifacts` (default `true` — uploads `jittest-report.json` and self-contained `jittest-report.html`).
  - `replay` (optional path to a `.jsonl` recording — enables 100%-offline CI verification of the action itself).
  - `config` (optional explicit `jittest.config.json` path), `working-directory` (default `.`).
- **Secrets Hygiene:** LLM API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) and `GITHUB_TOKEN` are accepted **only via `env:`**, never as action inputs, and are never passed into `DockerSandboxBackend` or `LocalWorktreeBackend` child processes.
- **Outputs:** `surfaced-count`, `weak-catch-count`, `exit-code`, `report-json-path`, `report-html-path`.

#### 2.2 Sticky PR Comment Upsert & Step Summary

- Embed a deterministic marker (`<!-- jittest-ts:sticky-comment -->`) in Markdown emitted for GitHub PR comments (`renderReportMarkdown(..., { stickyMarker: true })`).
- Add a zero-dependency GitHub REST helper (`packages/cli/src/github-comment.ts`, native `fetch` against `GITHUB_API_URL`) that lists PR issue comments, updates the existing marked comment (`PATCH`) if present, or creates a new one (`POST`) — avoiding comment spam across force-pushes.
- Always append the rendered Markdown summary to `$GITHUB_STEP_SUMMARY` when the environment variable is present.
- **Fork-PR Security Guidance:** Document the two safe GitHub Actions workflow patterns in `docs/ci-github-actions.md`:
  1. Same-repo PRs on `pull_request` with `permissions: { contents: read, pull-requests: write }`.
  2. Untrusted fork PRs via `pull_request` (artifact-producing, no secrets) + `workflow_run` (comment-posting) — or `pull_request_target` **strictly** paired with `--sandbox docker` (zero host secrets inside the container, `--ignore-scripts`, `jittest.config.json` read from `--base`).

#### 2.3 Re-Rendering Command (`jittest-ts report`)

Add `jittest-ts report <report.json> [--format markdown|text|html] [--out <file>]` to `@jittest-ts/cli` so CI workflows and developers can render Markdown PR comments or self-contained HTML receipts from any saved `PrVerificationReport` JSON without re-executing tests.

---

### 3. Zero-Dependency Local Execution Receipt Viewer & Self-Contained HTML Export

Keep the workspace 100% free of frontend bundlers, React/SPA toolchains, and CDN runtime dependencies by building one shared HTML renderer in `@jittest-ts/report` (`packages/report/src/html.ts`).

#### 3.1 Static Self-Contained HTML Export (`renderReportHtml`)

- Produces a single standalone `.html` document (~15–25 KB) with embedded CSS, minimal vanilla JS for filtering/copying/tabbing, light/dark system theme support, and **zero external network requests**.
- **Strict XSS & Untrusted-Data Safety:** Every untrusted string (PR title/body, repo paths, candidate test code, stdout/stderr excerpts, error messages, judge rationales) is HTML-escaped via a single tested helper, and any embedded JSON payload escapes `<`, `>`, `&`, `\u2028`, and `\u2029` so malicious PR content can never break out of `<script type="application/json">` or inject markup.
- Supported directly from `jittest-ts run --format html`, `jittest-ts report <file> --format html`, and uploaded automatically as a workflow artifact by the GitHub Action.

#### 3.2 Local Loopback Viewer (`jittest-ts view`)

Add `jittest-ts view <report.json | benchmark-run-dir> [--port <n>] [--no-open]` to `@jittest-ts/cli`:

- Binds strictly to **`127.0.0.1`** (never `0.0.0.0`, default ephemeral port `0`), sets `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'none'; connect-src 'self'`, and shuts down cleanly on `SIGINT`/`SIGTERM`.
- **Single-report mode (`<report.json>`):** Serves the interactive receipt viewer with:
  - Provenance & isolation bar (SHAs, backend, `network` / `fsWrite` isolation, install strategy, models, self-judge warning, replay badge, token/latency telemetry).
  - Six-stage funnel summary (`Generated → Repaired → Weak Catches → Survived RubFake → Assessed → Surfaced`).
  - Filterable candidate list (`SURFACE_CATCH`, `BORDERLINE_REVIEW`, `SUPPRESS`) with detail panes showing: (a) syntax-readable catching test + copy button + strategy provenance; (b) side-by-side `base` vs. `head` execution receipt table, structured `actual`/`expected` diff, top stack frame, and collapsible redacted stdout/stderr; (c) RubFake prior score, per-rule findings, and AST metrics; (d) per-judge vote cards, disagreement spread, and fused score breakdown.
- **Benchmark-directory mode (`<benchmark-run-dir>`):** Reads `summary.json` and `cases/*.report.json` to present a searchable case sidebar (filtered by repo, label, split, status, surfaced count) linking directly to each case's receipt view — making error analysis across 50–100 PR runs effortless.

---

### 4. Phase 5 Exit Gate (`v0.2`)

1. **Docker Backend Verification:**
   - Unit tests verifying every Docker CLI security flag (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--pids-limit`, `--memory`, `--cpus`, non-root `--user`, `:ro` workspace mount, env scrubbing), fast-fail diagnostics when Docker is absent, and `docker rm -f` cleanup on timeout/abort (100% CI-safe without Docker).
   - Real container integration test suite (`packages/sandbox-runner/src/docker-backend.integration.test.ts`), auto-skipped when Docker is unavailable locally and run on Linux CI (`ubuntu-latest`), proving: (a) genuine `VERIFIED_WEAK_CATCH` inside container, (b) outbound network blocked, (c) writes to `/workspace` blocked (`EROFS`) and host `$HOME` unreachable, (d) zero orphan containers after forced timeout/abort.
2. **GitHub Action & Comment Verification:**
   - Unit tests for sticky comment upsert (create when absent, patch in place when marker exists, no duplicate comments) and `$GITHUB_STEP_SUMMARY` output.
   - CI job exercising `action.yml` end-to-end against a fixture repo with `--replay` (zero API keys, zero network LLM calls) verifying outputs, sticky-comment Markdown, and HTML artifact generation.
3. **Receipt Viewer Verification:**
   - Unit tests for `renderReportHtml` and `renderBenchmarkViewerHtml` covering XSS/script-breakout escaping (`</script><img onerror=...>`, HTML entities in PR titles, code, and logs) and schema completeness.
   - Integration test for `jittest-ts view --no-open` verifying `127.0.0.1`-only binding, strict CSP headers, HTTP 200 HTML + `/api/report.json` responses, benchmark-directory navigation, and clean shutdown.
4. **Repository Quality Gates:**
   - `pnpm format:check`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test:coverage`, and `pnpm test:integration` all green on `ubuntu-latest` and `windows-latest`.

## Consequences

- `jittest-ts` graduates from a local developer CLI (`v0.1`) to a CI-ready, untrusted-PR-safe verification tool (`v0.2`) fulfilling the threat model promised in [SECURITY.md](../../SECURITY.md) and [ADR-008](008-sandbox-contract-and-isolation.md).
- Zero new runtime dependencies are introduced for the Docker backend, GitHub Action comment helper, or receipt viewer (`node:http`, native `fetch`, and `docker` CLI only).
- Existing `LocalWorktreeBackend` workflows remain default for local runs, requiring no Docker installation for developers running `jittest-ts` on their own branches.

## Addendum (2026-12-01, post-Phase-5 review)

Corrections after the [post-Phase-5 review](../reviews/2026-12-01-post-phase5-code-review.md); [ADR-012](012-install-trust-boundary-and-ci-distribution.md) holds the decisions.

- **Install (§1.2):** dependencies are installed into the host worktree through a read-write bind mount (no named volumes). `--ignore-scripts` alone did **not** prevent install-time code (pnpm hooks, yarn `yarnPath`); head now installs with base's package-manager configuration, `--ignore-pnpmfile`, and yarn berry's `--immutable --mode=skip-build`. The shared cache volume is written only by base installs. Frozen and unfrozen attempts are separate containers, and the receipt records which one succeeded.
- **Flags (§1.3):** `--docker-cache-volume`, `--docker-reuse-host-modules`, `--docker-pull`, and `--docker-install-timeout-ms` now exist (also as `jittest.config.json` keys). Receipts record the digest-pinned image, the install-script and unfrozen policy, and any replaced package-manager config.
- **Isolation errors:** `EROFS`, `ENETUNREACH`, and `EAI_AGAIN` inside the container are classified `SANDBOX_VIOLATION`.
- **Vite config bundling:** an empty `node_modules/` in the writable ephemeral directory makes Vite write `.vite-temp` there, replacing the tmpfs-over-read-only-modules mounts.
- **Mounts:** `--mount type=bind,…` (CSV-quoted) replaces `-v src:dst:mode`.
- **Sweeps:** containers carry `jittest.host`/`jittest.createdAt` labels; only this host's dead runs are reaped, and other hosts' containers only after 6 h.
- **Action (§2.1):** tunable inputs default to `''` so the base config wins; `sandbox` defaults to docker on Linux runners only; new `allow-install-scripts`, `require-comment`, and `event-path` inputs; `upload-artifacts` was never implemented (use `actions/upload-artifact` with the `report-*-path` outputs). Tagged releases run a bundled CLI.
- **Comments (§2.2):** sticky lookup paginates and only matches the poster's own comments, falling back to a new comment on 403/404; posting is best-effort unless `require-comment`; untrusted text is sanitized.
- **Fork guidance (§2.2):** the `pull_request` → artifact → `workflow_run` pattern is now documented in `docs/ci-github-actions.md`.
- **Viewer (§3.2):** routes live under a random path token and non-loopback `Host` headers are rejected (DNS rebinding). Standalone HTML carries a hash-based CSP.
