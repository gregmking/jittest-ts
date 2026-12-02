# jittest-ts — Post-Phase-5 Full Code Review & Remediation Plan

- **Date:** 2026-12-01
- **Scope:** Every tracked file at `b5a44f8` (`main`): 11 packages (~16k lines of source, ~8k lines of tests), `action.yml`, CI, ADR-001…011, `SECURITY.md`, `README.md`, `docs/ci-github-actions.md`, `docs/benchmarks/v1-results.md`, `benchmarks/v1/manifest.json`
- **Focus:** Everything that landed after the first review was merged (`dafd0e9`): `@jittest-ts/benchmark` (Phase 4), `DockerSandboxBackend`, the composite GitHub Action, the PR-comment helper, the HTML receipt renderer and local viewer (Phase 5), plus the follow-up fixes to the overlay, RubFake, generators and assessor. I also re-checked the earlier packages for regressions.
- **Status:** Implemented on branch `refactor/post-phase5-remediation` (WS-A0 through WS-F), following the recommendations in §12. Deviations are noted below.

> **Implementation notes (deviations from the plan):**
>
> - **B27:** instead of loading configs through Vite's runner, an empty `node_modules/` in the writable ephemeral mount makes Vite's own nearest-`node_modules` lookup put `.vite-temp` there. This replaces the tmpfs mounts for every install mode.
> - **S7 step 3** (egress-allowlisted install network) is deferred as a follow-up per Decision 1 and recorded as residual risk in ADR-012 and `SECURITY.md`.
> - **R18/F10:** the bundle vendors TypeScript verbatim rather than inlining it. Inlining changed type-analysis output (verified by diffing `extract-context` between bundled and unbundled builds); vendoring is byte-identical. The release workflow attaches a SHA-256 but no build-provenance attestation, because that action is not yet SHA-pinned in this repository.
> - **R17:** the Action passes a new `--sandbox-default docker` on Linux runners, so `sandbox` in the base config still wins.
> - **T10:** the stub GitHub API is a small Node script (`.github/scripts/stub-github-api.mjs`); the CLI honors `JITTEST_GITHUB_API_URL` because Actions does not let steps override `GITHUB_API_URL`. A new `event-path` input feeds the event payload (also needed for the `workflow_run` pattern).
> - **V1–V5 regeneration of `v1-results.md`** could not be done here: the captured v1 run directory is not in the repository. The results now carry a status note listing which columns are affected and the exact offline command to regenerate them.
> - **Docker paths are verified by unit tests with a mocked Docker CLI and by the extended real-container integration suite, which runs (and must not skip) on Linux CI.** There was no Linux Docker daemon on the development host.

- **Numbering:** IDs continue from the first review ([2026-12-01-full-code-review.md](2026-12-01-full-code-review.md)), so every ID stays unique across both documents (B19+, S7+, R14+, D19+, T8+, F8+). The new **V** series covers benchmark and statistical validity.

---

## 0. Executive Summary

The codebase is in good shape. **Build, typecheck (including tests), ESLint (strict type-checked), Prettier, 174 unit tests and 26 integration tests all pass** on Windows / Node 26. The Docker integration test skips locally because there is no Linux Docker daemon; it runs on `ubuntu-latest` in CI. Unit-test coverage is 78.0% statements, 73.6% branches, 87.1% functions and 78.0% lines. The first review's foundations held up: Phase 4/5 code reuses `openSandboxSession`, record/replay, the RubFake registry, the provenance block and the report package, and it doesn't reinvent them.

The new surface area brings a new class of problems. Most of them sit where the tool meets **untrusted input in CI** (Docker installs, PR comments, the local web server) or where **benchmark numbers turn into claims**:

| #   | Headline                                                                                                                                                                                                                                                       | Severity | Evidence  |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------- |
| S7  | The Docker **install** container still runs PR-controlled code despite `--ignore-scripts`: `.pnpmfile.cjs` hooks, yarn `yarnPath`/plugins. It does so **with full bridge networking** and a shared writable cache volume. `SECURITY.md` says this can't happen | High     | code-read |
| B20 | In Docker, a head-only `EROFS` write (the workspace is read-only) or a network error from a child process is classified as `SUT_RUNTIME_CRASH`, which produces a **false `VERIFIED_WEAK_CATCH`** caused by the sandbox rather than the PR                      | High     | traced    |
| B19 | The Docker install falls back to `--no-frozen-lockfile` inside a shell `\|\|`, but the receipt always says `frozen-install`. The first review's S5 fix (record unfrozen installs) **regressed** for Docker                                                     | High     | traced    |
| B24 | The GitHub Action always passes its own defaults (`--sandbox`, `--docker-image`, `--max-candidates`, `--confirm`, `--strategy`), so **a base-committed `jittest.config.json` is silently overridden** in CI                                                    | Medium   | traced    |
| B25 | Sticky-comment lookup matches **any author's** comment that contains the marker and reads only the first 100 comments. Any commenter can make the bot's `PATCH` fail (403), which fails the run                                                                | Medium   | code-read |
| S8  | PR-comment Markdown only escapes `\|` and newlines. LLM- and PR-influenced text (titles, rationales, error messages) can inject HTML, `@mentions`, links and images into a comment posted under the repository's bot identity                                  | Medium   | code-read |
| S9  | `jittest-ts view` has no `Host` check or access token. A web page can use **DNS rebinding** to read `/api/report.json`, which contains private diffs and source excerpts                                                                                       | Medium   | code-read |
| V1  | Offline ablation arms report the **full pipeline's tokens, latency and cost** for every arm, so the cost columns for single-strategy, single-judge and zero-judge arms are meaningless                                                                         | Medium   | traced    |
| V2  | LORO arms re-run RubFake with the manifest's `packageRelativeDir` and **current** code, while the baseline uses stored verdicts. The reported deltas mix the rule change with package-scope and code-version drift                                             | Medium   | traced    |
| R18 | The Action builds from source at runtime and needs `pnpm` on the runner, but the documented workflow never installs pnpm. The CI smoke job hides this by pre-building                                                                                          | Medium   | traced    |
| D19 | `DockerSandboxBackend` copies about 10 helpers from `LocalWorktreeBackend`. One consequence is **B22**: Docker sessions are invisible to the live-session guard, so a same-process sweep can delete a live Docker run                                          | Medium   | traced    |

Section 11 groups the fixes into **7 workstreams**. Each is one PR, in dependency order: guard rails first, then a behaviour-preserving extraction, then fixes, then docs.

---

## 1. Method & Baseline

- I read in full every source file added or changed since `dafd0e9`: 62 files and about 8.3k lines, including `docker-backend.ts`, `action.yml`, `github-comment.ts`, `viewer.ts`, `html.ts`, `benchmark-command.ts`, and all of `@jittest-ts/benchmark`. I re-read the call sites they touch in `assessor`, `rubfake`, `generators`, `pipeline` and `commands`. I spot-checked the unchanged packages (`llm`, `diff-context`, `platform`) for regressions; none of them changed except for version bumps.
- **Baseline (`b5a44f8`):** `pnpm build` ✅, `pnpm typecheck` ✅, `pnpm lint` ✅ (0 findings), `pnpm format:check` ✅, `pnpm test:coverage` ✅ (13 files, **174 tests**, 16.2 s), `pnpm test:integration` ✅ (5 files, **26 passed, 1 skipped**: Docker, 31.2 s).
- **Coverage vs. thresholds:** statements 77.96 vs. 65, branches 73.55 vs. 73, functions 87.1 vs. 72, lines 77.96 vs. 65. The branch floor has only 0.55 points of headroom, and the other floors are 6–15 points stale (T8).
- **Evidence labels:** **traced** = I followed the data flow through every call site to a concrete failing input. **code-read** = a defect visible in one place. I did **not** run throwaway reproduction probes for this review: there's no Linux Docker daemon on this host, and the GitHub-facing findings need a live API. Every Docker finding needs an integration test before its fix is merged (§11).

**Severity scale:** same as the first review. **High** = wrong results, or a security or determinism guarantee broken today. **Medium** = will cause bugs, misleads users, or blocks a planned use. **Low** = narrow edge case. **Nit** = style.

---

## 2. What's Already Strong (keep it)

- **The Docker run container is well hardened:** `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`, non-root, PID/memory/CPU caps, a fixed minimal `-e` list (no host env at all), deterministic names plus `docker rm -f` on timeout/abort, and a pure `buildDockerRunArgs` that is unit-tested flag by flag.
- **Path redaction carried over to containers** (`/workspace` → `<worktree>`, `runStem` → `stableStem`), so Docker receipts stay replay-stable.
- **The HTML renderer escapes consistently:** one `escapeHtml`, plus `escapeJsonForScript` that handles `<`, `>`, `&`, U+2028 and U+2029, with XSS tests. The viewer binds only to `127.0.0.1` and sends a strict CSP, `nosniff` and `DENY` framing.
- **Action inputs go through `env:`**, never `${{ }}` inside `run:`, so there's no script injection through action inputs. Secrets are never passed as inputs.
- **The benchmark is careful in most places:** split-leakage detection works even for reversed commit pairs, the label↔construction-method cross-check exists, Wilson intervals and the exact McNemar test are correct, checkpoint writes are atomic, and per-repo serialisation avoids limiter starvation. `fuseJudgeVotes` was extracted as a pure function that is shared online and offline.
- `--assess-killed` is a sound answer to selection bias in the `rubfake:none` arm, and `v1-results.md` discloses the reasoning-budget re-runs openly.

---

## 3. Bugs & Correctness

### B19 — Docker receipts record `frozen-install` after an unfrozen install · High

**Where:** `buildDockerInstallArgs` (`docker-backend.ts:219-221`) and `prepare()` (`:612`).
**What:** With `allowUnfrozen` (the default is `true`), the pnpm command is `(pnpm install --frozen-lockfile … || pnpm install --no-frozen-lockfile …)`. The shell hides which branch ran, and `installStrategy` is then hardcoded to `'frozen-install'`. For npm there's no fallback at all (`npm ci`), so behaviour differs by package manager.
**Why it matters:** The first review's S5 required unfrozen installs to be recorded (`unfrozen-install`), because a drifted dependency tree can make base and head differ for reasons unrelated to the PR. Docker receipts now say otherwise.
**How:** Run frozen first as its own `docker run`. Only on a lockfile-mismatch exit, and only when allowed, run the unfrozen command and set `installStrategy = 'unfrozen-install'`. Alternatively, have the shell write a marker file (`/workspace/.jittest-install-mode`) that `prepare()` reads. Give npm the same fallback policy (`npm ci || npm install`, recorded), or document that npm never falls back. Add a unit test with a stub runner that fails the first install.

### B20 — Sandbox-induced failures in Docker are classified as SUT crashes · High

**Where:** `vitest-classifier.ts:68-70, 133, 157, 419` and `docker-backend.ts:740`.
**What:** Sandbox-violation detection only knows `SANDBOX_NET_BLOCKED_CODE` (the in-process network guard) and `ERR_ACCESS_DENIED` (the Node permission model, local `--strict-fs`). In Docker, filesystem isolation comes from the kernel (`--read-only`), which raises `EROFS`/`EACCES`, and network isolation is `--network=none`. Anything the in-worker guard doesn't cover (child processes, native modules, `undici` dispatchers created before the guard) fails with `ENETUNREACH`/`EAI_AGAIN`/`ECONNREFUSED`.
**Failing scenario:** The PR adds `fs.mkdirSync('.cache')` in a code path, or memoises to disk. On base the path isn't taken and the test passes. On head the SUT throws `EROFS: read-only file system` from a frame in a changed file. The result is a `SUT_RUNTIME_CRASH` on head, then a `VERIFIED_WEAK_CATCH`, and RubFake **boosts** it (`RF_BOOST_SUT_CRASH_IN_CHANGED_HUNK`). That's a confident false positive caused by the sandbox.
**How:**

1. Add a backend-supplied `sandboxErrorCodes` list to the classification input (local strict-fs: `['ERR_ACCESS_DENIED']`; Docker: `['EROFS']`, plus `EACCES` when the path is under `/workspace`; Docker with `network: 'none'`: `['ENETUNREACH', 'EAI_AGAIN']`). Classify a matching error as `SANDBOX_VIOLATION`.
2. Check by `err.code` in the structured-reporter path, and only fall back to text matching for the JSON reporter.
3. Integration test: a head that writes to `/workspace` gives `SANDBOX_VIOLATION` and `INVALID_CANDIDATE`, not a catch.
4. Document in ADR-003 that sandbox-caused failures must never count as head failures.

### B21 — Docker installs fail on hosts running as root · Medium

**Where:** `defaultContainerUser()` (`:275-282`) and `installOne` (`:565-596`).
**What:** When the host process runs as root (self-hosted runners, jittest itself in a container, `sudo`), the container user falls back to `1000:1000`. The worktrees were created by root with mode `0755`, so the install container can't create `/workspace/node_modules` and fails with `EACCES`. The `chmod 0777` workaround at `:663-668` only covers the per-run ephemeral and output dirs, not the worktree.
**How:** When the host uid is 0, `chown -R` both worktrees to the container uid after `git worktree add` (root can do this). Alternatively, run only the install container as `0:0` (still `--cap-drop=ALL`, no-new-privileges) and `chown` afterwards. Add a unit test that asserts the chown call through an injectable fs seam.

### B22 — A same-process sweep can delete live Docker sessions · Medium (latent)

**Where:** `DockerSandboxBackend.sweepStaleRuns` → `LocalWorktreeBackend.sweepStaleRuns(tempBase)`, and `ACTIVE_RUN_DIRS` (module-private, `local-worktree-backend.ts:254`).
**What:** The previous PR fixed "never sweep a live session owned by this process" by keeping an `ACTIVE_RUN_DIRS` set. Docker run dirs are never added to it. Any Docker `prepare()` in a process that already has a Docker session older than 10 minutes will `git worktree remove --force` that live session. It's latent today because the pipeline opens package sessions one after another, but it bites as soon as sessions overlap: `benchmark run --sandbox docker` (V5), or parallel package groups.
**How:** Resolved structurally by D19: one shared `RunDirectoryRegistry` that both backends use to register and unregister. Add a regression test mirroring the local one.

### B23 — The Docker container sweep can kill other hosts' containers · Medium

**Where:** `sweepStaleRuns` (`:882-919`).
**What:** Containers are labelled with `jittest.pid=<pid>`, and the sweep removes every `jittest.managed=true` container whose pid is not alive **in this pid namespace**. If a Docker daemon is shared (a remote `DOCKER_HOST`, DinD shared between runner containers, or several CI agents on one VM in separate pid namespaces), another host's live containers look orphaned and get `rm -f`'d mid-run.
**How:** Add `jittest.host=<os.hostname()>` and `jittest.boot=<boot id or process start time>` labels, and sweep only containers whose host label matches. Leave containers with a foreign host label alone unless they're older than a long TTL (for example 6 h, using `{{.CreatedAt}}`).

### B24 — Action defaults override `jittest.config.json` · Medium

**Where:** `action.yml` `inputs.*.default` together with the CLI precedence `values[x] ?? config.x`.
**What:** The Action always passes `--sandbox docker --docker-image node:22-bookworm-slim --max-candidates 4 --confirm 2 --strategy both`. CLI flags win over the config, so a base-committed `jittest.config.json` (the trusted, reviewed source of policy per ADR-009/011) has **no effect** on these fields in CI. Its own defaults also disagree with the CLI's (`max-candidates` is 4 in the Action and 6 in the CLI).
**How:** Default every tunable Action input to `''`, and only forward a flag when the input is non-empty. That gives the precedence explicit input > base config > CLI default. Document it in `docs/ci-github-actions.md`. Extend the action-smoke job to commit a config with `maxCandidates: 1` and assert it shows up in the report's provenance.

### B25 — Sticky-comment lookup is spoofable and incomplete · Medium

**Where:** `upsertGitHubPrComment` (`github-comment.ts:63-90`).
**What:**

1. Only `?per_page=100` is fetched, with no pagination. On busy PRs (more than 100 comments) the marker comment isn't found, so a new comment is created on every push, which is the spam ADR-011 meant to avoid.
2. `comments.find(c => c.body.includes(MARKER))` accepts **any author**. A contributor who pastes the marker (it's visible in the raw Markdown of the bot's own comment) makes the bot `PATCH` a comment it can't edit. That returns 403, the code throws, and the step fails.

**How:** Follow `Link: rel="next"` pages. Match only comments whose `user.type === 'Bot'` and whose `user.login` equals the token identity (`GET /user` for PATs; `github-actions[bot]` for `GITHUB_TOKEN`). Also accept `performed_via_github_app` when available. If a `PATCH` returns 403/404, fall back to creating a new comment.

### B26 — A failed PR comment fails the whole run and drops stdout · Medium

**Where:** `runCommand.run` (`commands.ts:516-535`).
**What:** Comment posting happens before `emit(...)`, and any error propagates. On fork PRs `GITHUB_TOKEN` is read-only, so the call returns 403 and the job exits 1 even with `fail-on-catch: false`. The rendered report is never printed, although `--out` and `--html-out` were already written.
**How:** Treat posting as best-effort. Catch the error, write `Warning: could not post PR comment (403 …)` to stderr, record `commentError` in the summary output, and move the post after `emit`. Add a `--require-comment` flag for users who want hard failure.

### B27 — `reuseHostModules` combined with a TypeScript Vitest config fails with `EROFS` · Low

**Where:** `prepare()` creates `.vite-temp` mountpoints only on the install path (`:600-611`), and `runCandidate` checks for `.vite-temp` under the **worktree** (`:780-788`). With `reuseHostModules`, `node_modules` is the caller's, mounted read-only.
**What:** Vite bundles `vitest.config.ts` into `node_modules/.vite-temp`. With host modules mounted read-only and no tmpfs over that path, config loading fails, so every candidate gets `COLLECTION_OR_SETUP_ERROR`. The option isn't reachable from the CLI yet (R23), so only API users are affected.
**How:** Always mount a tmpfs at `<nm>/.vite-temp` for every mounted `node_modules`. For a read-only bind mount, Docker needs the mountpoint to exist. Rather than writing into the caller's `node_modules`, set `VITE_CONFIG_TEMP_DIR`-style behaviour by loading the config with `configLoader: 'runner'` (Vite ≥ 6.1), or copy the target config next to the overlay in the writable ephemeral dir before importing it.

### B28 — Base-only repair silently swallows every error · Low

**Where:** `verifyCandidateWithBaseRepair` (`generator.ts:287-302`).
**What:** `catch { throwIfAborted(); break; }` turns LLM outages, schema errors **and programming errors** (`TypeError` in prompt building) into "no repair", with no telemetry. Repair rates in the benchmark (`repairedOnBase`) then under-report for reasons nobody can see.
**How:** Catch only LLM/transport errors (`err.name` in `{'AbortError','LlmHttpError','ZodError'}` or `err.cause`), and rethrow others. Record `repairErrors: { candidateId, message }[]` in telemetry, next to `strategyErrors`.

### B29 — The RubFake dynamic-harness exemption is broader than intended · Low

**Where:** `RF_KILL_EMPTY_OR_NO_ACTIVE_TESTS` (`rules.ts:112-145`).
**What:** The exemption needs `ast.callLines.size > 0`, which is true for practically any file. So any candidate with zero literal `it()`/`test()` calls survives whenever the receipt shows passing base tests and failing head tests. For example, a candidate that just does `import '../src/foo.test.js'` re-runs the repo's **existing** tests, and a failure there gets surfaced as a "catch". The receipt gate keeps this from being a precision disaster, but the exemption is wider than the RuleTester case it was written for.
**How:** Require a recognised registration call: a `*.run(` on an identifier imported from a known harness module (`@typescript-eslint/rule-tester`, `eslint`'s `RuleTester`), or a configurable `rubfake.dynamicHarnessModules`. Also reject candidates that import `*.test.*` / `*.spec.*` files. Add both as labelled fixtures.

### B30 — Overlay `file://` URLs for container paths aren't fully encoded · Low

**Where:** `overlay-config.ts:46-50`.
**What:** `` `file://${encodeURI(p)}` `` leaves `#` and `?` unescaped, so `/workspace/pkgs/a#b/vitest.config.ts` turns into a URL with a fragment, and the import fails.
**How:** Encode each path segment with `encodeURIComponent`, or use `pathToFileURL(p, { windows: false })`. That option arrived in Node 22.1/20.13, and `engines` says `>=22.0.0`, so either bump `engines` to `>=22.1` or use the per-segment encoder. Add a unit test with `#`, `?`, `%` and spaces.

### B31 — yarn berry install flags · Medium (unverified, needs an integration test)

**Where:** `buildDockerInstallArgs` (yarn branch).
**What:** It runs `yarn install --frozen-lockfile --ignore-scripts`. On yarn ≥2 (berry) the supported spelling is `--immutable`, and berry has no `--ignore-scripts` flag: scripts are disabled with `--mode=skip-build` or `YARN_ENABLE_SCRIPTS=0`. Berry repos are common in the target ecosystem. ADR-011 itself specifies `--immutable`.
**How:** Detect berry (a `.yarnrc.yml` or a `packageManager: yarn@>=2` field). Use `yarn install --immutable --mode=skip-build` with `YARN_ENABLE_SCRIPTS=0` for berry, and keep the current flags for classic. Add a berry fixture to the Docker integration test.

### B32 — Case-file stems can collide · Low

**Where:** `safeCaseFileStem` in `runner.ts:84` (and a copy in `viewer.ts:40`).
**What:** `a/b` and `a_b` map to the same `a_b.report.json`. The manifest schema doesn't reject this, so one case's checkpoint silently becomes another's resumed report.
**How:** Export a single `caseFileStem()` from `@jittest-ts/benchmark` and add a `superRefine` check that stems are unique.

---

## 4. Security & Sandbox Integrity

### S7 — The Docker install phase executes PR-controlled code with network access · High (in the untrusted-PR threat model)

**Where:** `buildDockerInstallArgs`, `SECURITY.md:47`, `docs/ci-github-actions.md` §2, ADR-011 §1.2.
**What:** `--ignore-scripts` only suppresses lifecycle scripts. Package managers execute other repo-controlled code during install:

- **pnpm** loads `.pnpmfile.cjs` (`readPackage` / `afterAllResolved` hooks) unless `--ignore-pnpmfile` is passed;
- **yarn berry** executes the repo-committed `yarnPath` binary and any `.yarn/plugins`;
- **`.npmrc` in the head** can redirect the `registry` to an attacker host (the lockfile integrity hashes limit, but don't remove, the damage).

The install container uses Docker's **default bridge network**. That gives it LAN access, cloud metadata endpoints on self-hosted runners, and general egress. With `cacheVolume`, it also gets a writable cache **shared across PRs**. The run container's isolation is excellent; the install container is the weak link, and the docs promise that "an untrusted PR head cannot execute arbitrary `postinstall` scripts", which readers will reasonably take to mean "arbitrary code".
**How (incremental):**

1. **Now:** add `--ignore-pnpmfile`. For berry, refuse a head `yarnPath` that differs from base's, or run base's `yarnPath` binary. Set `YARN_ENABLE_SCRIPTS=0`, `npm_config_ignore_scripts=true` and `YARN_PLUGINS=` (empty). Install with base's `.npmrc`/`.yarnrc.yml` (copy them over the head's before install), so a PR can't change the registry.
2. **Now:** mount `cacheVolume` read-only for the head install, or use a per-run cache. Only base (trusted) installs may write the shared cache.
3. **Next:** run installs on a dedicated `docker network create --internal`-style network with an egress-allowlisted registry proxy (or `--network=none` against a pre-populated offline store when `pnpm fetch` from base works). See Decision 1.
4. **Docs:** correct `SECURITY.md` and ADR-011 to say exactly what is and isn't prevented.

### S8 — Markdown/HTML injection in bot-posted PR comments · Medium

**Where:** `report/src/markdown.ts`: `cell()` escapes only `|` and newlines, and `targetSymbol` and `candidateId` are interpolated inside single backticks.
**What:** Candidate titles, judge rationales, head error messages and package/strategy error messages all come from LLM output steered by untrusted PR content, or from code the PR controls. They can contain raw HTML (`<img>`, `<a>`, `<details>`, HTML comments including the sticky marker), `@user`/`@org/team` mentions (notifications sent under the repo's bot identity), `#123` cross-references, fake "✅ approved" blocks, and backticks that break out of inline code.
**How:** Add `mdInline(text)` to `@jittest-ts/report`:

- escape `\`, `` ` ``, `*`, `_`, `[`, `]`, `<`, `>`, `!`, `#`, `|`;
- break mentions with a zero-width joiner after `@` (`@​`);
- collapse newlines;
- cap the length.

Render code identifiers with `fence()`-style variable backtick fences. Strip `STICKY_COMMENT_MARKER` from any interpolated text. Add canary tests (`@everyone`, `<img src=x>`, `` ` `` breakout, the marker).

### S9 — DNS rebinding against `jittest-ts view` · Medium

**Where:** `viewer.ts`.
**What:** The server binds `127.0.0.1` but never checks the `Host` header and has no secret. A malicious page can rebind its domain to `127.0.0.1:<port>` (the port is ephemeral but scannable) and read `/api/report.json` or `/api/cases/*.json` same-origin. Those contain diffs, source excerpts and candidate code from private repositories.
**How:**

1. Reject requests whose `Host` isn't `127.0.0.1:<port>` or `localhost:<port>`, with a 421.
2. Mount everything under a random 128-bit path token (`http://127.0.0.1:port/<token>/`) printed in the URL that gets opened.
3. Add `Cross-Origin-Resource-Policy: same-origin` and `Cross-Origin-Opener-Policy: same-origin`.
4. Test with a forged `Host` header.

### S10 — `pull_request_target` guidance is riskier than the safe pattern, and references a non-existent input · Medium

**Where:** `docs/ci-github-actions.md` §2.3, ADR-011 §2.2.
**What:** The guide's primary recommendation for forks is `pull_request_target` combined with the Docker sandbox. That job holds LLM keys and a write-scoped token on the same runner that runs the S7 install phase. The ADR promised the **`pull_request` → artifact → `workflow_run`** split, which the guide doesn't document. The guide also tells users to set `allow-install-scripts: false`, which isn't an Action input (unknown inputs only produce a warning, so users will believe they configured something).
**How:**

1. Document the `workflow_run` two-workflow pattern as the default for public repos. The `pull_request` job runs with no secrets (but then has no LLM keys either), so this means either label-gated `pull_request_target` or a maintainer-triggered `workflow_dispatch` with the head SHA. Spell out the trade-off honestly.
2. Either add `allow-install-scripts` as a real input or remove the mention.

### S11 — Docker image tag isn't pinned or recorded · Low

**What:** `node:22-bookworm-slim` is a moving tag. Receipts and provenance record neither the image nor its digest, so a re-run months later is not the same experiment.
**How:** After `ensureDockerAndImage`, resolve `docker image inspect --format '{{index .RepoDigests 0}}'` and record it in `receipt.environment.image` and in the report provenance (F8). Recommend `node:22-bookworm-slim@sha256:…` in the docs.

### S12 — `-v src:dst:mode` mount syntax is ambiguous · Low

**What:** Host paths that contain `:` or `,` break `-v` parsing. That includes Windows drive letters (Docker Desktop has special-case handling for them) and unusual `TMPDIR` values.
**How:** Use `--mount type=bind,source=…,target=…,readonly` (and `type=tmpfs,…`) in `buildDockerRunArgs` and `buildDockerInstallArgs`, and update the flag tests.

### S13 — The standalone HTML artifact has no CSP · Low

**What:** The viewer sends a CSP header, but the same HTML downloaded as a CI artifact and opened from disk has none. Escaping is correct today, so this is defence in depth only.
**How:** Emit `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'none'">` from `renderReportHtml` and `renderBenchmarkViewerHtml`. Better still, use a per-render nonce instead of `'unsafe-inline'` for the script.

---

## 5. Robustness & Modern Patterns

### R14 — Docker base and head installs run one after the other · Low (performance)

The two installs are independent containers, so run them with `Promise.all`. Each takes 30–120 s on real repos, so this halves `prepare()`. Keep the abort handling: if one fails, `rm -f` the other.

### R15 — GitHub REST helper has no timeout, retry or pagination · Low

Use `AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)])`, retry once on 5xx or secondary rate limits (`retry-after`), and paginate (B25). Consider reusing the backoff policy from `@jittest-ts/llm`'s `postJson`: export it from `platform` as a generic `fetchWithRetry` (D29).

### R16 — Receipts don't record backend-specific environment · Medium

ADR-011 says the receipt records the backend and the `--allow-install-scripts` choice. `SandboxEnvironmentSchema` only has `installStrategy`, `lockfileChanged` and `isolation`. Covered by F8.

### R17 — The Action's `sandbox: docker` default fails on macOS/Windows runners · Low

ADR-011 specifies "`docker` on Linux, `local` otherwise". The Action always defaults to `docker`, and `isDockerAvailable` then fails on hosted macOS and Windows runners, which have no Linux daemon. Resolve the default in the Action script (`if [ "$RUNNER_OS" = Linux ]`), or fail early with a clear message.

### R18 — The Action is built from source at run time and assumes pnpm · Medium

`action.yml` runs `pnpm install --frozen-lockfile --ignore-scripts && pnpm build` when `dist/` is missing, and `dist/` is git-ignored, so that's always the case for consumers. GitHub-hosted images don't provide pnpm by default (worth confirming), and the documented workflow never installs it, so the copy-paste example fails. When it does work, every run pays for a full workspace install and `tsc -b`. CI's `action-smoke` job pre-builds, so this path is never tested.
**How:** See Decision 2. Preferred: a release workflow that bundles `packages/cli` into one self-contained `dist/action/index.mjs` (esbuild, no runtime deps beyond `zod`/`typescript` bundled) committed on release tags. Alternatively, `corepack enable` in the Action step before install. Make `action-smoke` run from a clean checkout without pre-building.

### R19 — `benchmark run` is locked to the local backend and drops CLI hardening · Medium

`benchmark run` always uses `LocalWorktreeBackend` (via the pipeline default) on third-party OSS repositories, executing their code and LLM-written tests on the host. It also ignores `--llm-timeout-ms`, `--strict-fs`, `--network` and `--sandbox`. Expose the same `SANDBOX_OPTIONS` (via D25) and recommend `--sandbox docker` in ADR-010 for corpus runs.

### R20 — OpenRouter `reasoning.effort` isn't validated · Nit

`OPENROUTER_REASONING_EFFORT=hgih` is passed through unchanged, and the provider then either ignores it or returns a 400. Validate it against `minimal|low|medium|high|none|off` and warn on anything else. Record the effective reasoning config in provenance (V4).

### R21 — `view` adds its own SIGINT/SIGTERM listeners · Nit

`bin.ts` already maps signals to `ctx.deps.signal`. The extra `process.once` listeners are redundant and leak in tests. Rely on the signal only.

### R22 — Docker tuning options aren't reachable from the CLI or config · Low

`pullPolicy`, `reuseHostModules`, `cacheVolume`, `tmpfsSizeMb` and `installTimeoutMs` are API-only, but ADR-011 documents `--docker-cache-volume` and `--docker-reuse-host-modules`. Either expose them (config plus flags, through D25) or remove them from the ADR.

---

## 6. Cohesion & DRY

| ID  | Duplication                                                                                                                                                                                                                                                                                                                                                    | Proposed home                                                                                                                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D19 | `docker-backend.ts` re-implements `hashFileIfExists`, `findNearestVitestConfig`, `resolveVitest*`, `isWorkspaceRepo`, the inline `isProcessAlive`, `OWNER_FILE` and the owner record, worktree add/remove/prune and cleanup, report `readJson`, staging the four ephemeral files, and classification input assembly. Because it isn't shared, **B22** happens. | `sandbox-runner/src/worktree-session.ts` (run-dir registry, owner records, sweep, worktree lifecycle, lockfile facts) and `candidate-staging.ts` (writes candidate/guard/reporter/overlay, reads reports, builds classification input). Both backends become thin. |
| D20 | Surfacing selection (sort by score/prior/id, dedup by `(file, symbol, headOutcome)`, cap at `maxSurfaced`) **and** `dedupKey` are copied between `assessor.ts:385-437` and `benchmark/ablation.ts:48-199`. If either side drifts, offline arms stop reproducing production.                                                                                    | Export `catchDedupKey()` and `selectSurfacedCatches()` from `@jittest-ts/assessor`, and use them in both places.                                                                                                                                                   |
| D21 | Fusion thresholds and weights are resolved twice (`assessCandidate` and `fuseJudgeVotes`), each with its own literal defaults.                                                                                                                                                                                                                                 | `resolveFusionConfig(config)` returning one frozen object, used by both. Default constants exported (`DEFAULT_SURFACE_THRESHOLD`, etc.).                                                                                                                           |
| D22 | Model and judge resolution (`none` handling, judge defaults to generator, record/replay wrapping, LLM timeouts, self-judge warning) exists in both `commands.ts:resolveModels` and `benchmark-command.ts:runExecute`. The benchmark copy has no timeout and no warning.                                                                                        | One `resolveModelClients(spec, { record, replay, timeoutMs })` in `cli/src/models.ts`.                                                                                                                                                                             |
| D23 | `safeCaseFileStem` (runner, viewer).                                                                                                                                                                                                                                                                                                                           | `@jittest-ts/benchmark` `caseFileStem()` (+ B32).                                                                                                                                                                                                                  |
| D24 | `runner.ts` re-declares the label and split enums.                                                                                                                                                                                                                                                                                                             | Import `BenchmarkLabelSchema` / `BenchmarkSplitSchema`.                                                                                                                                                                                                            |
| D25 | Sandbox option parsing → backend construction plus isolation defaults is written separately in `run` and `verify-candidate`. `verify-candidate` ignores `jittest.config.json` and hardcodes the Docker network to `none`.                                                                                                                                      | `resolveSandboxSettings(values, config)` returning `{ backend, isolation, installOptions, provenance }`, also reused by `benchmark run` (R19).                                                                                                                     |
| D26 | The "notes/warnings" list (package errors, strategy errors, self-judge, replay) is assembled three times, in `markdown.ts`, `html.ts` and `text.ts`, with slightly different wording.                                                                                                                                                                          | `collectReportNotices(report): Notice[]` in `@jittest-ts/report`.                                                                                                                                                                                                  |
| D27 | "mkdir parent + writeFile text" appears in `report`, `ablate`, `calibrate` and `--html-out`.                                                                                                                                                                                                                                                                   | `writeTextOutFile(path, text)` next to `writeOutFile` in `options.ts`.                                                                                                                                                                                             |
| D28 | `parseArgs({ default: '6' })` plus `parseIntOption(…, 6)` in `benchmark run` means two sources of truth for each default.                                                                                                                                                                                                                                      | Drop the `parseArgs` defaults and use shared `DEFAULTS` constants (also used by `run` and the Action docs).                                                                                                                                                        |
| D29 | Retry/backoff exists only in `llm/http.ts`, while the GitHub helper (R15) needs the same thing.                                                                                                                                                                                                                                                                | Move the generic `fetchWithRetry` into `@jittest-ts/platform`, and keep LLM specifics in `llm`.                                                                                                                                                                    |

---

## 7. Lint, Types, Tooling & CI

- **T8 — Coverage floors are stale.** The floors are 65 / 73 / 72 / 65 against actual coverage of 78.0 / 73.6 / 87.1 / 78.0. Ratchet them to 76 / 73 / 85 / 76 now. Add unit tests for `docker-backend` `prepare()` branches (lockfile changed, reuse, abort), `github-comment` (pagination, 403 fallback), and the viewer (`Host` rejection, case JSON). Then raise branches to 75.
- **T9 — The Docker integration test can silently skip in CI.** `describe.skipIf(!dockerReady)` turns a broken daemon on `ubuntu-latest` into a green run. Set `JITTEST_REQUIRE_DOCKER=1` in the Linux CI job and make the test fail when the variable is set but Docker isn't available.
- **T10 — The `action-smoke` job covers too little.** It pre-builds the CLI (hiding R18), uses `sandbox: local`, and never posts a comment. Add a second smoke job: clean checkout, `sandbox: docker`, `post-comment: true` against a stub GitHub API (`GITHUB_API_URL=http://127.0.0.1:<port>` served by a tiny Node script in the workflow) that asserts one create followed by one `PATCH`.
- **T11 — Docs workflows use unpinned actions** (`actions/checkout@v4`, `setup-node@v4`, `upload-artifact@v4`), while this repo's own CI pins SHAs and `SECURITY.md` recommends doing so. Show pinned SHAs in the examples, or at least a note.
- **T12 — `benchmark <sub> --help` errors out** (`parseArgs` strict mode has no `help` option). Add `help` to each subcommand's option set, using the same pattern as the other commands.
- Lint is clean: there are 0 `eslint-disable`, `@ts-ignore` or `@ts-expect-error` comments in non-test source.

---

## 8. Benchmark & Statistical Validity (Phase 4)

These don't affect the CLI's correctness, but they affect **the numbers the README cites** (100% precision, 74.1% recall, F1 0.851).

### V1 — Per-arm cost and latency are copied from the full pipeline · Medium

`rescoreReportOffline` sets `inputTokens`, `outputTokens` and `durationMs` from `report.telemetry` for **every** arm. In `v1-results.md`, the `strategy:*`, `judge:*` and `judges:rubfake-only` arms therefore show the same tokens and cost as `full`.
**How:** Record usage per role in telemetry (`usageByRole: { generation: { [strategy]: usage }, repair, judges: { [judgeId]: usage } }`, F12). Compute each arm's tokens from the roles it keeps, and estimate latency the same way or drop the latency column for offline arms. Regenerate `v1-results.md` §3 offline. That's free, because no LLM calls are needed.

### V2 — LORO deltas mix rule removal with configuration drift · Medium

The baseline arm uses the **stored** RubFake verdicts. They were computed at capture time, with the pipeline's per-group `packageRelativeDir` and the RubFake code of that time. LORO arms **re-run** `evaluateRubFake` with `spec.packageRelativeDir` (often `undefined`, which disables package scoping in `coupling.ts:44`) and the **current** code.
**How:**

1. Persist the effective `packageRelativeDir` per candidate (in the receipt or the candidate) and use it offline.
2. Re-evaluate RubFake for **all** arms, baseline included, whenever any arm needs re-evaluation.
3. Record `rubfakeVersion` (the tool version is enough) in provenance, and warn when it differs from the current one.

### V3 — Calibrated `disagreementPenalty` can't be applied · Medium

`calibrateFusion` searches `disagreementPenalty`, but `JittestConfigSchema` has no such field and `jittestConfigSnippet` drops it. Production then runs with 0.15 no matter what was calibrated, so the eval-split numbers don't describe what users get.
**How:** Add `disagreementPenalty` and `disagreementThreshold` to the config schema and the CLI (`--disagreement-penalty`), and include them in the snippet. Otherwise, remove the parameter from the grid.

### V4 — Resume mixes configurations without recording it · Medium

`runBenchmark` reuses any schema-valid checkpoint. It ignores whether the case spec, model config, `--assess-killed`, replay mode or tool version changed. The v1 corpus was gathered under **three** OpenRouter reasoning settings (default, `effort: low`, `enabled: false`), and nothing in the reports records which one each case used. Only the prose in `v1-results.md` does.
**How:** Write a `fingerprint` (a hash of the case spec, the effective run config including provider extra-body settings such as reasoning, and the tool version) into each checkpoint. On resume, reuse only checkpoints with a matching fingerprint, unless `--resume-any` is given (and then record `mixedConfig: true` in the summary). Put reasoning settings into `provenance.llm` (R20).

### V5 — Multiple comparisons and score semantics · Low

- Each ablation runs about 25 McNemar tests (strategies, RubFake, judges, all LORO rules) with no correction. Report Holm-adjusted p-values next to the raw ones.
- Brier score and ECE are computed on `topScore`, the maximum fused score over candidates, which is a ranking score rather than a probability. Label these "score calibration (uncalibrated fused score)" in the output, or apply a Platt/isotonic fit on `dev` before reporting.
- Single-strategy arms re-use candidates generated under a shared `maxCandidates` budget, so they understate what a real single-strategy run would generate. State this as a lower bound in ADR-010.

---

## 9. Docs & ADR Drift

| Claim                                                                                                                         | Reality                                                                                  | Fix                                                                |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `SECURITY.md` / guide: `--ignore-scripts` means the PR head "cannot execute arbitrary" install code                           | `.pnpmfile.cjs`, `yarnPath` and plugins still run, with network access (S7)              | Correct the wording; implement S7 steps 1–2                        |
| ADR-011: yarn installs use `--immutable`                                                                                      | `--frozen-lockfile --ignore-scripts` (B31)                                               | Implement B31                                                      |
| ADR-011: per-revision dependencies in "isolated named volumes"; cleanup "removes per-run volumes"                             | Installs go into the host worktree through a read-write bind mount; there are no volumes | Update the ADR (the current design is fine)                        |
| ADR-011: `--docker-cache-volume`, `--docker-reuse-host-modules` flags                                                         | Not exposed (R22)                                                                        | Expose them or remove them from the ADR                            |
| ADR-011: receipt records `backend: 'docker'` and the install-scripts choice in `receipt.environment`                          | `backend` is top-level; install scripts and image aren't recorded (R16)                  | F8                                                                 |
| ADR-011: Action `sandbox` defaults to `docker` on Linux, `local` otherwise; `upload-artifacts` input                          | Always `docker`; no `upload-artifacts` input                                             | R17; add the input or drop it from the ADR                         |
| ADR-011: fork pattern `pull_request` + `workflow_run`                                                                         | Not documented; `pull_request_target` recommended instead (S10)                          | S10                                                                |
| ADR-011 exit gate: Docker integration test proves `$HOME` unreachable and zero orphan containers after a forced timeout/abort | Only catch, EROFS and network are tested                                                 | Extend the test (WS-A)                                             |
| `docs/ci-github-actions.md`: `allow-install-scripts: false` Action input                                                      | No such input                                                                            | S10                                                                |
| `docs/ci-github-actions.md`: workflow works as pasted                                                                         | Needs pnpm on the runner (R18)                                                           | R18 / Decision 2                                                   |
| CLI help: `--allow-install-scripts` "inside Docker"                                                                           | Silently ignored by the local backend (always `--ignore-scripts`)                        | Say "Docker only" in config and help, or warn when used with local |
| `v1-results.md` §3: per-arm token/cost columns                                                                                | Identical copies of the full run (V1)                                                    | Regenerate after V1                                                |

---

## 10. Foundation for Future Work

- **F8 — Report schema 1.2: environment and provenance completeness.** Extend `SandboxEnvironmentSchema` with `backend`, `image` (with digest), `allowInstallScripts`, `allowUnfrozenInstall` and `hostPlatform`. Extend `provenance.llm` with per-model request settings (temperature, max tokens, provider extra-body such as reasoning). Bump `REPORT_SCHEMA_VERSION` to `1.2`, keeping the new fields optional so 1.1 reports still parse.
- **F9 — Benchmark checkpoint fingerprints** (V4), so long corpus runs can be resumed safely, and so a re-run with a new model is guaranteed to re-execute.
- **F10 — Action release engineering.** A release workflow that builds the bundled action, publishes `vX.Y.Z` plus a moving `vX` tag, and attaches build provenance (`actions/attest-build-provenance`). This is a prerequisite for R18 and for any marketplace listing.
- **F11 — A sandbox backend conformance suite.** Parameterise the existing adversarial integration tests (genuine catch, missing symbol, test-body bug, SUT crash, flaky, network, filesystem writes, cleanup, live-session sweep) over `[local, docker]`. Today the Docker suite has 1 test and the local suite has 15. A shared suite would have caught B20 and B22, and it's the cheapest guard for any future backend (Firecracker, remote runners).
- **F12 — Usage attribution by role** (V1). This also gives the `run` report a per-stage cost breakdown for users.

---

## 11. Implementation Plan

There are seven workstreams, each one reviewable PR. Every workstream keeps `build`, `typecheck`, `lint`, `format:check`, `test:coverage` and `test:integration` green, and adds a regression test for each fix.

```text
WS-A0 Tooling/CI guard rails ──► WS-A1 sandbox-runner extraction (no behaviour change) ──► WS-A2 Docker correctness & security
                             ├─► WS-B GitHub integration & Action
                             ├─► WS-C Viewer/HTML hardening
                             ├─► WS-D Assessor/benchmark validity ──► (offline regeneration of v1-results)
                             └─► WS-E CLI cohesion
                                               all ──► WS-F Docs, ADR-012, schema 1.2 notes
```

After WS-A0, workstreams B, C, D and E touch separate packages and can run in parallel. WS-E's `resolveSandboxSettings` (D25) should land before WS-B wires the new Action inputs.

### WS-A0 — Guard rails (T8, T9, T11, T12)

1. Ratchet the coverage thresholds to the current values minus a small margin.
2. Make `JITTEST_REQUIRE_DOCKER=1` turn the Docker suite's skip into a failure on the Linux CI legs.
3. Add `--help` to the benchmark subcommands. Pin action SHAs in the docs examples.
   **Done when:** CI fails if Docker is missing on Linux, and the coverage floors are within 2 points of actual.

### WS-A1 — `sandbox-runner` shared session core (D19), behaviour-preserving

1. Extract `worktree-session.ts` (run-dir registry, owner record, sweep, worktree lifecycle, lockfile facts) and `candidate-staging.ts` (ephemeral files, report reading, classification input).
2. Both backends delegate to them. **No test edits allowed** except imports.
3. Turn the integration suites into the F11 conformance suite, parameterised over backends, with Docker legs auto-enabled on Linux CI.
   **Done when:** a grep for the duplicated helpers comes back empty and every existing test passes unchanged.

### WS-A2 — Docker correctness & security (B19–B23, B27, B30, B31, S7 steps 1–2, S11, S12, R14, R16 partial)

1. Recorded frozen → unfrozen install (B19). Backend-supplied sandbox error codes (B20). Root-host `chown` (B21). Shared live-run registry (B22, already fixed by A1, plus a test). Host-scoped container sweep (B23).
2. `--ignore-pnpmfile`, base-controlled `.npmrc`/`.yarnrc.yml`/`yarnPath`, a read-only shared cache for head installs (S7). Berry detection (B31).
3. `--mount` syntax (S12). Per-segment `file://` encoding (B30). `.vite-temp` handling for reused modules (B27). Parallel installs (R14).
4. Resolve and record the image digest (S11 → F8 fields).
5. Tests: a head writing to `/workspace` gives `INVALID_CANDIDATE`; a `.pnpmfile.cjs` canary isn't executed; zero orphan containers after a forced timeout; `$HOME` unreachable; a berry fixture.

### WS-B — GitHub integration & Action (B24, B25, B26, R15, R17, R18, S8, S10, T10)

1. Empty-default Action inputs with forwarding only when set (B24). OS-aware sandbox default (R17).
2. Bot-identity-scoped, paginated sticky upsert with 403 fallback (B25). Best-effort posting (B26). Timeouts and retry (R15, via D29).
3. `mdInline` sanitizer and canary tests (S8).
4. Packaging per Decision 2 (R18, F10). The smoke job runs from a clean checkout, plus the stub-API comment job (T10).
5. Rewrite the fork guidance (S10).

### WS-C — Viewer & HTML hardening (S9, S13, R21)

1. `Host` allowlist, path token, COOP/CORP headers, forged-`Host` test.
2. CSP `<meta>` in standalone HTML, with a nonce for the inline script.
3. Signal-only shutdown for `view`.

### WS-D — Assessor & benchmark validity (D20, D21, D23, D24, B32, V1–V5, F9, F12, R19)

1. Export `catchDedupKey`, `selectSurfacedCatches` and `resolveFusionConfig` from the assessor, and switch the ablation over to them. Tests must show identical outputs on the existing fixtures.
2. Per-role usage telemetry (F12) and per-arm token attribution (V1).
3. Persist `packageRelativeDir` per candidate, and re-evaluate RubFake uniformly across arms (V2).
4. Config support for `disagreementPenalty` and `disagreementThreshold` (V3).
5. Checkpoint fingerprints, provenance for reasoning settings, and `caseFileStem` uniqueness (V4, F9, B32).
6. Holm-adjusted p-values and the metric labelling notes (V5). `benchmark run` sandbox options (R19, through D25).
7. **Regenerate `v1-results.md` offline** from the existing captured reports. V1–V3 and V5 need no new LLM calls; V4 needs no re-run, only a disclosure that the existing corpus is mixed-config.

### WS-E — CLI & report cohesion (D22, D25–D29, B28, B29, R20, R22)

1. `resolveModelClients` (D22). `resolveSandboxSettings` (D25), which also makes `verify-candidate` honour the config and exposes the Docker tuning options (R22).
2. `collectReportNotices` (D26). `writeTextOutFile` (D27). Shared defaults (D28). `fetchWithRetry` in `platform` (D29).
3. Narrowed repair error handling plus `repairErrors` telemetry (B28). The tighter RubFake dynamic-harness exemption with fixtures (B29). Reasoning-effort validation (R20).

### WS-F — Docs, ADRs & schema notes (§9, F8)

1. Correct `SECURITY.md`, ADR-010, ADR-011 and `docs/ci-github-actions.md` per §9.
2. **ADR-012:** "Install-phase trust boundary & CI distribution". This records S7's model (what install can and can't do), the egress policy decision, the Action packaging decision, and the report schema 1.2 fields.
3. README: add the config-precedence table (B24), and correct the Docker claims.

### Risk notes

- **WS-A1** is the riskiest refactor because two backends move onto shared code at once. The safeguard is the "no test edits" rule plus the new conformance suite, which runs both backends through identical scenarios.
- **B20 (sandbox error codes)** can turn some current "catches" into `INVALID_CANDIDATE`. That's the intended change, but re-run the v1 corpus's Docker-relevant cases (none today, since v1 used the local backend) before claiming Docker numbers.
- **S7 step 1** (base-controlled `.npmrc` and `yarnPath`) can break PRs that legitimately change package-manager configuration. Detect that case, fall back to `INVALID_CANDIDATE`-style "environment changed by PR" reporting, and record it, instead of failing the run.
- **B24** changes what CI does for anyone relying on the Action defaults. Mention it in the release notes, together with the new precedence table.

---

## 12. Decisions Needed From You

1. **Docker install network policy (S7):** keep the bridge network with the step 1–2 hardening now, and add an egress-allowlisted registry proxy later, **or** require `--network=none` installs from a base-prepared offline store right away (strongest isolation, but needs `pnpm fetch`/`npm ci --offline` plumbing and is slower)? _Recommendation: harden now, proxy in a follow-up ADR-012 phase._
2. **Action distribution (R18):** commit a bundled `dist/` on release tags (fast, no pnpm needed, the standard JavaScript-action practice), **or** keep building from source and add `corepack enable` (simpler, but slow and needs network on every run)? _Recommendation: bundled release artifact._
3. **Config precedence in the Action (B24):** inputs default to empty so the base `jittest.config.json` wins, **or** keep the Action's explicit defaults? _Recommendation: empty defaults; the config is the trusted, reviewed policy._
4. **Root-host Docker installs (B21):** `chown` worktrees to the container uid, **or** run the install container as root (still cap-dropped)? _Recommendation: `chown`; nothing runs as root in a container that executes PR-influenced code._
5. **Benchmark numbers (V1–V5):** regenerate `v1-results.md` offline after WS-D and update the README claims, **or** keep v1 as-is and apply the fixes only to v2? _Recommendation: regenerate offline now. It's free, and the README cites these numbers._
6. **PR-comment sanitisation (S8):** full inline escaping with mention-breaking (safe, slightly uglier text), **or** escape only HTML and backticks? _Recommendation: full escaping; the comment is posted under the repo's identity._
