import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSandboxSession } from '@jittest-ts/core';
import { runGit } from '@jittest-ts/platform';
import {
  DEFAULT_DOCKER_IMAGE,
  DockerSandboxBackend,
  FOREIGN_CONTAINER_SWEEP_AGE_MS,
  alignPackageManagerConfig,
  bindMountArg,
  buildDockerInstallArgs,
  buildDockerRunArgs,
  buildInstallCommand,
  dockerHostLabel,
  isDockerAvailable,
  isYarnBerry,
  selectStaleContainers,
  worktreeChownTarget,
  type DockerCommandResult,
  type DockerCommandRunner,
  type DockerInstallArgSpec,
} from './docker-backend.js';
import { generateVitestOverlayConfigSource, posixPathToFileUrl } from './overlay-config.js';
import { classifyVitestExecution } from './vitest-classifier.js';

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function okRes(stdout = ''): DockerCommandResult {
  return { exitCode: 0, stdout, stderr: '', timedOut: false, aborted: false, durationMs: 12 };
}

describe('DockerSandboxBackend argument builders & security flags', () => {
  it('enforces all kernel isolation flags on candidate execution containers', () => {
    const args = buildDockerRunArgs({
      containerName: 'jittest-run1-head-c1',
      runId: 'run1',
      image: DEFAULT_DOCKER_IMAGE,
      user: '1000:1000',
      memory: '2g',
      cpus: '2',
      pidsLimit: 256,
      tmpfsSizeMb: 256,
      worktreeHostDir: '/host/wt',
      ephemeralHostDir: '/host/ephemeral',
      ephemeralContainerDir: '/workspace/pkg/__ephemeral_catch__',
      reportOutHostDir: '/host/out',
      pkgContainerDir: '/workspace/pkg',
      vitestContainerEntrypoint: '/workspace/node_modules/vitest/vitest.mjs',
      overlayContainerPath: '/workspace/pkg/__ephemeral_catch__/c1.vitest.overlay.mts',
      candidateRelPath: '__ephemeral_catch__/c1.test.ts',
    });

    expect(args).toContain('--network=none');
    expect(args).toContain('--read-only');
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--security-opt=no-new-privileges:true');
    expect(args).toContain('--pids-limit=256');
    expect(args).toContain('--memory=2g');
    expect(args).toContain('--cpus=2');
    expect(args).toContain('1000:1000');
    expect(args).toContain('/tmp:rw,nosuid,nodev,mode=1777,size=256m');
    expect(args).toContain('type=bind,source=/host/wt,target=/workspace,readonly');
    expect(args).toContain(
      'type=bind,source=/host/ephemeral,target=/workspace/pkg/__ephemeral_catch__',
    );
    expect(args).toContain('type=bind,source=/host/out,target=/jittest-out');
    expect(args).toContain(`jittest.host=${dockerHostLabel()}`);
    expect(args).not.toContain('-v');
    // No shell invocation; invokes node directly
    expect(args).not.toContain('sh');
    expect(args).not.toContain('-c');
    // Never leaks API keys into container env
    const joined = args.join(' ');
    expect(joined).not.toContain('OPENAI_API_KEY');
    expect(joined).not.toContain('GITHUB_TOKEN');
  });

  it('builds install container args with --ignore-scripts by default and honors opt-in', () => {
    const safeArgs = buildDockerInstallArgs({
      containerName: 'jittest-install-1',
      runId: 'run1',
      image: DEFAULT_DOCKER_IMAGE,
      user: '1000:1000',
      memory: '2g',
      cpus: '2',
      worktreeHostDir: '/host/wt',
      packageManager: 'pnpm',
      allowInstallScripts: false,
      frozen: true,
      cacheVolume: 'jittest-cache',
    });
    expect(safeArgs).toContain('--cap-drop=ALL');
    expect(safeArgs).toContain('--security-opt=no-new-privileges:true');
    expect(safeArgs).toContain('type=volume,source=jittest-cache,target=/jittest-cache');
    expect(safeArgs).toContain('npm_config_ignore_scripts=true');
    const cmd = safeArgs[safeArgs.length - 1] ?? '';
    expect(cmd).toContain('--ignore-scripts');
    expect(cmd).toContain('--ignore-pnpmfile');
    expect(cmd).toContain('--frozen-lockfile');
    expect(cmd).not.toContain('--no-frozen-lockfile');
    // A single attempt per container: the unfrozen fallback is a separate, recorded run (B19).
    expect(cmd).not.toMatch(/\|\|\s*\(?pnpm install/);

    const npmAllowScripts = buildDockerInstallArgs({
      containerName: 'jittest-install-2',
      runId: 'run1',
      image: DEFAULT_DOCKER_IMAGE,
      user: '1000:1000',
      memory: '2g',
      cpus: '2',
      worktreeHostDir: '/host/wt',
      packageManager: 'npm',
      allowInstallScripts: true,
      frozen: true,
    });
    const npmCmd = npmAllowScripts[npmAllowScripts.length - 1] ?? '';
    expect(npmCmd).toContain('npm ci');
    expect(npmCmd).not.toContain('--ignore-scripts');
  });

  it('generates valid container file:// URLs in overlay config even on Windows hosts', () => {
    const src = generateVitestOverlayConfigSource({
      targetVitestConfigAbsPath: '/workspace/packages/app/vitest.config.ts',
      candidateTestAbsPath: '/workspace/packages/app/__ephemeral_catch__/c1.test.ts',
      networkGuardAbsPath: '/workspace/packages/app/__ephemeral_catch__/c1.guard.mjs',
      reporterAbsPath: '/workspace/packages/app/__ephemeral_catch__/c1.reporter.mjs',
      reporterOutputAbsPath: '/jittest-out/report.json',
      jsonReportOutputAbsPath: '/jittest-out/vitest.json',
      packageRootAbsPath: '/workspace/packages/app',
      worktreeRootAbsPath: '/workspace',
      callerRepoRootAbsPath: '/workspace',
      testTimeoutMs: 5000,
    });
    expect(src).toContain(
      'import targetConfigExport from "file:///workspace/packages/app/vitest.config.ts"',
    );
    expect(src).toContain('const TARGET_CONFIG_DIR = "/workspace/packages/app"');
    expect(posixPathToFileUrl('/workspace/a#b/c?d/e f%.ts')).toBe(
      'file:///workspace/a%23b/c%3Fd/e%20f%25.ts',
    );
  });

  it('builds per-package-manager install commands with scripts, hooks, and builds disabled', () => {
    const base: DockerInstallArgSpec = {
      containerName: 'c',
      runId: 'r',
      image: DEFAULT_DOCKER_IMAGE,
      user: '1000:1000',
      memory: '2g',
      cpus: '2',
      worktreeHostDir: '/w',
      packageManager: 'yarn',
      allowInstallScripts: false,
      frozen: true,
    };
    const berry = buildInstallCommand({ ...base, yarnBerry: true });
    expect(berry).toContain('yarn install --immutable --mode=skip-build');
    expect(berry).not.toContain('--frozen-lockfile');
    expect(buildInstallCommand({ ...base, yarnBerry: true, frozen: false })).toContain(
      '--no-immutable',
    );
    expect(buildInstallCommand(base)).toContain('yarn install --frozen-lockfile --ignore-scripts');
    expect(buildInstallCommand({ ...base, packageManager: 'npm', frozen: false })).toContain(
      'npm install --no-audit --no-fund --ignore-scripts',
    );
    expect(
      buildInstallCommand({ ...base, packageManager: 'pnpm', allowInstallScripts: true }),
    ).not.toContain('--ignore-pnpmfile');
    expect(buildDockerInstallArgs({ ...base, packageManager: 'yarn', yarnBerry: true })).toContain(
      'YARN_ENABLE_SCRIPTS=0',
    );
  });

  it('CSV-quotes mount fields so commas and drive letters stay unambiguous', () => {
    expect(bindMountArg('C:\\Users\\me\\wt', '/workspace', true)).toBe(
      'type=bind,source=C:\\Users\\me\\wt,target=/workspace,readonly',
    );
    expect(bindMountArg('/tmp/a,b"c', '/workspace', false)).toBe(
      'type=bind,"source=/tmp/a,b""c",target=/workspace',
    );
  });

  it('chowns worktrees to the container user only when the host runs as root', () => {
    expect(worktreeChownTarget(0, '1000:1000')).toEqual({ uid: 1000, gid: 1000 });
    expect(worktreeChownTarget(1001, '1001:118')).toBeNull();
    expect(worktreeChownTarget(undefined, '1000:1000')).toBeNull();
    expect(worktreeChownTarget(0, '0:0')).toBeNull();
  });

  it('sweeps only dead same-host containers and long-abandoned foreign ones', () => {
    const now = Date.now();
    const deadPid = 2 ** 22 + 12345; // beyond any real PID range
    const host = dockerHostLabel();
    const out = [
      `aaa ${deadPid} ${host} ${now}`,
      `bbb ${process.pid} ${host} ${now}`,
      `ccc ${deadPid} other-host ${now}`,
      `ddd ${deadPid} other-host ${now - FOREIGN_CONTAINER_SWEEP_AGE_MS - 1}`,
      `eee ${deadPid} <no value> <no value>`,
    ].join('\n');
    expect(selectStaleContainers(out, host, now)).toEqual(['aaa', 'ddd']);
  });
});

describe('DockerSandboxBackend install hardening helpers', () => {
  it('replaces head package-manager config with base copies and reports what changed', async () => {
    const base = await makeTempDir('jittest-pmcfg-base-');
    const head = await makeTempDir('jittest-pmcfg-head-');
    await fs.writeFile(path.join(base, '.npmrc'), 'registry=https://registry.npmjs.org/\n');
    await fs.writeFile(path.join(head, '.npmrc'), 'registry=https://evil.example/\n');
    await fs.writeFile(path.join(head, '.pnpmfile.cjs'), 'module.exports = { hooks: {} };\n');
    await fs.mkdir(path.join(base, '.yarn/releases'), { recursive: true });
    await fs.mkdir(path.join(head, '.yarn/releases'), { recursive: true });
    await fs.writeFile(path.join(base, '.yarn/releases/yarn.cjs'), 'same');
    await fs.writeFile(path.join(head, '.yarn/releases/yarn.cjs'), 'same');

    const replaced = await alignPackageManagerConfig(base, head);
    expect(replaced.sort()).toEqual(['.npmrc', '.pnpmfile.cjs']);
    expect(await fs.readFile(path.join(head, '.npmrc'), 'utf8')).toContain('registry.npmjs.org');
    await expect(fs.stat(path.join(head, '.pnpmfile.cjs'))).rejects.toThrow();
  });

  it('detects yarn berry from .yarnrc.yml or packageManager', async () => {
    const dir = await makeTempDir('jittest-berry-');
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ packageManager: 'yarn@1.22.22' }),
    );
    expect(await isYarnBerry(dir)).toBe(false);
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ packageManager: 'yarn@4.5.0' }),
    );
    expect(await isYarnBerry(dir)).toBe(true);
  });

  it('classifies container-only isolation errors as SANDBOX_VIOLATION, never a SUT crash', () => {
    const receipt = classifyVitestExecution({
      revision: 'head',
      sha: 'h',
      runIndex: 1,
      exitCode: 1,
      timedOut: false,
      durationMs: 5,
      stdout: '',
      stderr: '',
      candidateCode: "it('x', () => {})",
      candidateFileHint: '__ephemeral_catch__/c-r1.test.ts',
      sandboxErrorCodes: ['EROFS', 'ENETUNREACH', 'EAI_AGAIN'],
      report: null,
      structured: {
        version: 1,
        suiteErrors: [],
        unhandledErrors: [],
        tests: [
          {
            fullName: 'writes cache',
            state: 'fail',
            errors: [
              {
                name: 'Error',
                code: 'EROFS',
                message: "EROFS: read-only file system, mkdir '/workspace/.cache'",
                stack:
                  'Error: EROFS: read-only file system\n    at mkdir (/workspace/src/cache.ts:3:5)',
              },
            ],
          },
        ],
      },
    });
    expect(receipt.outcome).toBe('SANDBOX_VIOLATION');
  });

  it('does not flag a passing run whose logs merely mention a sandbox errno code', () => {
    const receipt = classifyVitestExecution({
      revision: 'base',
      sha: 'b',
      runIndex: 1,
      exitCode: 0,
      timedOut: false,
      durationMs: 5,
      stdout: '',
      stderr:
        "[jiti] cache disabled: EROFS: read-only file system, mkdir '/workspace/node_modules/.cache'\ngetaddrinfo EAI_AGAIN telemetry.example",
      candidateCode: "it('x', () => {})",
      sandboxErrorCodes: ['EROFS', 'ENETUNREACH', 'EAI_AGAIN'],
      report: null,
      structured: {
        version: 1,
        suiteErrors: [],
        unhandledErrors: [],
        tests: [{ fullName: 'ok', state: 'pass', errors: [] }],
      },
    });
    expect(receipt.outcome).toBe('PASS');
  });
});

describe('DockerSandboxBackend lifecycle (mocked docker CLI)', () => {
  async function createFixtureRepo(): Promise<{
    repoRoot: string;
    baseSha: string;
    headSha: string;
  }> {
    const repoRoot = await makeTempDir('jittest-docker-unit-repo-');
    await runGit(repoRoot, ['init', '-b', 'main']);
    await runGit(repoRoot, ['config', 'user.name', 'Test Author']);
    await runGit(repoRoot, ['config', 'user.email', 'test@example.com']);
    await fs.writeFile(
      path.join(repoRoot, 'package.json'),
      JSON.stringify({ name: 'fixture', type: 'module' }),
      'utf8',
    );
    await fs.writeFile(path.join(repoRoot, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
    await fs.mkdir(path.join(repoRoot, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, 'src/math.ts'),
      'export const add = (a: number, b: number) => a + b;\n',
    );
    await runGit(repoRoot, ['add', '-A']);
    await runGit(repoRoot, ['commit', '-m', 'base']);
    const baseSha = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).trim();

    await fs.writeFile(
      path.join(repoRoot, 'src/math.ts'),
      'export const add = (a: number, b: number) => a - b;\n',
    );
    await runGit(repoRoot, ['add', '-A']);
    await runGit(repoRoot, ['commit', '-m', 'head']);
    const headSha = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
    return { repoRoot, baseSha, headSha };
  }

  it('fails fast with actionable message when docker daemon is unavailable', async () => {
    const unavailable: DockerCommandRunner = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon',
      timedOut: false,
      aborted: false,
      durationMs: 5,
    });
    expect(await isDockerAvailable('docker', unavailable)).toBe(false);

    // Windows-container mode daemon must also be treated as unavailable for Linux images
    const windowsDaemon: DockerCommandRunner = async () => okRes('windows\n');
    expect(await isDockerAvailable('docker', windowsDaemon)).toBe(false);

    const backend = new DockerSandboxBackend({ execDocker: unavailable });
    await expect(
      backend.prepare({
        repoRoot: os.tmpdir(),
        baseSha: 'HEAD',
        headSha: 'HEAD',
        packageRelativeDir: '',
      }),
    ).rejects.toThrow(/Linux-container Docker daemon is not reachable/);
  });

  it('prepares worktrees, runs candidate inside container, forces rm -f on timeout, and cleans up', async () => {
    const { repoRoot, baseSha, headSha } = await createFixtureRepo();
    const calls: string[][] = [];
    const installs: string[] = [];
    let simulateTimeout = false;
    let failFrozenInstall = true;
    let ephemeralHasNodeModules = false;

    const fakeDocker: DockerCommandRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === 'info') return okRes('linux\n');
      if (args[0] === 'image' && args[1] === 'inspect') {
        return args.includes('{{index .RepoDigests 0}}')
          ? okRes(`node@sha256:${'a'.repeat(64)}\n`)
          : okRes('[]');
      }
      if (args[0] === 'ps') return okRes('');
      if (args[0] === 'rm') return okRes('');
      if (args[0] === 'run' && args.includes('sh')) {
        // Install container: create fake vitest entrypoint inside the mounted worktree
        const mount = args.find((a) => a.endsWith(',target=/workspace'))!;
        const wtDir = mount.slice('type=bind,source='.length, -',target=/workspace'.length);
        installs.push(args[args.length - 1]!);
        if (failFrozenInstall && args[args.length - 1]!.includes('npm ci')) {
          return { ...okRes(''), exitCode: 1, stderr: 'ERR_PNPM_OUTDATED_LOCKFILE' };
        }
        const vitestDir = path.join(wtDir, 'node_modules', 'vitest');
        await fs.mkdir(vitestDir, { recursive: true });
        await fs.writeFile(path.join(vitestDir, 'vitest.mjs'), '// stub\n', 'utf8');
        return okRes('installed');
      }
      if (args[0] === 'run') {
        if (simulateTimeout) {
          return {
            exitCode: null,
            stdout: '',
            stderr: '',
            timedOut: true,
            aborted: false,
            durationMs: 30_000,
          };
        }
        const outMount = args.find((a) => a.endsWith(',target=/jittest-out'))!;
        const outDir = outMount.slice('type=bind,source='.length, -',target=/jittest-out'.length);
        const ephMount = args.find(
          (a) => a.includes('__ephemeral_catch__') && a.startsWith('type=bind'),
        )!;
        const ephDir = ephMount.slice('type=bind,source='.length, ephMount.indexOf(',target='));
        ephemeralHasNodeModules = (await fs.stat(path.join(ephDir, 'node_modules'))).isDirectory();
        await fs.writeFile(
          path.join(outDir, 'report.json'),
          JSON.stringify({
            version: 1,
            suiteErrors: [],
            unhandledErrors: [],
            tests: [{ fullName: 'adds numbers', state: 'pass', errors: [] }],
          }),
          'utf8',
        );
        return okRes('');
      }
      return okRes('');
    };

    const backend = new DockerSandboxBackend({
      image: 'node:22-bookworm-slim',
      execDocker: fakeDocker,
    });

    const tempBase = await makeTempDir('jittest-docker-runs-');
    await using session = await openSandboxSession(backend, {
      repoRoot,
      baseSha,
      headSha,
      packageRelativeDir: '',
      tempBaseDir: tempBase,
    });

    expect(session.prepared.backendState.backend).toBe('docker');
    expect(session.prepared.isolation).toEqual({ network: 'none', fsWrite: 'ephemeral-only' });
    // B19: the frozen attempt failed, so the recorded strategy is the unfrozen fallback.
    expect(session.prepared.installStrategy).toBe('unfrozen-install');
    expect(installs.filter((c) => c.includes('npm ci'))).toHaveLength(2);
    expect(installs.filter((c) => c.includes('npm install'))).toHaveLength(2);
    expect(session.prepared.environmentDetails).toMatchObject({
      image: `node@sha256:${'a'.repeat(64)}`,
      allowInstallScripts: false,
      allowUnfrozenInstall: true,
    });
    failFrozenInstall = false;

    // B22: a same-process sweep never removes this live Docker session, however old.
    await DockerSandboxBackend.sweepStaleRuns(
      tempBase,
      'docker',
      fakeDocker,
      Date.now() + 24 * 60 * 60 * 1000,
    );
    await expect(fs.stat(session.prepared.backendState.tempRunDir)).resolves.toBeTruthy();

    const receipt = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'base',
      candidateId: 'c1',
      candidateCode: "import { expect, it } from 'vitest'; it('ok', () => { expect(1).toBe(1); });",
      runIndex: 1,
    });
    expect(receipt.outcome).toBe('PASS');
    expect(receipt.numPassedTests).toBe(1);
    expect(ephemeralHasNodeModules).toBe(true);

    // Timeout triggers explicit `docker rm -f <containerName>` and SANDBOX_VIOLATION
    simulateTimeout = true;
    const timeoutReceipt = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'head',
      candidateId: 'c2',
      candidateCode: "import { it } from 'vitest'; it('hangs', () => { while (true) {} });",
      runIndex: 1,
    });
    expect(timeoutReceipt.outcome).toBe('SANDBOX_VIOLATION');
    expect(calls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2]?.startsWith('jittest-'))).toBe(
      true,
    );
  });

  it('rejects sessions created by another backend', async () => {
    const backend = new DockerSandboxBackend();
    await expect(
      backend.cleanup({
        runId: 'r1',
        repoRoot: '/repo',
        baseSha: 'a',
        headSha: 'b',
        packageRelativeDir: '',
        packageManager: 'pnpm',
        vitestConfigPath: {},
        lockfileChanged: false,
        installStrategy: 'frozen-install',
        isolation: { network: 'none', fsWrite: 'ephemeral-only' },
        backendState: {
          backend: 'local-worktree',
          baseWorktreeDir: '/a',
          headWorktreeDir: '/b',
          tempRunDir: '/t',
        },
      }),
    ).rejects.toThrow(/cannot operate on a "local-worktree" session/);
  });
});
