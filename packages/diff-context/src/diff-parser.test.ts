import { describe, expect, it } from 'vitest';
import {
  classifyFileCategory,
  isLockfilePath,
  parseUnifiedDiff,
  unquoteGitPath,
} from './diff-parser.js';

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

  it('handles unquoted paths with spaces as git actually emits them (TAB-terminated headers)', () => {
    const rawDiff = [
      'diff --git a/src/my file.ts b/src/my file.ts',
      'index 1111111..2222222 100644',
      '--- a/src/my file.ts\t',
      '+++ b/src/my file.ts\t',
      '@@ -1 +1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      'diff --git a/src/my file.ts b/src/your file.ts',
      'similarity index 89%',
      'rename from src/my file.ts',
      'rename to src/your file.ts',
      '--- a/src/my file.ts\t',
      '+++ b/src/your file.ts\t',
      '@@ -1,0 +2 @@',
      '+export const b = 1;',
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    expect(files.map((f) => f.path)).toEqual(['src/my file.ts', 'src/your file.ts']);
    expect(files[0]!.category).toBe('source');
    expect(files[1]!.previousPath).toBe('src/my file.ts');
  });

  it('decodes C-quoted octal UTF-8, tab, and quote escapes', () => {
    expect(unquoteGitPath('"src/caf\\303\\251.ts"')).toBe('src/café.ts');
    expect(unquoteGitPath('"a/tab\\there.ts"')).toBe('a/tab\there.ts');
    expect(unquoteGitPath('"a/q\\"x\\\\y.ts"')).toBe('a/q"x\\y.ts');
    expect(unquoteGitPath('plain.ts')).toBe('plain.ts');

    const rawDiff = [
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      '@@ -1 +1 @@',
      '-export const b = 1;',
      '+export const b = 2;',
    ].join('\n');
    expect(parseUnifiedDiff(rawDiff)[0]!.path).toBe('src/café.ts');
  });

  it('falls back to the diff --git header for mode-only changes and keeps hunk lines starting with ---', () => {
    const rawDiff = [
      'diff --git a/scripts/run me.ts b/scripts/run me.ts',
      'old mode 100644',
      'new mode 100755',
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -3 +3 @@',
      '--- a comment line that starts with dashes',
      '+++ replacement starting with pluses',
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    expect(files.map((f) => f.path)).toEqual(['scripts/run me.ts', 'src/a.ts']);
    expect(files[1]!.hunks[0]!.removedLines).toEqual(['-- a comment line that starts with dashes']);
    expect(files[1]!.hunks[0]!.addedLines).toEqual(['++ replacement starting with pluses']);
  });
});
