import type { SandboxBackend, SandboxIsolation } from '@jittest-ts/core';
import {
  DockerSandboxBackend,
  LocalWorktreeBackend,
  type DockerSandboxOptions,
} from '@jittest-ts/sandbox-runner';
import type { JittestConfig } from './config.js';
import { RUN_DEFAULTS } from './defaults.js';
import { CliUsageError, parseIntOption } from './options.js';

/**
 * One resolver for every command that executes candidates (`run`, `verify-candidate`,
 * `benchmark run`): sandbox mode, isolation defaults, install policy, Docker tuning, and the
 * secret-free settings echoed into provenance (D25, R19, R22).
 * Precedence: CLI flag > `jittest.config.json` (from base) > built-in default.
 */

export type SandboxMode = 'local' | 'docker';

/** Parsed values of `SANDBOX_OPTIONS` (all optional strings/booleans from `parseArgs`). */
export interface SandboxOptionValues {
  'clean-install'?: boolean | undefined;
  'allow-install-scripts'?: boolean | undefined;
  'timeout-ms'?: string | undefined;
  'strict-fs'?: boolean | undefined;
  sandbox?: string | undefined;
  /** Mode used when neither `--sandbox` nor the config chooses (the Action passes `docker` on Linux). */
  'sandbox-default'?: string | undefined;
  'docker-image'?: string | undefined;
  'docker-memory'?: string | undefined;
  'docker-cpus'?: string | undefined;
  'docker-pids-limit'?: string | undefined;
  'docker-pull'?: string | undefined;
  'docker-cache-volume'?: string | undefined;
  'docker-reuse-host-modules'?: boolean | undefined;
  'docker-install-timeout-ms'?: string | undefined;
  network?: string | undefined;
}

export interface SandboxSettings {
  mode: SandboxMode;
  cleanInstall: boolean;
  allowInstallScripts: boolean;
  timeoutMs: number;
  strictFs: boolean;
  network: SandboxIsolation['network'];
  isolation: Partial<SandboxIsolation>;
  docker: DockerSandboxOptions;
  /** Secret-free echo of the effective settings for report provenance. */
  summary: Record<string, unknown>;
}

function parseSandboxMode(raw: string | undefined): SandboxMode {
  const mode = raw ?? 'local';
  if (mode === 'local' || mode === 'docker') return mode;
  throw new CliUsageError(`invalid --sandbox "${mode}". Expected local or docker.`);
}

function parseNetwork(raw: string): SandboxIsolation['network'] {
  if (raw === 'loopback-only' || raw === 'none') return raw;
  throw new CliUsageError(`invalid --network "${raw}". Expected loopback-only or none.`);
}

function parsePullPolicy(raw: string | undefined): DockerSandboxOptions['pullPolicy'] {
  if (raw === undefined || raw === 'missing' || raw === 'never' || raw === 'always') return raw;
  throw new CliUsageError(`invalid --docker-pull "${raw}". Expected missing, never, or always.`);
}

export function resolveSandboxSettings(
  values: SandboxOptionValues,
  config: JittestConfig = {},
  warn: (message: string) => void = () => undefined,
): SandboxSettings {
  const mode = parseSandboxMode(values.sandbox ?? config.sandbox ?? values['sandbox-default']);
  const network = parseNetwork(
    values.network ?? config.network ?? (mode === 'docker' ? 'none' : 'loopback-only'),
  );
  const strictFs = values['strict-fs'] ?? config.strictFs ?? mode === 'docker';
  const allowInstallScripts =
    values['allow-install-scripts'] ?? config.allowInstallScripts ?? false;
  if (allowInstallScripts && mode === 'local') {
    warn(
      'Warning: --allow-install-scripts only applies to --sandbox docker; the local backend always installs with --ignore-scripts.\n',
    );
  }

  const pidsRaw = values['docker-pids-limit'];
  const installTimeoutRaw = values['docker-install-timeout-ms'];
  const docker: DockerSandboxOptions = {};
  const image = values['docker-image'] ?? config.dockerImage;
  const memory = values['docker-memory'] ?? config.dockerMemory;
  const cpus = values['docker-cpus'] ?? config.dockerCpus;
  const pidsLimit =
    pidsRaw !== undefined
      ? parseIntOption('docker-pids-limit', pidsRaw, RUN_DEFAULTS.dockerPidsLimit, 32)
      : config.dockerPidsLimit;
  const pullPolicy = parsePullPolicy(values['docker-pull'] ?? config.dockerPullPolicy);
  const cacheVolume = values['docker-cache-volume'] ?? config.dockerCacheVolume;
  const reuseHostModules = values['docker-reuse-host-modules'] ?? config.dockerReuseHostModules;
  const installTimeoutMs =
    installTimeoutRaw !== undefined
      ? parseIntOption('docker-install-timeout-ms', installTimeoutRaw, 300_000, 10_000)
      : config.dockerInstallTimeoutMs;
  if (image !== undefined) docker.image = image;
  if (memory !== undefined) docker.memory = memory;
  if (cpus !== undefined) docker.cpus = cpus;
  if (pidsLimit !== undefined) docker.pidsLimit = pidsLimit;
  if (pullPolicy !== undefined) docker.pullPolicy = pullPolicy;
  if (cacheVolume !== undefined) docker.cacheVolume = cacheVolume;
  if (reuseHostModules !== undefined) docker.reuseHostModules = reuseHostModules;
  if (installTimeoutMs !== undefined) docker.installTimeoutMs = installTimeoutMs;

  const settings: SandboxSettings = {
    mode,
    cleanInstall: values['clean-install'] ?? config.cleanInstall ?? false,
    allowInstallScripts,
    timeoutMs: parseIntOption(
      'timeout-ms',
      values['timeout-ms'],
      config.timeoutMs ?? RUN_DEFAULTS.timeoutMs,
      1000,
    ),
    strictFs,
    network,
    isolation: { ...(strictFs ? { fsWrite: 'ephemeral-only' as const } : {}), network },
    docker,
    summary: {},
  };
  settings.summary = {
    sandbox: mode,
    cleanInstall: settings.cleanInstall,
    allowInstallScripts,
    timeoutMs: settings.timeoutMs,
    strictFs,
    network,
    ...(mode === 'docker' ? { docker: { ...docker } } : {}),
  };
  return settings;
}

export function createSandboxBackend(settings: SandboxSettings): SandboxBackend {
  return settings.mode === 'docker'
    ? new DockerSandboxBackend(settings.docker)
    : new LocalWorktreeBackend();
}

/** Help lines for `SANDBOX_OPTIONS`, shared by every command that executes candidates. */
export const SANDBOX_HELP = `  --sandbox <mode>          local (default) | docker (containerized untrusted-PR sandbox)
  --sandbox-default <mode>  Sandbox used only when neither --sandbox nor the config sets one
  --network <mode>          loopback-only (default for local) | none (default for docker)
  --strict-fs               Restrict test-worker writes to the candidate's ephemeral directory (default for docker)
  --clean-install           Force a fresh dependency install instead of linking node_modules
  --allow-install-scripts   Allow package-manager install scripts (Docker only; default: false)
  --timeout-ms <ms>         Hard outer Vitest process timeout per run (default: ${RUN_DEFAULTS.timeoutMs})
  --docker-image <image>    Container image for --sandbox docker (default: node:22-bookworm-slim)
  --docker-memory <limit>   Docker memory cap (default: 2g)
  --docker-cpus <n>         Docker CPU cap (default: 2)
  --docker-pids-limit <n>   Docker PIDs cap (default: ${RUN_DEFAULTS.dockerPidsLimit})
  --docker-pull <policy>    missing (default) | never | always
  --docker-cache-volume <v> Named volume for the trusted base install's package cache
  --docker-reuse-host-modules  Mount caller node_modules read-only when lockfiles match (Linux)
  --docker-install-timeout-ms <ms>  Container install timeout (default: 300000)`;
