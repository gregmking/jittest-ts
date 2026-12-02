# ADR-012: Install-Phase Trust Boundary, Action Distribution, and Report Schema 1.2

- **Status:** Accepted
- **Date:** 2026-12-01
- **Supersedes in part:** [ADR-011](011-phase5-docker-ci-and-receipt-viewer.md) §1.2 (install) and §2.1 (Action inputs)
- **Origin:** [Post-Phase-5 review](../reviews/2026-12-01-post-phase5-code-review.md) S7, R18, B24, F8, F10, F12

## Context

ADR-011 isolated **candidate execution** thoroughly (`--network=none`, read-only root and
workspace, no capabilities, non-root). The review found that the **dependency install** that
precedes it was described as equally safe ("`--ignore-scripts` means an untrusted head cannot
execute arbitrary code"), which is not true: package managers run other repository-controlled
code during install, and the install container needs the network. It also found that the
GitHub Action could not be used as documented (it built itself with pnpm, which runners do not
ship), that Action defaults silently overrode the trusted base config, and that reports lacked
the facts needed to reproduce or cost a run.

## Decision

### 1. The install phase is a separate, weaker trust boundary — and documented as such

Install runs in its own short-lived container per revision, separate from execution. For an
untrusted head (`allowInstallScripts: false`, the default):

1. **Base controls package-manager configuration.** Before install, head's `.npmrc`, `.yarnrc`,
   `.yarnrc.yml`, `.pnpmfile.cjs`/`.mjs`, `.yarn/releases`, and `.yarn/plugins` are replaced by
   base's copies (or removed when base has none). This removes registry redirection, yarn
   `yarnPath`/plugin execution, and pnpm hooks as PR-controlled vectors. The replaced paths are
   recorded in `receipt.environment.packageManagerConfigFromBase`.
2. **No install-time code.** `--ignore-scripts` (npm, pnpm, yarn classic), `--ignore-pnpmfile`
   (pnpm), `--mode=skip-build` + `YARN_ENABLE_SCRIPTS=0` (yarn berry), plus
   `npm_config_ignore_scripts=true`.
3. **No shared-cache poisoning.** A configured cache volume is mounted only for the trusted base
   install; head installs use a private per-run cache.
4. **Honest lockfile accounting.** Frozen and unfrozen installs are separate container runs; the
   recorded `installStrategy` is `unfrozen-install` whenever the fallback ran.
5. **Root hosts.** When jittest runs as root, worktrees are `chown`ed to the non-root container
   user rather than running any container as root.

**Residual risk (accepted for v0.2):** the install container keeps outbound network access, and
settings inside `package.json` / `pnpm-workspace.yaml` are not replaced. **Follow-up:** run
installs on an internal Docker network whose only egress is a registry-allowlisting proxy (or
`--network=none` against an offline store populated from base's lockfile).

### 2. Sandbox-caused failures are never head regressions

Each backend declares the error codes its isolation produces (`sandboxErrorCodes`): local
`--strict-fs` → `ERR_ACCESS_DENIED`; Docker → `EROFS`, `ENETUNREACH`, `EAI_AGAIN`. The classifier
maps them to `SANDBOX_VIOLATION`, so a head that newly writes to disk or resolves DNS can never
be surfaced as a "caught regression" because of the sandbox.

### 3. Action distribution: a self-contained bundle on release tags

- `scripts/bundle-action.mjs` (esbuild) bundles the CLI and its dependencies into
  `dist/action/jittest.mjs`; TypeScript is vendored verbatim next to it so type analysis is
  byte-identical to an unbundled install (verified by diffing `extract-context` output).
- `.github/workflows/release.yml` (manual dispatch) verifies, bundles, commits `dist/action` on a
  detached release commit, tags `vX.Y.Z`, moves `vX`, and attaches the bundle's SHA-256.
- `action.yml` runs the bundle when present (only Node.js needed), otherwise builds from source
  via corepack (branches and SHAs).
- **Precedence:** every tunable Action input defaults to `''` and is forwarded only when set, so
  _explicit input > `jittest.config.json` at base > built-in default_. The Action passes
  `--sandbox-default docker` on Linux runners only.

### 4. Report schema 1.2

All additions are optional, so 1.0/1.1 reports still parse:

- `telemetry.usageByRole` (generation per strategy, repair, judges per `judgeId`) and
  `telemetry.repairErrors`;
- `candidate.packageRelativeDir` (the package a candidate ran in, used by offline re-scoring);
- `provenance.llm.*.requestSettings` (e.g. OpenRouter `reasoning`);
- `receipt.environment.image` (digest-pinned when resolvable), `allowInstallScripts`,
  `allowUnfrozenInstall`, `packageManagerConfigFromBase`.

## Consequences

- PRs that legitimately change package-manager configuration are installed with base's
  configuration; if that fails, the run records the unfrozen fallback or fails `prepare()` with
  the install error rather than silently trusting the PR.
- Consumers pin `uses: gregmking/jittest-ts@vX` and need only Node.js; source refs still work.
- Benchmark arms can be costed by role, and checkpoints are fingerprinted (ADR-010 addendum).
