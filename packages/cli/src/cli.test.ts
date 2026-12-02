import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VIEWER_CSP_HEADER,
  appendGitHubStepSummary,
  cliVersion,
  createLlmClientFromSpec,
  inferCandidatePackage,
  isAllowedViewerHost,
  isOwnStickyComment,
  loadJittestConfig,
  parseOpenRouterProviders,
  readGitHubPullRequestEvent,
  resolveModelClients,
  resolveSandboxSettings,
  runCli,
  runPrVerificationPipeline,
  splitBudget,
  startReceiptViewerServer,
  upsertGitHubPrComment,
} from './index.js';
import { REPORT_SCHEMA_VERSION, type PrVerificationReport } from '@jittest-ts/core';
import { STICKY_COMMENT_MARKER } from '@jittest-ts/report';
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

function makeMinimalReport(): PrVerificationReport {
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    provenance: {
      toolVersion: '0.2.0',
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      config: {},
      llm: {
        generator: { provider: 'mock', model: 'mock-v1' },
        judges: [],
        judgeIsGenerator: false,
      },
      replay: true,
    },
    repoRoot: '/repo',
    baseSha: 'aaaa1111aaaa1111',
    headSha: 'bbbb2222bbbb2222',
    diffContext: {
      schemaVersion: '1.0',
      repoRoot: '/repo',
      baseSha: 'aaaa1111aaaa1111',
      headSha: 'bbbb2222bbbb2222',
      extractedAt: '2026-12-01T00:00:00.000Z',
      owningPackages: [],
      changedFiles: [],
      changedSymbols: [],
      referencedTypes: [],
      relatedTestFiles: [],
      lockfileChanged: false,
    },
    candidates: [],
    receipts: [],
    rubFakeVerdicts: [],
    assessments: [],
    surfacedCatches: [],
    telemetry: {
      totalDurationMs: 42,
      inputTokens: 0,
      outputTokens: 0,
      funnel: {
        generated: 0,
        repairedOnBase: 0,
        verifiedWeakCatches: 0,
        survivedRubFake: 0,
        assessed: 0,
        surfaced: 0,
      },
    },
    completedAt: '2026-12-01T00:00:01.000Z',
  };
}

describe('Phase 5: GitHub comments, report re-rendering, and local receipt viewer', () => {
  it('upserts sticky PR comments (creates when absent, patches in place when marker exists)', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const comments: {
      id: number;
      body: string;
      html_url: string;
      user: { login: string; type: string };
    }[] = [
      // A contributor pasting the marker must never be mistaken for the bot's comment (B25).
      {
        id: 5,
        body: `${STICKY_COMMENT_MARKER} spoof`,
        html_url: 'https://github.com/o/r/pull/7#issuecomment-5',
        user: { login: 'mallory', type: 'User' },
      },
    ];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, ...(bodyStr !== undefined ? { body: bodyStr } : {}) });

      if (method === 'GET' && url.endsWith('/user')) {
        return new Response('Resource not accessible by integration', { status: 403 });
      }
      if (method === 'GET') {
        // Two pages: the bot's comment (once created) lives on page 2.
        const page2 = url.includes('page=2');
        const pageItems = page2 ? comments.slice(1) : comments.slice(0, 1);
        const headers = page2
          ? {}
          : {
              link: '<https://api.github.com/repos/org/repo/issues/7/comments?per_page=100&page=2>; rel="next"',
            };
        return new Response(JSON.stringify(pageItems), { status: 200, headers });
      }
      if (method === 'POST') {
        const parsed = JSON.parse(bodyStr ?? '{}') as { body: string };
        const created = {
          id: 101,
          body: parsed.body,
          html_url: 'https://github.com/o/r/pull/7#issuecomment-101',
          user: { login: 'github-actions[bot]', type: 'Bot' },
        };
        comments.push(created);
        return new Response(JSON.stringify(created), { status: 201 });
      }
      if (method === 'PATCH') {
        const parsed = JSON.parse(bodyStr ?? '{}') as { body: string };
        const target = comments.find((c) => url.endsWith(`/comments/${c.id}`))!;
        target.body = parsed.body;
        return new Response(JSON.stringify(target), { status: 200 });
      }
      return new Response('err', { status: 500 });
    };

    const first = await upsertGitHubPrComment({
      repository: 'org/repo',
      prNumber: 7,
      body: '## first run',
      token: 'ghs_test',
      mode: 'sticky',
      fetchImpl: mockFetch,
    });
    expect(first.action).toBe('created');
    expect(first.commentId).toBe(101);
    expect(comments[1]?.body).toContain(STICKY_COMMENT_MARKER);

    const second = await upsertGitHubPrComment({
      repository: 'org/repo',
      prNumber: 7,
      body: '## updated run',
      token: 'ghs_test',
      mode: 'sticky',
      fetchImpl: mockFetch,
    });
    expect(second.action).toBe('updated');
    expect(second.commentId).toBe(101);
    expect(comments).toHaveLength(2);
    expect(comments[1]?.body).toContain('## updated run');
    expect(comments[0]?.body).toBe(`${STICKY_COMMENT_MARKER} spoof`);
    expect(calls.some((c) => c.method === 'GET' && c.url.includes('page=2'))).toBe(true);

    // Identity rules: PAT/user tokens match their own login; unknown identity accepts bots only.
    const marked = (login: string, type: string) => ({
      id: 1,
      body: `${STICKY_COMMENT_MARKER} x`,
      user: { login, type },
    });
    expect(isOwnStickyComment(marked('me', 'User'), 'me')).toBe(true);
    expect(isOwnStickyComment(marked('mallory', 'User'), 'me')).toBe(false);
    expect(isOwnStickyComment(marked('my-app[bot]', 'Bot'), undefined)).toBe(true);
    expect(isOwnStickyComment(marked('mallory', 'User'), undefined)).toBe(false);

    const skipped = await upsertGitHubPrComment({
      repository: 'org/repo',
      prNumber: 7,
      body: 'ignored',
      token: 'ghs_test',
      mode: 'none',
      fetchImpl: mockFetch,
    });
    expect(skipped.action).toBe('skipped');

    // Another bot's marked comment is never preferred over ours, and an uneditable one (403)
    // falls through to ours instead of creating a duplicate on every run.
    const botThread = [
      {
        id: 50,
        body: `${STICKY_COMMENT_MARKER} quoted`,
        user: { login: 'renovate[bot]', type: 'Bot' },
      },
      {
        id: 60,
        body: `${STICKY_COMMENT_MARKER} ours`,
        user: { login: 'github-actions[bot]', type: 'Bot' },
      },
    ];
    const patched: number[] = [];
    const botFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/user')) return new Response('', { status: 403 });
      if (method === 'GET') return new Response(JSON.stringify(botThread), { status: 200 });
      if (method === 'PATCH') {
        const id = Number(url.split('/').pop());
        patched.push(id);
        return id === 60
          ? new Response(JSON.stringify({ id, html_url: 'u' }), { status: 200 })
          : new Response('forbidden', { status: 403 });
      }
      return new Response(JSON.stringify({ id: 99 }), { status: 201 });
    };
    const viaBots = await upsertGitHubPrComment({
      repository: 'org/repo',
      prNumber: 7,
      body: 'x',
      token: 't',
      fetchImpl: botFetch,
    });
    expect(viaBots).toMatchObject({ action: 'updated', commentId: 60 });
    expect(patched).toEqual([60]);
    botThread.pop();
    const onlyForeign = await upsertGitHubPrComment({
      repository: 'org/repo',
      prNumber: 7,
      body: 'x',
      token: 't',
      fetchImpl: botFetch,
    });
    expect(onlyForeign.action).toBe('created');
    expect(patched).toEqual([60, 50]);

    const dir = await tempDir();
    const summaryFile = path.join(dir, 'summary.md');
    await appendGitHubStepSummary(summaryFile, '## summary line');
    expect(await fs.readFile(summaryFile, 'utf8')).toContain('## summary line');
  });

  it('re-renders saved PrVerificationReport JSON via `jittest-ts report` in markdown and html', async () => {
    const dir = await tempDir();
    const reportPath = path.join(dir, 'report.json');
    const htmlOut = path.join(dir, 'report.html');
    await fs.writeFile(reportPath, JSON.stringify(makeMinimalReport()), 'utf8');

    const c1 = capture();
    expect(await runCli(['report', reportPath, '--sticky-marker'], c1.io)).toBe(0);
    expect(c1.out.stdout).toContain(STICKY_COMMENT_MARKER);
    expect(c1.out.stdout).toContain('## jittest-ts: no regressions caught');

    const c2 = capture();
    expect(await runCli(['report', reportPath, '--format', 'html', '--out', htmlOut], c2.io)).toBe(
      0,
    );
    const html = await fs.readFile(htmlOut, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('jittest-ts: no regressions caught');

    // Reject invalid --sandbox value cleanly
    const c3 = capture();
    expect(
      await runCli(['run', '--base', 'HEAD', '--head', 'HEAD', '--sandbox', 'vm'], c3.io),
    ).toBe(1);
    expect(c3.out.stderr).toContain('invalid --sandbox "vm"');
  });

  it('serves single-report and benchmark-directory receipts on 127.0.0.1 with strict CSP headers', async () => {
    const dir = await tempDir();
    const reportPath = path.join(dir, 'report.json');
    await fs.writeFile(reportPath, JSON.stringify(makeMinimalReport()), 'utf8');

    const single = await startReceiptViewerServer({ targetPath: reportPath, port: 0 });
    try {
      expect(single.host).toBe('127.0.0.1');
      expect(single.mode).toBe('report');
      const res = await fetch(single.url);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toBe(VIEWER_CSP_HEADER);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(await res.text()).toContain('jittest-ts: no regressions caught');

      const jsonRes = await fetch(`${single.url}api/report.json`);
      expect(jsonRes.status).toBe(200);
      expect(((await jsonRes.json()) as PrVerificationReport).baseSha).toBe('aaaa1111aaaa1111');

      // S9: the secret path token is required, and a rebinding Host header is refused.
      expect(single.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{22}\/$/);
      const origin = `http://127.0.0.1:${single.port}`;
      expect((await fetch(`${origin}/api/report.json`)).status).toBe(404);
      const rebound = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          `${single.url}api/report.json`,
          { headers: { host: `attacker.example:${single.port}` } },
          (r) => {
            r.resume();
            resolve(r.statusCode ?? 0);
          },
        );
        req.on('error', reject);
      });
      expect(rebound).toBe(421);
      expect(isAllowedViewerHost(`localhost:${single.port}`, single.port)).toBe(true);

      // The token URL without its trailing slash redirects so relative links keep the token.
      const bare = await fetch(single.url.replace(/\/$/, ''), { redirect: 'manual' });
      expect(bare.status).toBe(308);
      expect(bare.headers.get('location')).toBe(new URL(single.url).pathname);
    } finally {
      await single.close();
    }

    // Benchmark directory mode
    const benchDir = path.join(dir, 'bench-run');
    await fs.mkdir(path.join(benchDir, 'cases'), { recursive: true });
    await fs.writeFile(
      path.join(benchDir, 'cases', 'case-1.report.json'),
      JSON.stringify(makeMinimalReport()),
      'utf8',
    );
    await fs.writeFile(
      path.join(benchDir, 'summary.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        manifestName: 'demo-bench',
        startedAt: '2026-12-01T00:00:00.000Z',
        completedAt: '2026-12-01T00:01:00.000Z',
        replayMode: true,
        totalSelected: 1,
        succeeded: 1,
        resumed: 0,
        failed: 0,
        entries: [
          {
            caseId: 'case-1',
            repoId: 'repo',
            label: 'bug_introducing',
            split: 'eval',
            status: 'ok',
            durationMs: 100,
            surfacedCount: 0,
          },
        ],
      }),
      'utf8',
    );

    const bench = await startReceiptViewerServer({ targetPath: benchDir, port: 0 });
    try {
      expect(bench.mode).toBe('benchmark');
      const idx = await fetch(bench.url);
      expect(idx.status).toBe(200);
      expect(await idx.text()).toContain('Benchmark Run: demo-bench');

      const casePage = await fetch(`${bench.url}cases/case-1`);
      expect(casePage.status).toBe(200);
      expect(await casePage.text()).toContain('Back to benchmark index');

      // Traversal / unknown case IDs must 404
      const missing = await fetch(`${bench.url}cases/..%2Fsummary.json`);
      expect(missing.status).toBe(404);
    } finally {
      await bench.close();
    }
  });
});

describe('shared sandbox settings and best-effort PR comments (post-Phase-5 review)', () => {
  it('resolves sandbox settings with flag > config > default precedence', () => {
    const warnings: string[] = [];
    const fromConfig = resolveSandboxSettings(
      {},
      { sandbox: 'docker', dockerImage: 'node:22@sha256:abc', dockerPullPolicy: 'never' },
    );
    expect(fromConfig.mode).toBe('docker');
    expect(fromConfig.isolation).toEqual({ fsWrite: 'ephemeral-only', network: 'none' });
    expect(fromConfig.docker).toMatchObject({ image: 'node:22@sha256:abc', pullPolicy: 'never' });

    const flagWins = resolveSandboxSettings(
      { sandbox: 'local', 'docker-image': 'x' },
      { sandbox: 'docker' },
    );
    expect(flagWins.mode).toBe('local');
    expect(flagWins.network).toBe('loopback-only');

    // The Action's --sandbox-default only applies when neither flag nor config chooses.
    expect(resolveSandboxSettings({ 'sandbox-default': 'docker' }, {}).mode).toBe('docker');
    expect(resolveSandboxSettings({ 'sandbox-default': 'docker' }, { sandbox: 'local' }).mode).toBe(
      'local',
    );

    resolveSandboxSettings({ 'allow-install-scripts': true }, {}, (m) => warnings.push(m));
    expect(warnings.join('')).toContain('only applies to --sandbox docker');
  });

  it('warns but succeeds when the PR comment cannot be posted, unless --require-comment', async () => {
    const dir = await tempDir();
    await runGit(dir, ['init', '-b', 'main']);
    await runGit(dir, ['config', 'user.name', 'Test Author']);
    await runGit(dir, ['config', 'user.email', 'test@example.com']);
    await fs.writeFile(path.join(dir, 'README.md'), 'a\n');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '-m', 'base']);
    const base = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
    await fs.writeFile(path.join(dir, 'README.md'), 'b\n');
    await runGit(dir, ['commit', '-am', 'head']);
    const head = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
    const eventPath = path.join(dir, 'event.json');
    await fs.writeFile(
      eventPath,
      JSON.stringify({
        number: 3,
        repository: { full_name: 'o/r' },
        pull_request: { number: 3, base: { sha: base }, head: { sha: head } },
      }),
    );
    const forbidden: typeof fetch = () =>
      Promise.resolve(new Response('Resource not accessible by integration', { status: 403 }));
    const args = [
      'run',
      '--repo',
      dir,
      '--github-event',
      eventPath,
      '--judge',
      'none',
      '--post-comment',
      '--format',
      'json',
    ];
    const deps = {
      generatorClient: new MockLlmClient(() => '{"candidates":[]}'),
      env: { GITHUB_TOKEN: 't' },
      fetchImpl: forbidden,
    };

    const soft = capture();
    expect(await runCli(args, soft.io, deps)).toBe(0);
    expect(soft.out.stderr).toContain('Warning: could not post the PR comment');
    expect(JSON.parse(soft.out.stdout)).toHaveProperty('schemaVersion');

    const hard = capture();
    expect(await runCli([...args, '--require-comment'], hard.io, deps)).toBe(1);
  });
});

describe('model effort settings and check-models (v0.3)', () => {
  it('records effort in request settings per provider and rejects unsupported combinations', () => {
    const env = { ANTHROPIC_API_KEY: 'a', OPENROUTER_API_KEY: 'o' };
    expect(
      createLlmClientFromSpec('anthropic:claude-opus-5-5', env, { effort: 'high' }).requestSettings,
    ).toEqual({ effort: 'high' });
    // OpenRouter maps effort into its reasoning object, overriding the env default.
    expect(
      createLlmClientFromSpec('openrouter:moonshotai/kimi-k3.1-pro', env, { effort: 'medium' })
        .requestSettings,
    ).toEqual({ reasoning: { effort: 'medium' } });
    expect(() => createLlmClientFromSpec('ollama:qwen3.8', env, { effort: 'low' })).toThrow(
      /does not support a reasoning-effort setting/,
    );
  });

  it('rejects unknown effort values with a usage error', async () => {
    const c = capture();
    expect(
      await runCli(
        ['run', '--base', 'HEAD', '--head', 'HEAD', '--generator-effort', 'extreme'],
        c.io,
      ),
    ).toBe(1);
  });

  it('check-models reports each model and exits 1 when any fails', async () => {
    const ok = new MockLlmClient(() => '{"ok": true}', { provider: 'mock', defaultModel: 'gen' });
    const bad = new MockLlmClient(
      () => {
        throw new Error('HTTP 400: unsupported parameter temperature');
      },
      { provider: 'mock', defaultModel: 'judge-b' },
    );
    const pass = capture();
    expect(
      await runCli(['check-models'], pass.io, {
        generatorClient: ok,
        judges: [{ judgeId: 'mock:judge-a', client: ok }],
      }),
    ).toBe(0);
    expect(pass.out.stdout).toContain('Model check: 2/2 OK');

    const fail = capture();
    expect(
      await runCli(['check-models', '--format', 'json'], fail.io, {
        generatorClient: ok,
        judges: [{ judgeId: 'mock:judge-b', client: bad }],
      }),
    ).toBe(1);
    const results = JSON.parse(fail.out.stdout) as { ok: boolean; error?: string }[];
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(results[1]?.error).toContain('unsupported parameter temperature');
  });
});

describe('OpenRouter host pinning and token caps', () => {
  it('pins one OpenRouter host with fallbacks disabled and records it', () => {
    const env = { OPENROUTER_API_KEY: 'o', ANTHROPIC_API_KEY: 'a' };
    const pinned = createLlmClientFromSpec('openrouter:z-ai/glm-5.3', env, {
      effort: 'low',
      openrouterProvider: 'siliconflow/fp8',
    });
    expect(pinned.requestSettings).toEqual({
      reasoning: { effort: 'low' },
      provider: { order: ['siliconflow/fp8'], allow_fallbacks: false },
    });
    expect(() =>
      createLlmClientFromSpec('anthropic:claude-opus-5-5', env, { openrouterProvider: 'x' }),
    ).toThrow(/not an OpenRouter model/);
  });

  it('parses --openrouter-provider flags and rejects pins for unused models', () => {
    expect(parseOpenRouterProviders(['deepseek/deepseek-v4.1-flash-1017=deepinfra/fp8'])).toEqual({
      'deepseek/deepseek-v4.1-flash-1017': 'deepinfra/fp8',
    });
    expect(() => parseOpenRouterProviders(['no-host'])).toThrow(/Expected <model>=<host>/);
    expect(() =>
      resolveModelClients({
        env: { OPENROUTER_API_KEY: 'o' },
        generatorSpec: 'openrouter:z-ai/glm-5.3',
        judgeSpecs: ['none'],
        openrouterProviders: { 'z-ai/glm-5.3': 'siliconflow/fp8', 'typo/model': 'x' },
      }),
    ).toThrow(/typo\/model/);
  });

  it('rejects a non-positive token cap', async () => {
    const c = capture();
    expect(
      await runCli(
        ['run', '--base', 'HEAD', '--head', 'HEAD', '--generation-max-tokens', '0'],
        c.io,
      ),
    ).toBe(1);
    expect(c.out.stderr).toContain('--generation-max-tokens');
  });
});

describe('benchmark mine usage', () => {
  it('requires the repo, ids, since, and out flags and a known title mode', async () => {
    const c = capture();
    expect(await runCli(['benchmark', 'mine', '--repo', '.'], c.io)).toBe(1);
    expect(c.out.stderr).toContain('--repo-id is required');
    const d = capture();
    const args = ['benchmark', 'mine', '--repo', '.', '--repo-id', 'x', '--repo-url', 'u'];
    expect(await runCli([...args, '--since', 'soon', '--out', 'o.json'], d.io)).toBe(1);
    expect(d.out.stderr).toContain('invalid --since');
    const e = capture();
    expect(
      await runCli(
        [...args, '--since', '2026-09-01', '--out', 'o.json', '--title-mode', 'x'],
        e.io,
      ),
    ).toBe(1);
    expect(e.out.stderr).toContain('invalid --title-mode');
  });
});
