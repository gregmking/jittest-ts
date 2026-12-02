import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit } from '@jittest-ts/platform';
import {
  assignMinedSplit,
  classifyMinedCommit,
  mergeMinedCases,
  mineBenchmarkCases,
  nearestPackageDir,
  neutralMinedTitle,
  parseMinedGitLog,
} from './mining.js';

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('mining helpers', () => {
  it('parses numstat log records, including binary files and multi-parent commits', () => {
    const log =
      '\x1eaaa\x1fppp\x1f2026-10-01T00:00:00Z\x1ffix(core): handle x\n\n3\t1\tsrc/a.ts\n-\t-\tlogo.png\n' +
      '\x1ebbb\x1fp1 p2\x1f2026-10-02T00:00:00Z\x1fMerge branch\n';
    const commits = parseMinedGitLog(log);
    expect(commits).toHaveLength(2);
    expect(commits[0]).toMatchObject({
      sha: 'aaa',
      parents: ['ppp'],
      subject: 'fix(core): handle x',
      files: [
        { path: 'src/a.ts', added: 3, deleted: 1 },
        { path: 'logo.png', added: 0, deleted: 0 },
      ],
    });
    expect(commits[1]?.parents).toEqual(['p1', 'p2']);
  });

  it('classifies conventional and plain subjects', () => {
    expect(classifyMinedCommit('fix(router): trailing slash')).toBe('fix');
    expect(classifyMinedCommit('Fixes #12: crash')).toBe('fix');
    expect(classifyMinedCommit('refactor!: split module')).toBe('refactor');
    expect(classifyMinedCommit('perf: faster trie')).toBe('refactor');
    expect(classifyMinedCommit('feat(api): add stream')).toBe('feature');
    expect(classifyMinedCommit('Add support for X')).toBe('feature');
    expect(classifyMinedCommit('chore: deps')).toBe('other');
    expect(classifyMinedCommit('Revert "fix: x"')).toBe('other');
    expect(classifyMinedCommit('v1.2.3')).toBe('other');
  });

  it('finds the deepest owning package', () => {
    const pkgs = new Set(['', 'packages/a', 'packages/a/nested']);
    expect(nearestPackageDir('packages/a/src/x.ts', pkgs)).toBe('packages/a');
    expect(nearestPackageDir('packages/a/nested/src/y.ts', pkgs)).toBe('packages/a/nested');
    expect(nearestPackageDir('src/z.ts', pkgs)).toBe('');
  });

  it('assigns splits deterministically and respects the fraction bounds', () => {
    expect(assignMinedSplit('r', 'abc', 0.5)).toBe(assignMinedSplit('r', 'abc', 0.5));
    expect(assignMinedSplit('r', 'abc', 0)).toBe('dev');
    expect(assignMinedSplit('r', 'abc', 1)).toBe('eval');
  });

  it('builds titles from paths only', () => {
    expect(neutralMinedTitle(['src/a.ts'])).toBe('Update src/a.ts');
    expect(neutralMinedTitle(['packages/a/src/x.ts', 'packages/a/src/sub/y.ts'])).toBe(
      'Update 2 files in packages/a/src',
    );
    expect(neutralMinedTitle(['a.ts', 'src/b.ts'])).toBe('Update 2 source files');
  });
});

async function makeRepo(): Promise<{ dir: string; shas: Record<string, string> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-mine-'));
  dirs.push(dir);
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Test Author']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  const write = async (rel: string, content: string): Promise<void> => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  };
  // --since filters on committer date, which only the environment can set.
  const commit = async (message: string, date: string): Promise<string> => {
    await runGit(dir, ['add', '-A']);
    await execFileAsync('git', ['commit', '-m', message, `--date=${date}`], {
      cwd: dir,
      env: { ...process.env, GIT_COMMITTER_DATE: date },
      windowsHide: true,
    });
    return (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
  };
  const shas: Record<string, string> = {};
  await write('package.json', '{"name":"root","private":true}');
  await write('packages/a/package.json', '{"name":"@x/a"}');
  await write('packages/a/src/a.ts', 'export const a = (n: number) => n + 1;\n');
  await write('packages/b/package.json', '{"name":"@x/b"}');
  await write('packages/b/src/b.ts', 'export const b = (n: number) => n * 2;\n');
  shas.init = await commit('chore: init', '2026-01-01T00:00:00Z');
  await write('packages/a/src/a.ts', 'export const a = (n: number) => n + 2;\n');
  await write('packages/a/src/a.test.ts', 'import { a } from "./a";\n// regression\n');
  shas.fix = await commit('fix(a): off by one', '2026-01-02T00:00:00Z');
  await write('packages/b/src/b.ts', 'export const b = (n: number) => n * 3;\n');
  shas.untested = await commit('fix(b): scale', '2026-01-03T00:00:00Z');
  await write('packages/b/src/b.ts', 'export const b = (n: number): number => n * 3;\n');
  shas.refactor = await commit('refactor(b): annotate', '2026-01-04T00:00:00Z');
  await write('packages/a/src/a.ts', 'export const a = (n: number) => n + 3;\n');
  await write('packages/b/src/b.ts', 'export const b = (n: number) => n * 4;\n');
  shas.wide = await commit('feat: both packages', '2026-01-05T00:00:00Z');
  return { dir, shas };
}

describe('mineBenchmarkCases (temp git repo)', () => {
  it('builds label-blind positives and negatives with ground truth and owning package', async () => {
    const { dir, shas } = await makeRepo();
    const result = await mineBenchmarkCases({
      repoPath: dir,
      repo: { id: 'demo', url: 'https://example.invalid/demo.git' },
      since: '2026-01-02T00:00:00Z',
    });
    const byMethod = Object.fromEntries(result.cases.map((c) => [c.constructionMethod, c]));
    expect(result.cases).toHaveLength(2);
    expect(byMethod.reverted_fix_proxy).toMatchObject({
      id: `demo-${shas.fix!.slice(0, 10)}`,
      baseSha: shas.fix,
      headSha: shas.init,
      packageRelativeDir: 'packages/a',
      label: 'bug_introducing',
      prTitle: 'Update packages/a/src/a.ts',
      groundTruthTestPath: 'packages/a/src/a.test.ts',
      groundTruthTestRef: shas.fix,
    });
    expect(byMethod.clean_refactor).toMatchObject({
      baseSha: shas.untested,
      headSha: shas.refactor,
      label: 'clean_change',
      prTitle: 'Update packages/b/src/b.ts',
    });
    const reasons = Object.fromEntries(result.skipped.map((s) => [s.sha, s.reason]));
    expect(reasons[shas.untested!]).toMatch(/no added test lines/);
    expect(reasons[shas.wide!]).toMatch(/span 2 packages/);
    expect(reasons[shas.init!]).toBeUndefined(); // before --since
  });

  it('reserves fixes as forward negatives and upstream titles reveal the subject', async () => {
    const { dir, shas } = await makeRepo();
    const result = await mineBenchmarkCases({
      repoPath: dir,
      repo: { id: 'demo', url: 'u' },
      since: '2026-01-02T00:00:00Z',
      bugfixNegatives: 2,
      titleMode: 'upstream',
    });
    expect(result.cases.some((c) => c.label === 'bug_introducing')).toBe(false);
    const fixNeg = result.cases.find((c) => c.headSha === shas.fix);
    expect(fixNeg).toMatchObject({
      constructionMethod: 'intentional_bugfix',
      baseSha: shas.init,
      prTitle: 'fix(a): off by one',
    });
  });

  it('merges into a manifest, skipping duplicate commit pairs', async () => {
    const { dir } = await makeRepo();
    const mined = await mineBenchmarkCases({
      repoPath: dir,
      repo: { id: 'demo', url: 'u' },
      since: '2026-01-02T00:00:00Z',
    });
    const first = mergeMinedCases(undefined, mined, 'demo-manifest');
    expect(first.added).toBe(2);
    expect(first.manifest.repos).toEqual([{ id: 'demo', url: 'u' }]);
    const again = mergeMinedCases(first.manifest, mined);
    expect(again.added).toBe(0);
    expect(again.duplicates).toHaveLength(2);
    expect(() => mergeMinedCases(undefined, { ...mined, cases: [] })).toThrow(/No cases mined/);
  });
});
