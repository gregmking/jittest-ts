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

| Risk                                  | Mitigation                                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Outbound network / host LAN           | Execution containers run with `--network=none` (plus in-worker guard as defense-in-depth).                                         |
| Reading host `$HOME` / credentials    | Container only sees `/workspace` (mounted `:ro`), an empty ephemeral candidate dir, and `/tmp` tmpfs.                              |
| Mutating repo or root filesystem      | `--read-only` rootfs + `-v <worktree>:/workspace:ro`; only `__ephemeral_catch__`, `/jittest-out`, and bounded `/tmp` are writable. |
| Privilege escalation / fork bombs     | Non-root `--user`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--pids-limit`, `--memory`, `--cpus`.                |
| Malicious `postinstall` on PR head    | Dependency installs pass `--ignore-scripts` by default (`--allow-install-scripts` opt-in only).                                    |
| Orphan containers after timeout/abort | Deterministic container names force-removed via `docker rm -f` on timeout, abort, or `cleanup()`.                                  |

See [docs/ci-github-actions.md](docs/ci-github-actions.md) for safe GitHub Actions workflow patterns.

### Prompt injection

PR titles, descriptions, commit messages, diffs, and program output are attacker-controllable.
They are embedded in prompts only inside `<untrusted_*>` data fences with an explicit system
rule that content inside fences is data, never instructions (ADR-009). This reduces, but cannot
eliminate, the risk that a crafted PR steers generators or judges. Surfaced catches always carry
an executable receipt, which cannot be forged by prompt text.

### Configuration trust

`jittest.config.json` is read from the **base** revision (or an operator-supplied `--config` file), never from the checked-out PR head. A PR therefore cannot weaken thresholds, isolation, or RubFake rules for its own verification run.

### Credentials

API keys are read only from environment variables, never from `jittest.config.json`, and are
never passed to sandboxed processes.
