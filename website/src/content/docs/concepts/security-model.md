---
title: Security model
description: Execution isolation, install-phase trust boundaries, and untrusted LLM input handling.
---

`jittest-ts` executes code from pull requests alongside LLM-generated tests. Isolation is built
into the runner rather than bolted on later.

## Execution backends

### LocalWorktreeBackend (`--sandbox local`)

Default for local developer machines. It protects against accidental side effects:

- Runs each revision in a detached git worktree so your working tree is never modified.
- Strips secret environment variables (`*_API_KEY`, `GITHUB_TOKEN`, etc.) before spawning Vitest.
- Blocks non-loopback network connections (`network: "loopback-only"` by default, or `"none"`).
- Enforces per-run timeouts.
- `--strict-fs` adds Node.js permission-model file-system restrictions.

Local mode is for branches you trust. It is **not** a kernel boundary against a malicious PR.

### DockerSandboxBackend (`--sandbox docker`)

Default for the GitHub Action on Linux runners, and required for untrusted PRs:

- Runs test execution with `--network=none`, a read-only root filesystem, read-only workspace mount,
  all Linux capabilities dropped (`--cap-drop=ALL`), PID limits, memory/CPU limits, and a non-root
  user.
- Sandbox-induced errors (`EROFS`, `ENETUNREACH`, `EAI_AGAIN`, `ERR_ACCESS_DENIED`) are classified
  as `SANDBOX_VIOLATION` so a PR that newly touches disk or DNS is never falsely reported as a
  regression.

## Install-phase trust boundary

Installing dependencies before running tests is a weaker boundary than test execution because
package managers need registry access. For an untrusted `head` revision (`allowInstallScripts:
false`, the default):

1. **Base controls package-manager config.** Before installing `head`, files such as `.npmrc`,
   `.yarnrc`, `.yarnrc.yml`, `.pnpmfile.cjs`/`.mjs`, and `.yarn/plugins` are replaced with `base`'s
   copies (or removed if `base` has none).
2. **Lifecycle scripts are disabled** (`--ignore-scripts`, `--ignore-pnpmfile`,
   `YARN_ENABLE_SCRIPTS=0`).
3. **Cache isolation.** Shared cache volumes are mounted only for `base`; `head` uses a private
   per-run cache.
4. **Residual risk:** the install container still has outbound network access during `npm`/`pnpm`
   resolution. For high-security environments, combine Docker mode with maintainer-gated workflows
   for fork PRs.

## Config and prompt trust boundaries

- **Config is read from `--base`.** `jittest.config.json` is loaded from the base commit, never the
  PR head, so a PR cannot disable RubFake rules, raise thresholds, or weaken the sandbox.
- **No automatic `.env` loading.** API keys come from process environment variables only.
- **Untrusted PR text and LLM output.** PR titles, bodies, and diff contents are delimited as
  untrusted data in judge prompts, and PR comments are sanitized before posting to GitHub.

For full threat modeling and disclosure instructions, see
[SECURITY.md](https://github.com/gregmking/jittest-ts/blob/main/SECURITY.md) and
[ADR-012](https://github.com/gregmking/jittest-ts/blob/main/docs/adr/012-install-trust-boundary-and-ci-distribution.md).
