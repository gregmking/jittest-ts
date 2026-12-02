import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSandboxSession } from '@jittest-ts/core';
import { runGit } from '@jittest-ts/platform';
import {
  DEFAULT_DOCKER_IMAGE,
  DockerSandboxBackend,
  buildDockerInstallArgs,
  buildDockerRunArgs,
  isDockerAvailable,
  type DockerCommandResult,
  type DockerCommandRunner,
} from './docker-backend.js';
import { generateVitestOverlayConfigSource } from './overlay-config.js';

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
    expect(args).toContain('/host/wt:/workspace:ro');
    expect(args).toContain('/host/ephemeral:/workspace/pkg/__ephemeral_catch__:rw');
    expect(args).toContain('/host/out:/jittest-out:rw');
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
      allowUnfrozen: false,
      cacheVolume: 'jittest-cache',
    });
    expect(safeArgs).toContain('--cap-drop=ALL');
    expect(safeArgs).toContain('--security-opt=no-new-privileges:true');
    expect(safeArgs).toContain('jittest-cache:/jittest-cache:rw');
    const cmd = safeArgs[safeArgs.length - 1] ?? '';
    expect(cmd).toContain('--ignore-scripts');
    expect(cmd).toContain('--frozen-lockfile');
    expect(cmd).not.toContain('--no-frozen-lockfile');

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
      allowUnfrozen: false,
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
    let simulateTimeout = false;

    const fakeDocker: DockerCommandRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === 'info') return okRes('linux\n');
      if (args[0] === 'image' && args[1] === 'inspect') return okRes('[]');
      if (args[0] === 'ps') return okRes('');
      if (args[0] === 'rm') return okRes('');
      if (args[0] === 'run' && args.includes('sh')) {
        // Install container: create fake vitest entrypoint inside the mounted worktree
        const mountIdx = args.findIndex((a) => a.endsWith(':/workspace:rw'));
        const wtDir = args[mountIdx]!.slice(0, -':/workspace:rw'.length);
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
        const outIdx = args.findIndex((a) => a.endsWith(':/jittest-out:rw'));
        const outDir = args[outIdx]!.slice(0, -':/jittest-out:rw'.length);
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

    const receipt = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'base',
      candidateId: 'c1',
      candidateCode: "import { expect, it } from 'vitest'; it('ok', () => { expect(1).toBe(1); });",
      runIndex: 1,
    });
    expect(receipt.outcome).toBe('PASS');
    expect(receipt.numPassedTests).toBe(1);
    expect(
      calls.some(
        (c) =>
          c[0] === 'run' &&
          c.includes('/workspace/node_modules/.vite-temp:rw,nosuid,nodev,mode=1777,size=64m'),
      ),
    ).toBe(true);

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
