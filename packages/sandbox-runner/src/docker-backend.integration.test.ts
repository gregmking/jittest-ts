import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSandboxSession } from '@jittest-ts/core';
import { runGit } from '@jittest-ts/platform';
import { DockerSandboxBackend, isDockerAvailable } from './docker-backend.js';
import { verifyCandidate } from './verifier.js';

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
  }, 180_000);
});
