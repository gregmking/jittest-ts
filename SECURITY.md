# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
for this repository rather than opening a public issue. Include reproduction steps and the
affected version (`jittest-ts --version`).

## Threat model summary

`jittest-ts` executes **LLM-generated test code** against two revisions of a repository. That
code is untrusted. The defenses below are layered; see [ADR-002](docs/adr/002-sandbox-isolation.md),
[ADR-008](docs/adr/008-sandbox-contract-and-isolation.md), and
[ADR-009](docs/adr/009-llm-trust-boundary.md) for details.

### `LocalWorktreeBackend` (v0.1) protects against _accidental_ side effects

| Risk                            | Mitigation                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Outbound network / exfiltration | Test-worker guard blocks non-loopback `fetch`, TCP/TLS sockets, UDP, and DNS resolution (`--network none` blocks loopback too).                              |
| Secret leakage via environment  | Child processes get a minimal allowlisted environment (no API keys, tokens, or cloud credentials).                                                           |
| Hangs / runaway output          | Hard process-tree timeout; stdout/stderr capture is bounded.                                                                                                 |
| Writes outside the sandbox      | **Opt-in** `--strict-fs` runs test workers under the Node.js permission model, allowing writes only to the candidate directory and a per-run temp directory. |
| Mutating the caller's checkout  | Detached git worktrees; linked `node_modules` are unlinked before teardown; stale runs from crashed processes are swept.                                     |

### Known limitations of the local backend

- Filesystem **reads** are not restricted: a candidate can read files under `$HOME`
  (e.g. `~/.npmrc`, cloud credential files). Without `--strict-fs`, writes are not restricted
  either.
- The guard runs inside Vitest workers; `globalSetup` and config files of the **target
  repository** run unguarded in the main Vitest process (they are repository code, not
  LLM output).
- Child processes spawned by a candidate are not network-guarded.

**Do not run the local backend on untrusted pull requests from forks in shared CI.** Use `DockerSandboxBackend` (`--sandbox docker`, [ADR-011](docs/adr/011-phase5-docker-ci-and-receipt-viewer.md)) for untrusted PRs:

### `DockerSandboxBackend` (`v0.2`) for untrusted PRs and shared CI

| Risk                                  | Mitigation                                                                                                                                                                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outbound network / host LAN           | Execution containers run with `--network=none` (plus in-worker guard as defense-in-depth).                                                                                                                                                                                                               |
| Reading host `$HOME` / credentials    | Container only sees `/workspace` (mounted `:ro`), an empty ephemeral candidate dir, and `/tmp` tmpfs.                                                                                                                                                                                                    |
| Mutating repo or root filesystem      | `--read-only` rootfs + read-only `/workspace` bind mount; only `__ephemeral_catch__`, `/jittest-out`, and bounded `/tmp` are writable. Writes that hit the read-only mount (`EROFS`) or the missing network (`ENETUNREACH`, `EAI_AGAIN`) are classified `SANDBOX_VIOLATION`, never as a head regression. |
| Privilege escalation / fork bombs     | Non-root `--user`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--pids-limit`, `--memory`, `--cpus`.                                                                                                                                                                                      |
| Orphan containers after timeout/abort | Deterministic container names force-removed via `docker rm -f` on timeout, abort, or `cleanup()`; sweeps only reap this host's dead runs.                                                                                                                                                                |

#### The install phase is the weaker boundary

Dependencies are installed in a separate, short-lived container **before** any candidate runs.
That container needs registry access, so it uses Docker's default bridge network. What it does
and does not prevent ([ADR-012](docs/adr/012-install-trust-boundary-and-ci-distribution.md)):

| PR-controlled install vector                 | Mitigation                                                                                                                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preinstall`/`postinstall`/`prepare` scripts | `--ignore-scripts` (npm/pnpm/yarn classic), `--mode=skip-build` + `YARN_ENABLE_SCRIPTS=0` (yarn berry). Opt in with `--allow-install-scripts` only for trusted repositories. |
| pnpm hooks (`.pnpmfile.cjs`)                 | `--ignore-pnpmfile`, and head's pnpmfile is replaced with base's (or removed).                                                                                               |
| Registry redirection (`.npmrc`, `.yarnrc*`)  | Head's package-manager config is replaced with base's before install; the replaced paths are recorded in every receipt.                                                      |
| yarn berry `yarnPath` / plugins              | Head's `.yarn/releases` and `.yarn/plugins` are replaced with base's, so only base-approved yarn code runs.                                                                  |
| Poisoning a shared package cache             | Only the trusted base install may write `--docker-cache-volume`; head installs use a private per-run cache.                                                                  |

**Residual risk:** the install container still has outbound network access, and package-manager
settings that live in `package.json` or `pnpm-workspace.yaml` are not replaced (they also define
the workspace itself). Isolating install egress behind a registry-only proxy is tracked in ADR-012.

See [docs/ci-github-actions.md](docs/ci-github-actions.md) for safe GitHub Actions workflow patterns.

### Prompt injection

PR titles, descriptions, commit messages, diffs, and program output are attacker-controllable.
They are embedded in prompts only inside `<untrusted_*>` data fences with an explicit system
rule that content inside fences is data, never instructions (ADR-009). This reduces, but cannot
eliminate, the risk that a crafted PR steers generators or judges. Surfaced catches always carry
an executable receipt, which cannot be forged by prompt text.

### Output channels

- **PR comments** are posted under the repository's bot identity. Every LLM- or PR-influenced
  string is rendered as inert Markdown: HTML, links, images, emphasis, `@mentions`, and `#123`
  references are neutralized, and the sticky-comment marker is stripped. The sticky comment is
  only ever matched among the poster's own comments.
- **HTML receipts** escape all untrusted text and carry a `Content-Security-Policy` that allows
  only their own inline scripts (by SHA-256), also when opened from disk.
- **`jittest-ts view`** binds `127.0.0.1` only, serves every route under a random per-session
  path token, and rejects requests whose `Host` is not its loopback origin (DNS rebinding).

### Configuration trust

`jittest.config.json` is read from the **base** revision (or an operator-supplied `--config` file), never from the checked-out PR head. A PR therefore cannot weaken thresholds, isolation, or RubFake rules for its own verification run.

### Credentials

API keys are read only from environment variables, never from `jittest.config.json`, and are
never passed to sandboxed processes.
