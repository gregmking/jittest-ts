import { describe, expect, it } from 'vitest';
import { classifyFileCategory, isLockfilePath, parseUnifiedDiff } from './diff-parser.js';

describe('classifyFileCategory & isLockfilePath', () => {
  it('classifies TypeScript source, test, declaration, config, and other files accurately', () => {
    expect(classifyFileCategory('packages/core/src/runner.ts')).toBe('source');
    expect(classifyFileCategory('src/ui/App.tsx')).toBe('source');
    expect(classifyFileCategory('src/types.d.ts')).toBe('other');
    expect(classifyFileCategory('packages/core/src/runner.test.ts')).toBe('test');
    expect(classifyFileCategory('packages/core/__tests__/foo.ts')).toBe('test');
    expect(classifyFileCategory('tests/integration/bar.ts')).toBe('test');
    expect(classifyFileCategory('packages/core/package.json')).toBe('config');
    expect(classifyFileCategory('tsconfig.base.json')).toBe('config');
    expect(classifyFileCategory('vitest.config.mts')).toBe('config');
    expect(classifyFileCategory('pnpm-lock.yaml')).toBe('config');
    expect(classifyFileCategory('README.md')).toBe('other');
  });

  it('detects lockfiles at root or nested paths', () => {
    expect(isLockfilePath('pnpm-lock.yaml')).toBe(true);
    expect(isLockfilePath('package-lock.json')).toBe(true);
    expect(isLockfilePath('yarn.lock')).toBe(true);
    expect(isLockfilePath('sub/package-lock.json')).toBe(true);
    expect(isLockfilePath('package.json')).toBe(false);
  });
});

describe('parseUnifiedDiff', () => {
  it('parses modified, added, deleted, and renamed files with omitted counts and no-newline markers', () => {
    const rawDiff = [
      'diff --git a/src/calc.ts b/src/calc.ts',
      'index 1111111..2222222 100644',
      '--- a/src/calc.ts',
      '+++ b/src/calc.ts',
      '@@ -5 +5,2 @@ export function add(a: number, b: number) {',
      '-  return a + b;',
      '+  if (Number.isNaN(a)) return 0;',
      '+  return a + b;',
      '\\ No newline at end of file',
      '@@ -12,0 +14,2 @@',
      '+// trailing helper',
      '+export const ZERO = 0;',
      'diff --git a/src/newFile.ts b/src/newFile.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/newFile.ts',
      '@@ -0,0 +1,2 @@',
      '+export const created = true;',
      '+export const version = 1;',
      'diff --git a/src/oldFile.ts b/src/oldFile.ts',
      'deleted file mode 100644',
      '--- a/src/oldFile.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-export const removed = true;',
      '-export const old = 1;',
      'diff --git a/src/before.ts b/src/after.ts',
      'similarity index 90%',
      'rename from src/before.ts',
      'rename to src/after.ts',
      '--- a/src/before.ts',
      '+++ b/src/after.ts',
      '@@ -2 +2 @@',
      '-export const x = 1;',
      '+export const x = 2;',
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    expect(files).toHaveLength(4);

    const calc = files[0]!;
    expect(calc.path).toBe('src/calc.ts');
    expect(calc.status).toBe('modified');
    expect(calc.category).toBe('source');
    expect(calc.hunks).toHaveLength(2);
    expect(calc.hunks[0]).toEqual({
      oldStart: 5,
      oldCount: 1,
      newStart: 5,
      newCount: 2,
      removedLines: ['  return a + b;'],
      addedLines: ['  if (Number.isNaN(a)) return 0;', '  return a + b;'],
    });
    expect(calc.hunks[1]).toEqual({
      oldStart: 12,
      oldCount: 0,
      newStart: 14,
      newCount: 2,
      removedLines: [],
      addedLines: ['// trailing helper', 'export const ZERO = 0;'],
    });

    const added = files[1]!;
    expect(added.status).toBe('added');
    expect(added.path).toBe('src/newFile.ts');

    const deleted = files[2]!;
    expect(deleted.status).toBe('deleted');
    expect(deleted.path).toBe('src/oldFile.ts');

    const renamed = files[3]!;
    expect(renamed.status).toBe('renamed');
    expect(renamed.previousPath).toBe('src/before.ts');
    expect(renamed.path).toBe('src/after.ts');
  });

  it('handles quoted paths containing spaces', () => {
    const rawDiff = [
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe('src/my file.ts');
  });
});
