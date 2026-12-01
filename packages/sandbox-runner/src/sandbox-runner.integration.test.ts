import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PreparedRevisions } from '@jittest-ts/core';
import { LocalWorktreeBackend, verifyCandidate } from './index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '../../..');
const WORKSPACE_NODE_MODULES = path.join(WORKSPACE_ROOT, 'node_modules');

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    windowsHide: true,
  });
  return stdout;
}

async function writeFixture(root: string, relPosix: string, content: string): Promise<void> {
  const full = path.join(root, ...relPosix.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

describe('LocalWorktreeBackend + verifyCandidate (end-to-end Vitest & adversarial controls)', () => {
  let repoDir: string;
  let baseSha: string;
  let headSha: string;
  let backend: LocalWorktreeBackend;
  let prepared: PreparedRevisions;
  let flakeCounterFile: string;

  beforeAll(async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-sandbox-e2e-'));
    flakeCounterFile = path.join(os.tmpdir(), `jittest-flake-counter-${Date.now()}.txt`);

    await runGit(repoDir, ['init', '-b', 'main']);
    await runGit(repoDir, ['config', 'user.name', 'Test Author']);
    await runGit(repoDir, ['config', 'user.email', 'test@example.com']);

    await writeFixture(repoDir, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    await writeFixture(
      repoDir,
      'package.json',
      JSON.stringify({ name: 'fixture-sut', type: 'module' }, null, 2),
    );
    await writeFixture(
      repoDir,
      'vitest.config.ts',
      "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n",
    );
    await writeFixture(
      repoDir,
      'src/pricing.ts',
      [
        'export interface DiscountPolicy { percent: number; maxCents?: number; }',
        '',
        'export function applyDiscount(amountCents: number, policy: DiscountPolicy): number {',
        '  const discount = Math.round((amountCents * policy.percent) / 100);',
        '  const capped = policy.maxCents !== undefined ? Math.min(discount, policy.maxCents) : discount;',
        '  return Math.max(0, amountCents - capped);',
        '}',
        '',
        'export function normalizeLabel(label: string | null): string {',
        '  if (label === null) return "";',
        '  return label.trim().toLowerCase();',
        '}',
      ].join('\n'),
    );

    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'chore: base pricing']);
    baseSha = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    // Head commit introduces:
    // 1. Subtle falsy-zero bug in applyDiscount (maxCents: 0 ignored)
    // 2. Uncaught TypeError crash in normalizeLabel when label === null
    // 3. Newly added symbol formatCents (does not exist on base)
    await writeFixture(
      repoDir,
      'src/pricing.ts',
      [
        'export interface DiscountPolicy { percent: number; maxCents?: number; }',
        '',
        'export function applyDiscount(amountCents: number, policy: DiscountPolicy): number {',
        '  const discount = Math.round((amountCents * policy.percent) / 100);',
        '  const capped = policy.maxCents ? Math.min(discount, policy.maxCents) : discount;',
        '  return Math.max(0, amountCents - capped);',
        '}',
        '',
        'export function normalizeLabel(label: string | null): string {',
        '  return (label as string).trim().toLowerCase();',
        '}',
        '',
        'export function formatCents(cents: number): string {',
        '  return `$${(cents / 100).toFixed(2)}`;',
        '}',
      ].join('\n'),
    );

    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'refactor: simplify pricing helpers']);
    headSha = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    // Link workspace node_modules into the fixture repo so LocalWorktreeBackend exercises fast linking
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(WORKSPACE_NODE_MODULES, path.join(repoDir, 'node_modules'), linkType);

    backend = new LocalWorktreeBackend();
    prepared = await backend.prepare({
      repoRoot: repoDir,
      baseSha,
      headSha,
      packageRelativeDir: '',
    });
  }, 30_000);

  afterAll(async () => {
    if (backend && prepared) {
      await backend.cleanup(prepared);
    }
    await fs.rm(flakeCounterFile, { force: true }).catch(() => undefined);
    if (repoDir) {
      // Unlink our fixture symlink first before removing repoDir
      await fs.unlink(path.join(repoDir, 'node_modules')).catch(() => undefined);
      await fs.rm(repoDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('verifies a genuine assertion weak catch with 3/3 determinism', async () => {
    const receipt = await verifyCandidate({
      backend,
      prepared,
      candidateId: 'catch-zero-cap',
      confirmationRuns: 2,
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { applyDiscount } from '../src/pricing.js';",
        "it('honors maxCents === 0', () => {",
        '  expect(applyDiscount(1000, { percent: 50, maxCents: 0 })).toBe(1000);',
        '});',
      ].join('\n'),
    });

    expect(receipt.verdict).toBe('VERIFIED_WEAK_CATCH');
    expect(receipt.determinism.runsPerRevision).toBe(3);
    expect(receipt.determinism.baseConsistent).toBe(true);
    expect(receipt.determinism.headConsistent).toBe(true);
    expect(receipt.headRuns[0]?.outcome).toBe('ASSERTION_FAILURE');
  }, 60_000);

  it('classifies a non-catching test as NO_CATCH and skips confirmation runs', async () => {
    const receipt = await verifyCandidate({
      backend,
      prepared,
      candidateId: 'no-catch-positive-cap',
      confirmationRuns: 2,
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { applyDiscount } from '../src/pricing.js';",
        "it('honors positive maxCents', () => {",
        '  expect(applyDiscount(1000, { percent: 50, maxCents: 200 })).toBe(800);',
        '});',
      ].join('\n'),
    });

    expect(receipt.verdict).toBe('NO_CATCH');
    expect(receipt.baseRuns).toHaveLength(1);
    expect(receipt.headRuns).toHaveLength(1);
  }, 30_000);

  it('Adversarial Control #1: classifies missing symbol on base as INVALID_CANDIDATE and short-circuits head', async () => {
    const receipt = await verifyCandidate({
      backend,
      prepared,
      candidateId: 'ctrl-missing-symbol',
      confirmationRuns: 1,
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { formatCents } from '../src/pricing.js';",
        "it('calls head-only export', () => {",
        "  expect(formatCents(500)).toBe('$5.00');",
        '});',
      ].join('\n'),
    });

    expect(receipt.verdict).toBe('INVALID_CANDIDATE');
    expect(receipt.baseRuns[0]?.outcome).toBe('COLLECTION_OR_SETUP_ERROR');
    expect(receipt.headRuns).toHaveLength(0);
  }, 30_000);

  it('Adversarial Control #2: classifies bug inside candidate test body as INVALID_CANDIDATE (not SUT_RUNTIME_CRASH)', async () => {
    const receipt = await verifyCandidate({
      backend,
      prepared,
      candidateId: 'ctrl-test-body-bug',
      confirmationRuns: 1,
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { applyDiscount } from '../src/pricing.js';",
        "it('throws inside test file on head behavior', () => {",
        '  const res = applyDiscount(1000, { percent: 50, maxCents: 0 });',
        '  if (res !== 1000) {',
        '    (null as unknown as { crashInTest(): void }).crashInTest();',
        '  }',
        '  expect(res).toBe(1000);',
        '});',
      ].join('\n'),
    });

    expect(receipt.verdict).toBe('INVALID_CANDIDATE');
    expect(receipt.baseRuns[0]?.outcome).toBe('PASS');
    expect(receipt.headRuns[0]?.outcome).toBe('COLLECTION_OR_SETUP_ERROR');
  }, 30_000);

  it('Adversarial Control #3: classifies real uncaught SUT crash on head as SUT_RUNTIME_CRASH -> VERIFIED_WEAK_CATCH', async () => {
    const receipt = await verifyCandidate({
      backend,
      prepared,
      candidateId: 'ctrl-sut-crash',
      confirmationRuns: 1,
      candidateCode: [
        "import { expect, it } from 'vitest';",
        "import { normalizeLabel } from '../src/pricing.js';",
        "it('handles null label without crashing', () => {",
        "  expect(normalizeLabel(null)).toBe('');",
        '});',
      ].join('\n'),
    });

    expect(receipt.verdict).toBe('VERIFIED_WEAK_CATCH');
    expect(receipt.headRuns[0]?.outcome).toBe('SUT_RUNTIME_CRASH');
    expect(receipt.headRuns[0]?.errors[0]?.topUserFrame?.isInsideCandidateTest).toBe(false);
  }, 45_000);

  it('Adversarial Control #4: detects flaky head execution across confirmation runs as FLAKY', async () => {
    await fs.writeFile(flakeCounterFile, '0', 'utf8');
    const escapedCounter = JSON.stringify(flakeCounterFile);

    const receipt = await verifyCandidate({
      backend,
      prepared,
      candidateId: 'ctrl-flaky',
      confirmationRuns: 2,
      candidateCode: [
        "import fs from 'node:fs';",
        "import { expect, it } from 'vitest';",
        "import { applyDiscount } from '../src/pricing.js';",
        "it('flips outcome on second head run', () => {",
        '  const res = applyDiscount(1000, { percent: 50, maxCents: 0 });',
        '  if (res !== 1000) {',
        `    const n = Number(fs.readFileSync(${escapedCounter}, 'utf8')) + 1;`,
        `    fs.writeFileSync(${escapedCounter}, String(n), 'utf8');`,
        '    if (n === 1) expect(res).toBe(1000);',
        '  }',
        '  expect(true).toBe(true);',
        '});',
      ].join('\n'),
    });

    expect(receipt.verdict).toBe('FLAKY');
    expect(receipt.determinism.headConsistent).toBe(false);
  }, 45_000);

  it('Adversarial Control #5: blocks outbound fetch, raw http sockets, hard infinite-loop timeouts, and scrubs secrets', async () => {
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-never-leak';
    try {
      // 5a. Verify outbound fetch is blocked with SANDBOX_VIOLATION
      const netReceipt = await verifyCandidate({
        backend,
        prepared,
        candidateId: 'ctrl-outbound-net',
        confirmationRuns: 0,
        candidateCode: [
          "import { expect, it } from 'vitest';",
          "it('attempts outbound network fetch', async () => {",
          "  const res = await fetch('https://example.com');",
          '  expect(res.ok).toBe(true);',
          '});',
        ].join('\n'),
      });
      expect(netReceipt.verdict).toBe('SANDBOX_VIOLATION');
      expect(netReceipt.baseRuns[0]?.outcome).toBe('SANDBOX_VIOLATION');
      expect(netReceipt.headRuns).toHaveLength(0);

      // 5b. Verify raw node:http socket connection is blocked with SANDBOX_VIOLATION
      const httpReceipt = await verifyCandidate({
        backend,
        prepared,
        candidateId: 'ctrl-outbound-http',
        confirmationRuns: 0,
        candidateCode: [
          "import http from 'node:http';",
          "import { it } from 'vitest';",
          "it('attempts outbound http.get', async () => {",
          '  await new Promise((resolve, reject) => {',
          "    const req = http.get('http://example.com', resolve);",
          '    req.on("error", reject);',
          '  });',
          '});',
        ].join('\n'),
      });
      expect(httpReceipt.verdict).toBe('SANDBOX_VIOLATION');
      expect(httpReceipt.baseRuns[0]?.outcome).toBe('SANDBOX_VIOLATION');

      // 5c. Verify infinite loop is terminated by outer process-tree timeout
      const timeoutReceipt = await verifyCandidate({
        backend,
        prepared,
        candidateId: 'ctrl-infinite-loop',
        confirmationRuns: 0,
        testTimeoutMs: 10_000,
        processTimeoutMs: 2_500,
        candidateCode: [
          "import { it } from 'vitest';",
          "it('loops forever', () => {",
          '  while (true) {}',
          '});',
        ].join('\n'),
      });
      expect(timeoutReceipt.verdict).toBe('SANDBOX_VIOLATION');
      expect(timeoutReceipt.baseRuns[0]?.timedOut).toBe(true);

      // 5d. Verify secret env vars are scrubbed inside child Vitest process
      const envReceipt = await verifyCandidate({
        backend,
        prepared,
        candidateId: 'ctrl-env-scrub',
        confirmationRuns: 0,
        candidateCode: [
          "import { expect, it } from 'vitest';",
          "it('cannot read ANTHROPIC_API_KEY from env', () => {",
          '  expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();',
          '});',
        ].join('\n'),
      });
      expect(envReceipt.verdict).toBe('NO_CATCH');
      expect(envReceipt.baseRuns[0]?.outcome).toBe('PASS');
    } finally {
      if (prevKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = prevKey;
      }
    }
  }, 60_000);

  it('tears down temporary worktrees cleanly without mutating caller repo or node_modules', async () => {
    const localBackend = new LocalWorktreeBackend();
    const ephemeralPrepared = await localBackend.prepare({
      repoRoot: repoDir,
      baseSha,
      headSha,
      packageRelativeDir: '',
    });

    const listDuring = await runGit(repoDir, ['worktree', 'list', '--porcelain']);
    expect(listDuring).toContain(ephemeralPrepared.runId);

    await localBackend.cleanup(ephemeralPrepared);

    const listAfter = await runGit(repoDir, ['worktree', 'list', '--porcelain']);
    expect(listAfter).not.toContain(ephemeralPrepared.runId);

    // Caller's vitest binary inside node_modules must still exist untouched
    await expect(
      fs.stat(path.join(WORKSPACE_NODE_MODULES, 'vitest', 'vitest.mjs')),
    ).resolves.toBeDefined();
  }, 30_000);
});
