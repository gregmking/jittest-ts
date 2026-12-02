import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { openSandboxSession } from '@jittest-ts/core';
import { runGit } from '@jittest-ts/platform';
import { DockerSandboxBackend, isDockerAvailable } from './docker-backend.js';
import { verifyCandidate } from './verifier.js';

const execFileAsync = promisify(execFile);
const dockerReady = await isDockerAvailable();
// CI sets JITTEST_REQUIRE_DOCKER=1 on Linux legs so a broken daemon fails loudly instead of skipping.
if (!dockerReady && process.env.JITTEST_REQUIRE_DOCKER === '1') {
  throw new Error('JITTEST_REQUIRE_DOCKER=1 but no Linux-container Docker daemon is reachable.');
}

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

describe.skipIf(!dockerReady)('DockerSandboxBackend (real container integration)', () => {
  it('verifies a genuine weak catch and blocks network + workspace writes inside Docker', async () => {
    const repoRoot = await makeTempDir('jittest-docker-int-');
    await runGit(repoRoot, ['init', '-b', 'main']);
    await runGit(repoRoot, ['config', 'user.name', 'Test Author']);
    await runGit(repoRoot, ['config', 'user.email', 'test@example.com']);

    await fs.writeFile(
      path.join(repoRoot, 'package.json'),
      JSON.stringify(
        {
          name: 'docker-fixture',
          type: 'module',
          devDependencies: { vitest: '^3.2.4' },
        },
        null,
        2,
      ),
      'utf8',
    );
    await fs.mkdir(path.join(repoRoot, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, 'src', 'calc.ts'),
      'export function clamp(n: number, min: number, max: number): number { return Math.min(max, Math.max(min, n)); }\n',
      'utf8',
    );
    await runGit(repoRoot, ['add', '-A']);
    await runGit(repoRoot, ['commit', '-m', 'base']);
    const baseSha = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).trim();

    // Introduce regression on head
    await fs.writeFile(
      path.join(repoRoot, 'src', 'calc.ts'),
      'export function clamp(n: number, _min: number, max: number): number { return Math.min(max, n); }\n',
      'utf8',
    );
    await runGit(repoRoot, ['add', '-A']);
    await runGit(repoRoot, ['commit', '-m', 'head']);
    const headSha = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).trim();

    const backend = new DockerSandboxBackend({
      image: process.env.JITTEST_TEST_DOCKER_IMAGE ?? 'node:22-bookworm-slim',
    });

    await using session = await openSandboxSession(backend, {
      repoRoot,
      baseSha,
      headSha,
      packageRelativeDir: '',
      allowUnfrozenInstall: true,
    });

    // 1. Genuine weak catch inside container
    const catchReceipt = await verifyCandidate({
      backend: session.backend,
      prepared: session.prepared,
      candidateId: 'docker-catch',
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { clamp } from '../src/calc.js';",
        "it('enforces lower bound', () => { expect(clamp(-5, 0, 10)).toBe(0); });",
      ].join('\n'),
      confirmationRuns: 1,
    });
    expect(catchReceipt.backend).toBe('docker');
    expect(catchReceipt.verdict, JSON.stringify(catchReceipt, null, 2)).toBe('VERIFIED_WEAK_CATCH');
    expect(catchReceipt.environment?.isolation).toEqual({
      network: 'none',
      fsWrite: 'ephemeral-only',
    });

    // 2. Writing to read-only /workspace must fail with EROFS inside container
    const roReceipt = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'base',
      candidateId: 'docker-ro-check',
      candidateCode: [
        "import fs from 'node:fs';",
        "import { expect, it } from 'vitest';",
        "it('cannot write to read-only workspace', () => {",
        '  let code: string | undefined;',
        "  try { fs.writeFileSync('/workspace/pwn.txt', 'x'); } catch (e) { code = (e as { code?: string }).code; }",
        "  expect(['EROFS', 'EACCES', 'EPERM']).toContain(code);",
        '});',
      ].join('\n'),
      runIndex: 1,
    });
    expect(roReceipt.outcome).toBe('PASS');

    // 3. Outbound network is blocked at both kernel (--network=none) and worker guard levels
    const netReceipt = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'base',
      candidateId: 'docker-net-check',
      candidateCode: [
        "import { it } from 'vitest';",
        "it('blocks outbound fetch', async () => { await fetch('https://example.com'); });",
      ].join('\n'),
      runIndex: 1,
    });
    expect(netReceipt.outcome).toBe('SANDBOX_VIOLATION');

    // 4. Receipts pin the image actually used (S11).
    expect(catchReceipt.environment?.image).toMatch(/node/);

    // 5. An uncaught EROFS from a workspace write is a sandbox refusal, never a head "crash" (B20).
    const erofsReceipt = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'head',
      candidateId: 'docker-erofs',
      candidateCode: [
        "import fs from 'node:fs';",
        "import { it } from 'vitest';",
        "it('writes into the workspace', () => { fs.mkdirSync('/workspace/.cache-x'); });",
      ].join('\n'),
      runIndex: 1,
    });
    expect(erofsReceipt.outcome).toBe('SANDBOX_VIOLATION');

    // 6. The host home directory is not visible inside the container.
    const hostHome = os.homedir();
    const homeReceipt = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'base',
      candidateId: 'docker-home',
      candidateCode: [
        "import fs from 'node:fs';",
        "import os from 'node:os';",
        "import { expect, it } from 'vitest';",
        "it('cannot see the host home directory', () => {",
        `  expect(fs.existsSync(${JSON.stringify(hostHome)})).toBe(false);`,
        "  expect(os.homedir()).toBe('/tmp');",
        '});',
      ].join('\n'),
      runIndex: 1,
    });
    expect(homeReceipt.outcome).toBe('PASS');

    // 7. A forced timeout leaves zero containers behind for this run.
    const hang = await session.backend.runCandidate({
      prepared: session.prepared,
      revision: 'base',
      candidateId: 'docker-hang',
      candidateCode: "import { it } from 'vitest'; it('hangs', () => { for (;;) {} });",
      runIndex: 1,
      processTimeoutMs: 8_000,
    });
    expect(hang.outcome).toBe('SANDBOX_VIOLATION');
    const { stdout } = await execFileAsync('docker', [
      'ps',
      '-aq',
      '--filter',
      `label=jittest.runId=${session.prepared.runId}`,
    ]);
    expect(stdout.trim()).toBe('');
  }, 240_000);
});
