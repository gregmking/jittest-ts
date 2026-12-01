import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cliVersion,
  createLlmClientFromSpec,
  inferCandidatePackage,
  loadJittestConfig,
  readGitHubPullRequestEvent,
  runCli,
  runPrVerificationPipeline,
  splitBudget,
} from './index.js';
import { extractDiffContext } from '@jittest-ts/diff-context';
import { MockLlmClient } from '@jittest-ts/llm';
import { runGit } from '@jittest-ts/platform';

function capture() {
  const out = { stdout: '', stderr: '' };
  return {
    out,
    io: {
      stdout: (s: string) => {
        out.stdout += s;
      },
      stderr: (s: string) => {
        out.stderr += s;
      },
    },
  };
}

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-cli-unit-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const d of tempDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

describe('cli surface', () => {
  it('prints version and per-command help', async () => {
    const v = capture();
    expect(await runCli(['--version'], v.io)).toBe(0);
    expect(v.out.stdout.trim()).toBe(cliVersion());
    expect(cliVersion()).toMatch(/^\d+\.\d+\.\d+/);

    const h = capture();
    expect(await runCli(['run', '--help'], h.io)).toBe(0);
    expect(h.out.stdout).toContain('--github-event');
    expect(h.out.stdout).toContain('--replay');
    expect(h.out.stdout).not.toContain('filter-candidate');
  });

  it('reports usage errors without stack traces', async () => {
    const c = capture();
    expect(
      await runCli(['run', '--base', 'HEAD', '--head', 'HEAD', '--max-candidates', '0'], c.io),
    ).toBe(1);
    expect(c.out.stderr).toContain('invalid --max-candidates "0"');

    const r = capture();
    expect(
      await runCli(
        ['run', '--base', 'HEAD', '--head', 'HEAD', '--record', 'x', '--replay', 'y'],
        r.io,
      ),
    ).toBe(1);
    expect(r.out.stderr).toContain('mutually exclusive');
  });

  it('splits candidate budgets across packages', () => {
    expect(splitBudget(6, 1)).toEqual([6]);
    expect(splitBudget(5, 2)).toEqual([3, 2]);
    expect(splitBudget(1, 3)).toEqual([1, 1, 1]);
  });

  it('builds provider clients from the provider table', () => {
    const or = createLlmClientFromSpec('openrouter:deepseek/r1', { OPENROUTER_API_KEY: 'k' });
    expect(or.client.provider).toBe('openrouter');
    expect(
      createLlmClientFromSpec('openrouter:deepseek/r1', {
        OPENROUTER_API_KEY: 'k',
        OPENROUTER_REASONING_EFFORT: 'none',
      }).client.provider,
    ).toBe('openrouter');
    expect(
      createLlmClientFromSpec('openrouter:deepseek/r1', {
        OPENROUTER_API_KEY: 'k',
        OPENROUTER_REASONING_MAX_TOKENS: '1500',
      }).client.provider,
    ).toBe('openrouter');
    expect(() => createLlmClientFromSpec('nope:model', {})).toThrow(/Supported providers: openai/);
    expect(createLlmClientFromSpec('gemini:g', { GOOGLE_API_KEY: 'k' }).provider).toBe('gemini');
  });
});

describe('config file and GitHub event inputs', () => {
  it('loads jittest.config.json from the base revision, never the PR working tree', async () => {
    const dir = await tempDir();
    await runGit(dir, ['init', '-b', 'main']);
    await runGit(dir, ['config', 'user.name', 'Test Author']);
    await runGit(dir, ['config', 'user.email', 'test@example.com']);
    await fs.writeFile(path.join(dir, 'README.md'), 'x');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'no config yet']);
    expect((await loadJittestConfig(dir, undefined, 'HEAD')).config).toEqual({});

    await fs.writeFile(
      path.join(dir, 'jittest.config.json'),
      JSON.stringify({
        maxCandidates: 4,
        strictFs: true,
        rubfake: { disabledRules: ['RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT'] },
      }),
    );
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'trusted config']);

    // A PR edits the config in its checkout to relax verification: it must be ignored.
    await fs.writeFile(
      path.join(dir, 'jittest.config.json'),
      JSON.stringify({ maxCandidates: 1, strictFs: false, surfaceThreshold: 1 }),
    );
    const loaded = await loadJittestConfig(dir, undefined, 'HEAD');
    expect(loaded.config.maxCandidates).toBe(4);
    expect(loaded.config.strictFs).toBe(true);
    expect(loaded.source).toBe('HEAD:jittest.config.json');
    expect((await loadJittestConfig(dir, undefined, undefined)).config).toEqual({});

    const bad = path.join(dir, 'bad.json');
    await fs.writeFile(bad, JSON.stringify({ maxCandidates: 0, apiKey: 'sk-secret' }));
    await expect(loadJittestConfig(dir, bad, 'HEAD')).rejects.toThrow(
      /maxCandidates.*apiKey|Unrecognized key/s,
    );
  });

  it('reads PR metadata from a GitHub pull_request event payload', async () => {
    const dir = await tempDir();
    const eventPath = path.join(dir, 'event.json');
    await fs.writeFile(
      eventPath,
      JSON.stringify({
        pull_request: { title: 'Fix', body: null, base: { sha: 'abc' }, head: { sha: 'def' } },
      }),
    );
    expect(await readGitHubPullRequestEvent(eventPath)).toEqual({
      title: 'Fix',
      baseSha: 'abc',
      headSha: 'def',
    });

    await fs.writeFile(eventPath, JSON.stringify({ push: {} }));
    await expect(readGitHubPullRequestEvent(eventPath)).rejects.toThrow(/not a pull_request event/);
  });
});

describe('multi-package behavior (review nits)', () => {
  async function makeTwoPackageRepo(): Promise<{ dir: string; base: string; head: string }> {
    const dir = await tempDir();
    await runGit(dir, ['init', '-b', 'main']);
    await runGit(dir, ['config', 'user.name', 'Test Author']);
    await runGit(dir, ['config', 'user.email', 'test@example.com']);
    const write = async (rel: string, content: string): Promise<void> => {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), content);
    };
    await write('package.json', JSON.stringify({ name: 'root', private: true }));
    await write('packages/a/package.json', JSON.stringify({ name: '@x/a' }));
    await write('packages/b/package.json', JSON.stringify({ name: '@x/b' }));
    await write('packages/a/src/a.ts', 'export const a = (n: number) => n + 1;\n');
    await write('packages/b/src/b.ts', 'export const b = (n: number) => n * 2;\n');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    const base = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
    await write('packages/a/src/a.ts', 'export const a = (n: number) => n + 2;\n');
    await write('packages/b/src/b.ts', 'export const b = (n: number) => n * 3;\n');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'head']);
    const head = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
    return { dir, base, head };
  }

  it('infers the candidate package from its imports and rejects ambiguity', async () => {
    const { dir, base, head } = await makeTwoPackageRepo();
    const bundle = await extractDiffContext({ repoRoot: dir, baseRef: base, headRef: head });
    expect(bundle.owningPackages.map((p) => p.relativeRootDir)).toEqual([
      'packages/a',
      'packages/b',
    ]);

    expect(
      inferCandidatePackage(bundle, "import { b } from '../src/b.js';\nit('x', () => {});"),
    ).toBe('packages/b');
    expect(inferCandidatePackage(bundle, "import { a } from '@x/a';\nit('x', () => {});")).toBe(
      'packages/a',
    );
    expect(() => inferCandidatePackage(bundle, "import { it } from 'vitest';")).toThrow(
      /Pass --package/,
    );
  });

  it('keeps other packages running when one package fails generation, and fails only if all do', async () => {
    const { dir, base, head } = await makeTwoPackageRepo();
    const failB = new MockLlmClient((req) => {
      if (req.userPrompt.includes('packages/b/src/b.ts => import'))
        throw new Error('HTTP 400 prompt too large');
      return JSON.stringify({ candidates: [] });
    });
    const report = await runPrVerificationPipeline({
      repoRoot: dir,
      baseRef: base,
      headRef: head,
      generatorClient: failB,
      judges: [],
    });
    expect(report.telemetry.targetPackages).toEqual(['packages/a', 'packages/b']);
    expect(report.telemetry.packageErrors).toEqual([
      { packageRelativeDir: 'packages/b', message: 'HTTP 400 prompt too large' },
    ]);

    const failAll = new MockLlmClient(() => {
      throw new Error('provider down');
    });
    await expect(
      runPrVerificationPipeline({
        repoRoot: dir,
        baseRef: base,
        headRef: head,
        generatorClient: failAll,
        judges: [],
      }),
    ).rejects.toThrow(/provider down/);
  });
});

describe('benchmark CLI subcommands', () => {
  it('validates manifests and rejects unknown benchmark subcommands', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-cli-bench-'));
    try {
      const manifestPath = path.join(dir, 'manifest.json');
      await fs.writeFile(
        manifestPath,
        JSON.stringify({
          schemaVersion: '1.0',
          name: 'cli-bench',
          repos: [{ id: 'demo', url: 'https://example.com/demo.git' }],
          cases: [
            {
              id: 'c1',
              repoId: 'demo',
              baseSha: 'aaaa111',
              headSha: 'bbbb222',
              label: 'bug_introducing',
              constructionMethod: 'true_historical_bug',
              split: 'dev',
              prTitle: 'refactor: simplify foo',
            },
            {
              id: 'c2',
              repoId: 'demo',
              baseSha: 'cccc333',
              headSha: 'dddd444',
              label: 'clean_change',
              constructionMethod: 'clean_refactor',
              split: 'eval',
              prTitle: 'refactor: clean bar',
            },
          ],
        }),
        'utf8',
      );

      let out = '';
      let err = '';
      const io = {
        stdout: (s: string) => {
          out += s;
        },
        stderr: (s: string) => {
          err += s;
        },
      };

      expect(
        await runCli(['benchmark', 'validate', '--manifest', manifestPath, '--json'], io),
      ).toBe(0);
      const parsed = JSON.parse(out) as { valid: boolean; summary: { totalCases: number } };
      expect(parsed.valid).toBe(true);
      expect(parsed.summary.totalCases).toBe(2);

      expect(await runCli(['benchmark', 'bogus'], io)).toBe(1);
      expect(err).toContain('Unknown benchmark subcommand');
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
