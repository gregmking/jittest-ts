import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSandboxSession, type SandboxSession } from '@jittest-ts/core';
import { runGit } from '@jittest-ts/platform';
import { LocalWorktreeBackend, verifyCandidate } from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_NODE_MODULES = path.resolve(__dirname, '../../../node_modules');

async function writeFixture(root: string, relPosix: string, content: string): Promise<void> {
  const full = path.join(root, ...relPosix.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

const SUT_BASE = 'export function double(n: number): number {\n  return n * 2;\n}\n';
const SUT_HEAD =
  'export function double(n: number): number {\n  return n * 2 + (n === 3 ? 1 : 0);\n}\n';

async function createFixtureRepo(vitestConfig: string): Promise<{
  repoDir: string;
  baseSha: string;
  headSha: string;
}> {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-hardening-'));
  await runGit(repoDir, ['init', '-b', 'main']);
  await runGit(repoDir, ['config', 'user.name', 'Test Author']);
  await runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  await writeFixture(repoDir, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
  await writeFixture(
    repoDir,
    'package.json',
    JSON.stringify({ name: 'hardening-sut', type: 'module' }),
  );
  await writeFixture(repoDir, 'vitest.config.ts', vitestConfig);
  await writeFixture(repoDir, 'src/math.ts', SUT_BASE);
  await runGit(repoDir, ['add', '-A']);
  await runGit(repoDir, ['commit', '-m', 'base']);
  const baseSha = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();
  await writeFixture(repoDir, 'src/math.ts', SUT_HEAD);
  await runGit(repoDir, ['add', '-A']);
  await runGit(repoDir, ['commit', '-m', 'head']);
  const headSha = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(WORKSPACE_NODE_MODULES, path.join(repoDir, 'node_modules'), linkType);
  return { repoDir, baseSha, headSha };
}

async function removeFixtureRepo(repoDir: string | undefined): Promise<void> {
  if (!repoDir) return;
  await fs.unlink(path.join(repoDir, 'node_modules')).catch(() => undefined);
  await fs.rm(repoDir, { recursive: true, force: true }).catch(() => undefined);
}

describe('sandbox hardening: target config cannot weaken determinism', () => {
  let repoDir: string | undefined;
  let session: SandboxSession | undefined;
  let counterFile: string;

  beforeAll(async () => {
    counterFile = path.join(os.tmpdir(), `jittest-retry-counter-${Date.now()}.txt`);
    // The target config asks for retries and enables coverage + projects: all must be neutralized.
    const fixture = await createFixtureRepo(
      [
        "import { defineConfig } from 'vitest/config';",
        'export default defineConfig({',
        '  test: {',
        '    retry: 3,',
        "    coverage: { enabled: true, provider: 'v8', thresholds: { lines: 100 } },",
        "    projects: [{ extends: true, test: { name: 'unit', root: '.', environment: 'node' } }],",
        '  },',
        '});',
      ].join('\n'),
    );
    repoDir = fixture.repoDir;
    session = await openSandboxSession(new LocalWorktreeBackend(), {
      repoRoot: fixture.repoDir,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      packageRelativeDir: '',
    });
  }, 60_000);

  afterAll(async () => {
    await session?.[Symbol.asyncDispose]();
    await fs.rm(counterFile, { force: true }).catch(() => undefined);
    await removeFixtureRepo(repoDir);
  });

  it('forces retry: 0 so a fail-then-pass head test is FLAKY rather than silently retried', async () => {
    await fs.writeFile(counterFile, '0', 'utf8');
    const counter = JSON.stringify(counterFile);
    const receipt = await verifyCandidate({
      backend: session!.backend,
      prepared: session!.prepared,
      candidateId: 'retry-masking',
      confirmationRuns: 2,
      candidateCode: [
        "import fs from 'node:fs';",
        "import { expect, it } from 'vitest';",
        "import { double } from '../src/math.js';",
        "it('doubles 3', () => {",
        '  if (double(3) !== 6) {',
        `    const n = Number(fs.readFileSync(${counter}, 'utf8')) + 1;`,
        `    fs.writeFileSync(${counter}, String(n), 'utf8');`,
        '    if (n === 1) expect(double(3)).toBe(6);',
        '  }',
        '});',
      ].join('\n'),
    });
    expect(receipt.headRuns[0]?.outcome).toBe('ASSERTION_FAILURE');
    expect(receipt.verdict).toBe('FLAKY');
    expect(receipt.environment?.installStrategy).toBe('linked-node-modules');
  }, 60_000);

  it('classifies a test-body error whose message mimics an assertion as INVALID_CANDIDATE', async () => {
    const receipt = await verifyCandidate({
      backend: session!.backend,
      prepared: session!.prepared,
      candidateId: 'assertion-lookalike',
      confirmationRuns: 0,
      candidateCode: [
        "import { it } from 'vitest';",
        "import { double } from '../src/math.js';",
        "it('throws a look-alike error from the test body', () => {",
        "  if (double(3) !== 6) throw new TypeError('expected value to be a string');",
        '});',
      ].join('\n'),
    });
    expect(receipt.baseRuns[0]?.outcome).toBe('PASS');
    expect(receipt.headRuns[0]?.outcome).toBe('COLLECTION_OR_SETUP_ERROR');
    expect(receipt.verdict).toBe('INVALID_CANDIDATE');
  }, 60_000);

  it('blocks DNS resolution of external hosts', async () => {
    const receipt = await verifyCandidate({
      backend: session!.backend,
      prepared: session!.prepared,
      candidateId: 'dns-exfil',
      confirmationRuns: 0,
      candidateCode: [
        "import dns from 'node:dns';",
        "import { it } from 'vitest';",
        "it('resolves an external host', async () => {",
        "  await dns.promises.lookup('example.com');",
        '});',
      ].join('\n'),
    });
    expect(receipt.verdict).toBe('SANDBOX_VIOLATION');
    expect(JSON.stringify(receipt.baseRuns[0]?.errors)).toMatch(/dns|ERR_SANDBOX_NET_BLOCKED/);
  }, 60_000);
});

describe('sandbox hardening: ephemeral-only filesystem isolation (opt-in)', () => {
  let repoDir: string | undefined;
  let session: SandboxSession | undefined;

  beforeAll(async () => {
    const fixture = await createFixtureRepo(
      "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
    );
    repoDir = fixture.repoDir;
    session = await openSandboxSession(new LocalWorktreeBackend(), {
      repoRoot: fixture.repoDir,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      packageRelativeDir: '',
      isolation: { fsWrite: 'ephemeral-only' },
    });
  }, 60_000);

  afterAll(async () => {
    await session?.[Symbol.asyncDispose]();
    await removeFixtureRepo(repoDir);
  });

  it('still runs ordinary candidates and allows writes to the per-run temp dir', async () => {
    const receipt = await verifyCandidate({
      backend: session!.backend,
      prepared: session!.prepared,
      candidateId: 'strict-ok',
      confirmationRuns: 0,
      candidateCode: [
        "import fs from 'node:fs';",
        "import os from 'node:os';",
        "import path from 'node:path';",
        "import { expect, it } from 'vitest';",
        "import { double } from '../src/math.js';",
        "it('doubles 3', () => {",
        "  fs.writeFileSync(path.join(os.tmpdir(), 'scratch.txt'), 'ok');",
        '  expect(double(3)).toBe(6);',
        '});',
      ].join('\n'),
    });
    expect(receipt.baseRuns[0]?.outcome).toBe('PASS');
    expect(receipt.verdict).toBe('VERIFIED_WEAK_CATCH');
    expect(receipt.environment?.isolation.fsWrite).toBe('ephemeral-only');
  }, 60_000);

  it('turns writes outside the ephemeral directory into SANDBOX_VIOLATION', async () => {
    const receipt = await verifyCandidate({
      backend: session!.backend,
      prepared: session!.prepared,
      candidateId: 'strict-escape',
      confirmationRuns: 0,
      candidateCode: [
        "import fs from 'node:fs';",
        "import { it } from 'vitest';",
        "it('writes into the package root', () => {",
        "  fs.writeFileSync(new URL('../escaped.txt', import.meta.url), 'nope');",
        '});',
      ].join('\n'),
    });
    expect(receipt.verdict).toBe('SANDBOX_VIOLATION');
    expect(JSON.stringify(receipt.baseRuns[0]?.errors)).toMatch(
      /ERR_ACCESS_DENIED|Access to this API has been restricted/,
    );
  }, 60_000);
});

describe('LocalWorktreeBackend.sweepStaleRuns', () => {
  it('removes abandoned run directories owned by dead processes and keeps fresh ones', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-sweep-'));
    try {
      const stale = path.join(tempBase, 'run-1-stale');
      const fresh = path.join(tempBase, 'run-2-fresh');
      const unrelated = path.join(tempBase, 'keep-me');
      const unowned = path.join(tempBase, 'run-3-not-ours');
      const reusedPid = path.join(tempBase, 'run-4-reused-pid');
      for (const dir of [stale, fresh, unrelated, unowned, reusedPid]) {
        await fs.mkdir(dir, { recursive: true });
      }
      // Old, but has no owner.json: never deleted (may not belong to jittest-ts).
      await fs.utimes(unowned, new Date(0), new Date(0));
      // Owned by this PID but not an active run of this process (PID reuse): stale.
      await fs.writeFile(
        path.join(reusedPid, 'owner.json'),
        JSON.stringify({ pid: process.pid, createdAt: 0, repoRoot: path.join(tempBase, 'gone') }),
      );
      const deadPid = 2_147_483_000;
      await fs.writeFile(
        path.join(stale, 'owner.json'),
        JSON.stringify({ pid: deadPid, createdAt: 0, repoRoot: path.join(tempBase, 'gone') }),
      );
      await fs.writeFile(
        path.join(fresh, 'owner.json'),
        JSON.stringify({ pid: deadPid, createdAt: Date.now(), repoRoot: tempBase }),
      );

      const removed = await LocalWorktreeBackend.sweepStaleRuns(tempBase);
      expect(removed.sort()).toEqual([stale, reusedPid].sort());
      expect((await fs.readdir(tempBase)).sort()).toEqual([
        'keep-me',
        'run-2-fresh',
        'run-3-not-ours',
      ]);
    } finally {
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  });

  it('never sweeps a live session owned by this process, however old', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-sweep-live-'));
    const fixture = await createFixtureRepo(
      "import { defineConfig } from 'vitest/config';\nexport default defineConfig({});\n",
    );
    const backend = new LocalWorktreeBackend();
    try {
      const prepared = await backend.prepare({
        repoRoot: fixture.repoDir,
        baseSha: fixture.baseSha,
        headSha: fixture.headSha,
        packageRelativeDir: '',
        tempBaseDir: tempBase,
      });
      const runDir = path.join(tempBase, prepared.runId);
      const ownerFile = path.join(runDir, 'owner.json');
      const owner = JSON.parse(await fs.readFile(ownerFile, 'utf8')) as Record<string, unknown>;
      await fs.writeFile(ownerFile, JSON.stringify({ ...owner, createdAt: 0 }));

      expect(await LocalWorktreeBackend.sweepStaleRuns(tempBase)).toEqual([]);
      await backend.cleanup(prepared);
    } finally {
      await removeFixtureRepo(fixture.repoDir);
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  }, 60_000);
});
