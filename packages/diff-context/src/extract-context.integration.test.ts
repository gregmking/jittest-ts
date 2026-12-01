import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractDiffContext, runGit } from './index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-diff-ctx-'));
  tempDirs.push(dir);
  return dir;
}

async function writeFixtureFile(root: string, relPosix: string, content: string): Promise<void> {
  const full = path.join(root, ...relPosix.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

async function initTempGitRepo(): Promise<string> {
  const dir = await makeTempDir();
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Test Author']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('extractDiffContext (integration on real git repo)', () => {
  it('extracts owning package, modified/added/removed symbols, signature deltas, referenced types, and related tests', async () => {
    const repo = await initTempGitRepo();

    await writeFixtureFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    await writeFixtureFile(
      repo,
      'packages/billing/package.json',
      JSON.stringify({ name: '@acme/billing', type: 'module' }, null, 2),
    );
    await writeFixtureFile(
      repo,
      'packages/billing/tsconfig.json',
      JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext' } }),
    );
    await writeFixtureFile(repo, 'packages/billing/vitest.config.ts', 'export default {};\n');
    await writeFixtureFile(
      repo,
      'packages/billing/src/types.ts',
      ['export interface DiscountPolicy {', '  percent: number;', '  maxCents?: number;', '}'].join(
        '\n',
      ),
    );
    await writeFixtureFile(
      repo,
      'packages/billing/src/pricing.ts',
      [
        "import type { DiscountPolicy } from './types.js';",
        '',
        'export function applyDiscount(amountCents: number, policy: DiscountPolicy): number {',
        '  const discount = Math.round((amountCents * policy.percent) / 100);',
        '  const capped = policy.maxCents !== undefined ? Math.min(discount, policy.maxCents) : discount;',
        '  return Math.max(0, amountCents - capped);',
        '}',
        '',
        'export class Ledger {',
        '  private total = 0;',
        '  addEntry(cents: number): number {',
        '    this.total += cents;',
        '    return this.total;',
        '  }',
        '}',
        '',
        'export function legacyRound(n: number): number {',
        '  return Math.floor(n);',
        '}',
      ].join('\n'),
    );
    await writeFixtureFile(
      repo,
      'packages/billing/src/pricing.test.ts',
      [
        "import { describe, expect, it } from 'vitest';",
        "import { applyDiscount } from './pricing.js';",
        '',
        "describe('applyDiscount', () => {",
        "  it('caps discount', () => {",
        '    expect(applyDiscount(1000, { percent: 50, maxCents: 200 })).toBe(800);',
        '  });',
        '});',
      ].join('\n'),
    );

    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'chore: base billing package']);
    const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    // Introduce a behavioral bug in applyDiscount (same signature), change Ledger.addEntry signature,
    // remove legacyRound, and add formatCents.
    await writeFixtureFile(
      repo,
      'packages/billing/src/pricing.ts',
      [
        "import type { DiscountPolicy } from './types.js';",
        '',
        'export function applyDiscount(amountCents: number, policy: DiscountPolicy): number {',
        '  const discount = Math.round((amountCents * policy.percent) / 100);',
        '  const capped = policy.maxCents ? Math.min(discount, policy.maxCents) : discount;',
        '  return Math.max(0, amountCents - capped);',
        '}',
        '',
        'export class Ledger {',
        '  private total = 0;',
        '  addEntry(cents: number, memo?: string): number {',
        '    void memo;',
        '    this.total += cents;',
        '    return this.total;',
        '  }',
        '}',
        '',
        'export function formatCents(cents: number): string {',
        '  return `$${(cents / 100).toFixed(2)}`;',
        '}',
      ].join('\n'),
    );

    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'refactor(billing): simplify cap check and add memo']);
    const headSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    // Add an untracked dirty file to ensure extraction never mutates or depends on clean working tree
    await writeFixtureFile(repo, 'UNTRACKED_NOTE.txt', 'keep me untouched');

    const bundle = await extractDiffContext({
      repoRoot: repo,
      baseRef: baseSha,
      headRef: headSha,
      prTitle: 'Simplify cap check',
    });

    expect(bundle.baseSha).toBe(baseSha);
    expect(bundle.headSha).toBe(headSha);
    expect(bundle.lockfileChanged).toBe(false);
    expect(bundle.changeMetadata?.commitMessages).toEqual([
      'refactor(billing): simplify cap check and add memo',
    ]);
    expect(bundle.changeMetadata?.prTitle).toBe('Simplify cap check');

    // Owning package discovery
    expect(bundle.owningPackages).toHaveLength(1);
    expect(bundle.owningPackages[0]).toMatchObject({
      name: '@acme/billing',
      relativeRootDir: 'packages/billing',
      packageManager: 'pnpm',
      tsconfigPath: 'packages/billing/tsconfig.json',
      vitestConfigPath: 'packages/billing/vitest.config.ts',
    });

    // Changed symbols
    const byName = new Map(bundle.changedSymbols.map((s) => [s.qualifiedName, s]));
    expect(byName.has('Ledger')).toBe(false); // Prefer member Ledger.addEntry over enclosing class

    const applyDiscount = byName.get('applyDiscount');
    expect(applyDiscount).toBeDefined();
    expect(applyDiscount?.status).toBe('modified');
    expect(applyDiscount?.exported).toBe(true);
    expect(applyDiscount?.signatureChanged).toBe(false);
    expect(applyDiscount?.eligibleForCatchingTest).toBe(true);

    const addEntry = byName.get('Ledger.addEntry');
    expect(addEntry).toBeDefined();
    expect(addEntry?.kind).toBe('method');
    expect(addEntry?.status).toBe('modified');
    expect(addEntry?.signatureChanged).toBe(true);
    expect(addEntry?.eligibleForCatchingTest).toBe(true);

    const formatCents = byName.get('formatCents');
    expect(formatCents).toBeDefined();
    expect(formatCents?.status).toBe('added');
    expect(formatCents?.eligibleForCatchingTest).toBe(false);
    expect(formatCents?.baseRange).toBeUndefined();

    const legacyRound = byName.get('legacyRound');
    expect(legacyRound).toBeDefined();
    expect(legacyRound?.status).toBe('removed');
    expect(legacyRound?.eligibleForCatchingTest).toBe(false);
    expect(legacyRound?.headRange).toBeUndefined();

    // Cross-file referenced type extraction (DiscountPolicy from ./types.ts)
    expect(bundle.referencedTypes.some((t) => t.name === 'DiscountPolicy')).toBe(true);
    const discountPolicy = bundle.referencedTypes.find((t) => t.name === 'DiscountPolicy')!;
    expect(discountPolicy.filePath).toBe('packages/billing/src/types.ts');
    expect(discountPolicy.declarationText).toContain('maxCents?: number;');

    // Related test discovery
    expect(bundle.relatedTestFiles).toHaveLength(1);
    expect(bundle.relatedTestFiles[0]?.filePath).toBe('packages/billing/src/pricing.test.ts');
    expect(bundle.relatedTestFiles[0]?.importsTargetModule).toBe(true);

    // Working tree remained untouched
    const status = await runGit(repo, ['status', '--short']);
    expect(status.trim()).toBe('?? UNTRACKED_NOTE.txt');
  });

  it('resolves imported types hermetically from historical commits even after files are deleted on the current working tree', async () => {
    const repo = await initTempGitRepo();

    await writeFixtureFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    await writeFixtureFile(
      repo,
      'package.json',
      JSON.stringify({ name: 'hist-repo', type: 'module' }),
    );
    await writeFixtureFile(
      repo,
      'src/model.ts',
      'export interface UserToken {\n  sub: string;\n  exp: number;\n}\n',
    );
    await writeFixtureFile(
      repo,
      'src/auth.ts',
      [
        "import type { UserToken } from './model.js';",
        'export function isExpired(token: UserToken, nowSec: number): boolean {',
        '  return token.exp <= nowSec;',
        '}',
      ].join('\n'),
    );

    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'feat: initial auth']);
    const c1 = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    // Commit 2 introduces an off-by-one bug and bumps lockfile
    await writeFixtureFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\nimporters: {}\n');
    await writeFixtureFile(
      repo,
      'src/auth.ts',
      [
        "import type { UserToken } from './model.js';",
        'export function isExpired(token: UserToken, nowSec: number): boolean {',
        '  return token.exp < nowSec;',
        '}',
      ].join('\n'),
    );
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'refactor: adjust expiry boundary']);
    const c2 = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    // Commit 3 deletes src/model.ts completely from the current working tree
    await fs.rm(path.join(repo, 'src', 'model.ts'));
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'chore: remove model.ts in later refactor']);

    // Extract historical diff (c1..c2) while working tree no longer has src/model.ts
    const bundle = await extractDiffContext({
      repoRoot: repo,
      baseRef: c1,
      headRef: c2,
    });

    expect(bundle.lockfileChanged).toBe(true);
    expect(bundle.changedSymbols).toHaveLength(1);
    expect(bundle.changedSymbols[0]?.qualifiedName).toBe('isExpired');
    expect(bundle.changedSymbols[0]?.eligibleForCatchingTest).toBe(true);
    expect(bundle.changedSymbols[0]?.signatureChanged).toBe(false);
    expect(bundle.changedSymbols[0]?.baseSourceExcerpt).toContain('return token.exp <= nowSec;');
    expect(bundle.referencedTypes.some((t) => t.name === 'UserToken')).toBe(true);
    expect(bundle.referencedTypes[0]?.declarationText).toContain('exp: number;');
  });

  it('resolves extensionless Vite/Bundler cross-file return types and populates baseSourceExcerpt', async () => {
    const repo = await initTempGitRepo();

    await writeFixtureFile(
      repo,
      'package.json',
      JSON.stringify({ name: 'bundler-repo', type: 'module' }),
    );
    await writeFixtureFile(
      repo,
      'src/errors.ts',
      "export interface HeaderRejection {\n  kind: 'reject';\n  cell: string;\n  code: number;\n}\n",
    );
    await writeFixtureFile(
      repo,
      'src/validate.ts',
      [
        "import type { HeaderRejection } from './errors';",
        'export function checkHeader(val: unknown): HeaderRejection | undefined {',
        "  if (typeof val === 'object') return { kind: 'reject', cell: 'mismatch', code: -32020 };",
        '  return undefined;',
        '}',
      ].join('\n'),
    );
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'feat: initial header check']);
    const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    await writeFixtureFile(
      repo,
      'src/validate.ts',
      [
        "import type { HeaderRejection } from './errors';",
        'export function checkHeader(val: unknown): HeaderRejection | undefined {',
        '  return undefined;',
        '}',
      ].join('\n'),
    );
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'refactor: simplify checkHeader']);
    const headSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    const bundle = await extractDiffContext({ repoRoot: repo, baseRef: baseSha, headRef: headSha });
    expect(bundle.referencedTypes.some((t) => t.name === 'HeaderRejection')).toBe(true);
    expect(bundle.changedSymbols[0]?.baseSourceExcerpt).toContain("cell: 'mismatch'");
  });

  it('honors tsconfig path aliases from the revision and handles spaced and non-ASCII filenames', async () => {
    const repo = await initTempGitRepo();

    await writeFixtureFile(
      repo,
      'package.json',
      JSON.stringify({ name: 'alias-repo', type: 'module' }),
    );
    await writeFixtureFile(
      repo,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          baseUrl: '.',
          paths: { '@lib/*': ['src/lib/*'] },
        },
      }),
    );
    await writeFixtureFile(
      repo,
      'src/lib/money.ts',
      'export interface Money {\n  cents: number;\n  currency: string;\n}\n',
    );
    await writeFixtureFile(
      repo,
      'src/price list.ts',
      [
        "import type { Money } from '@lib/money';",
        'export function total(items: Money[]): Money {',
        "  return { cents: items.reduce((a, m) => a + m.cents, 0), currency: 'USD' };",
        '}',
      ].join('\n'),
    );
    await writeFixtureFile(repo, 'src/café.ts', 'export const greet = (n: string) => `hi ${n}`;\n');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'feat: initial']);
    const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    await writeFixtureFile(
      repo,
      'src/price list.ts',
      [
        "import type { Money } from '@lib/money';",
        'export function total(items: Money[]): Money {',
        "  return { cents: items.reduce((a, m) => a + m.cents, 1), currency: 'USD' };",
        '}',
      ].join('\n'),
    );
    await writeFixtureFile(
      repo,
      'src/café.ts',
      'export const greet = (n: string) => `hey ${n}`;\n',
    );
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'fix: totals']);
    const headSha = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();

    const bundle = await extractDiffContext({ repoRoot: repo, baseRef: baseSha, headRef: headSha });
    expect(bundle.changedFiles.map((f) => f.path).sort()).toEqual([
      'src/café.ts',
      'src/price list.ts',
    ]);
    const total = bundle.changedSymbols.find((s) => s.qualifiedName === 'total');
    expect(total?.signatureChanged).toBe(false);
    expect(total?.baseSignature).toContain('Money');
    expect(bundle.referencedTypes.some((t) => t.name === 'Money')).toBe(true);
    expect(bundle.changedSymbols.some((s) => s.qualifiedName === 'greet')).toBe(true);
  });
});
