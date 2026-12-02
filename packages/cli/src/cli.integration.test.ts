import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CandidateVerificationReceiptSchema,
  DiffContextBundleSchema,
  PrVerificationReportSchema,
  RubFakeVerdictSchema,
} from '@jittest-ts/core';
import { MockLlmClient } from '@jittest-ts/llm';
import { runGit } from '@jittest-ts/diff-context';
import { createLlmClientFromSpec, runCli } from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_NODE_MODULES = path.resolve(__dirname, '../../../node_modules');

async function writeFixture(root: string, relPosix: string, content: string): Promise<void> {
  const full = path.join(root, ...relPosix.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

function makeCaptureIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

describe('@jittest-ts/cli', () => {
  let repoDir: string;
  let candidateFile: string;
  let baseSha: string;
  let headSha: string;

  beforeAll(async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-cli-e2e-'));
    await runGit(repoDir, ['init', '-b', 'main']);
    await runGit(repoDir, ['config', 'user.name', 'Test Author']);
    await runGit(repoDir, ['config', 'user.email', 'test@example.com']);

    await writeFixture(repoDir, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    await writeFixture(
      repoDir,
      'package.json',
      JSON.stringify({ name: 'cli-sut', type: 'module' }),
    );
    await writeFixture(
      repoDir,
      'src/clamp.ts',
      'export function clamp(val: number, min: number, max: number): number {\n  return Math.min(max, Math.max(min, val));\n}\n',
    );
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'feat: initial clamp']);
    baseSha = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    await writeFixture(
      repoDir,
      'src/clamp.ts',
      'export function clamp(val: number, min: number, max: number): number {\n  if (val > max) return max;\n  return val;\n}\n',
    );
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'refactor: simplify clamp']);
    headSha = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(WORKSPACE_NODE_MODULES, path.join(repoDir, 'node_modules'), linkType);

    candidateFile = path.join(os.tmpdir(), `jittest-cli-cand-${Date.now()}.test.ts`);
    await fs.writeFile(
      candidateFile,
      [
        "import { expect, it } from 'vitest';",
        "import { clamp } from '../src/clamp.js';",
        "it('clamps below min', () => {",
        '  expect(clamp(-5, 0, 10)).toBe(0);',
        '});',
      ].join('\n'),
      'utf8',
    );
  });

  afterAll(async () => {
    await fs.rm(candidateFile, { force: true }).catch(() => undefined);
    await fs.unlink(path.join(repoDir, 'node_modules')).catch(() => undefined);
    await fs.rm(repoDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('prints help with exit code 0 and rejects unknown commands with exit code 1', async () => {
    const helpCap = makeCaptureIo();
    expect(await runCli(['--help'], helpCap.io)).toBe(0);
    expect(helpCap.stdout).toContain('run');
    expect(helpCap.stdout).toContain('extract-context');
    expect(helpCap.stdout).toContain('verify-candidate');
    expect(helpCap.stdout).toContain('filter-candidate');

    const badCap = makeCaptureIo();
    expect(await runCli(['nonexistent'], badCap.io)).toBe(1);
    expect(badCap.stderr).toContain('unknown command');
  });

  it('runs extract-context --json and emits a valid DiffContextBundle', async () => {
    const cap = makeCaptureIo();
    const code = await runCli(
      ['extract-context', '--repo', repoDir, '--base', baseSha, '--head', headSha, '--json'],
      cap.io,
    );
    expect(code).toBe(0);
    const parsed = DiffContextBundleSchema.parse(JSON.parse(cap.stdout));
    expect(parsed.changedSymbols[0]?.qualifiedName).toBe('clamp');
    expect(parsed.changedSymbols[0]?.eligibleForCatchingTest).toBe(true);
  });

  it('runs verify-candidate --json --fail-on-catch and returns exit code 2 on VERIFIED_WEAK_CATCH', async () => {
    const cap = makeCaptureIo();
    const code = await runCli(
      [
        'verify-candidate',
        '--repo',
        repoDir,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--candidate',
        candidateFile,
        '--confirm',
        '1',
        '--json',
        '--fail-on-catch',
      ],
      cap.io,
    );
    expect(code).toBe(2);
    const receipt = CandidateVerificationReceiptSchema.parse(JSON.parse(cap.stdout));
    expect(receipt.verdict).toBe('VERIFIED_WEAK_CATCH');
    expect(receipt.determinism.runsPerRevision).toBe(2);
  }, 45_000);

  it('composes extract-context -> verify-candidate -> filter-candidate end to end', async () => {
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-cli-filter-'));
    const contextOut = path.join(outDir, 'context.json');
    const receiptOut = path.join(outDir, 'receipt.json');
    const verdictOut = path.join(outDir, 'verdict.json');
    try {
      const ctxCap = makeCaptureIo();
      expect(
        await runCli(
          [
            'extract-context',
            '--repo',
            repoDir,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--out',
            contextOut,
          ],
          ctxCap.io,
        ),
      ).toBe(0);

      const verCap = makeCaptureIo();
      expect(
        await runCli(
          [
            'verify-candidate',
            '--repo',
            repoDir,
            '--base',
            baseSha,
            '--head',
            headSha,
            '--candidate',
            candidateFile,
            '--confirm',
            '0',
            '--out',
            receiptOut,
          ],
          verCap.io,
        ),
      ).toBe(0);

      const filCap = makeCaptureIo();
      expect(
        await runCli(
          [
            'filter-candidate',
            '--candidate',
            candidateFile,
            '--receipt',
            receiptOut,
            '--context',
            contextOut,
            '--out',
            verdictOut,
            '--json',
          ],
          filCap.io,
        ),
      ).toBe(0);

      const verdict = RubFakeVerdictSchema.parse(JSON.parse(filCap.stdout));
      expect(verdict.action).toBe('BOOST');
      expect(verdict.priorScore).toBe(0.8);
      expect(verdict.findings.map((f) => f.ruleId)).toContain(
        'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
      );
      expect(verdict.findings.map((f) => f.ruleId)).toContain('RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT');

      // Verify missing-required-args returns exit code 1
      const errCap = makeCaptureIo();
      expect(await runCli(['filter-candidate', '--candidate', candidateFile], errCap.io)).toBe(1);
      expect(errCap.stderr).toContain('--candidate, --receipt, and --context are required');
    } finally {
      await fs.rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 45_000);

  it('validates provider:model specs cleanly in createLlmClientFromSpec', () => {
    expect(() => createLlmClientFromSpec('badspec', {})).toThrow(/Expected "<provider>:<model>"/);
    expect(() => createLlmClientFromSpec('openai:gpt-5', {})).toThrow(/OPENAI_API_KEY/);
    expect(() => createLlmClientFromSpec('anthropic:claude-sonnet', {})).toThrow(
      /ANTHROPIC_API_KEY/,
    );
    expect(() => createLlmClientFromSpec('gemini:gemini-2.5-pro', {})).toThrow(/GEMINI_API_KEY/);

    const oai = createLlmClientFromSpec('openai:gpt-5', { OPENAI_API_KEY: 'sk-test' });
    expect(oai.provider).toBe('openai');
    expect(oai.model).toBe('gpt-5');

    const ollama = createLlmClientFromSpec('ollama:qwen2.5-coder:32b', {});
    expect(ollama.provider).toBe('ollama');
    expect(ollama.model).toBe('qwen2.5-coder:32b');
  });

  it('runs full 5-stage `jittest-ts run` end to end with base-only repair, RubFake KILL gate, and 2-judge ensemble', async () => {
    const brokenImportTest = [
      "import { expect, it } from 'vitest';",
      "import { clamp } from '../src/clmp.js';",
      "it('clamps below min', () => {",
      '  expect(clamp(-5, 0, 10)).toBe(0);',
      '});',
    ].join('\n');

    const repairedTest = [
      "import { expect, it } from 'vitest';",
      "import { clamp } from '../src/clamp.js';",
      "it('clamps below min', () => {",
      '  expect(clamp(-5, 0, 10)).toBe(0);',
      '});',
    ].join('\n');

    const timingKillTest = [
      "import { expect, it } from 'vitest';",
      "import { clamp } from '../src/clamp.js';",
      "it('checks clamp with unmocked timing threshold', () => {",
      '  const t0 = performance.now();',
      '  expect(clamp(-5, 0, 10)).toBe(0);',
      '  expect(performance.now() - t0).toBeLessThan(10000);',
      '});',
    ].join('\n');

    const generatorClient = new MockLlmClient((req) => {
      if (req.systemPrompt.includes('repairing a TypeScript/Vitest test')) {
        return JSON.stringify({ code: repairedTest });
      }
      if (req.systemPrompt.includes('DODGY-DIFF')) {
        return JSON.stringify({
          candidates: [
            {
              title: 'clamps below min',
              targetSymbol: 'clamp',
              hypothesis: 'head dropped lower bound clamp',
              code: brokenImportTest,
            },
          ],
        });
      }
      return JSON.stringify({
        candidates: [
          {
            title: 'timing threshold test',
            targetSymbol: 'clamp',
            hypothesis: 'timing-coupled clamp check',
            code: timingKillTest,
          },
        ],
      });
    });

    const judge1Client = new MockLlmClient(() =>
      JSON.stringify({
        label: 'TRUE_REGRESSION',
        regressionProbability: 0.92,
        severity: 'HIGH',
        rationale: 'Refactor unintentionally dropped the min bound check.',
        citedRubFakeRules: ['RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION'],
      }),
    );
    const judge2Client = new MockLlmClient(() =>
      JSON.stringify({
        label: 'TRUE_REGRESSION',
        regressionProbability: 0.88,
        severity: 'HIGH',
        rationale: 'Confirmed silent lower-bound regression.',
        citedRubFakeRules: ['RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT'],
      }),
    );

    const recordDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-cli-record-'));
    const recordFile = path.join(recordDir, 'llm.jsonl');
    const cap = makeCaptureIo();
    const exitCode = await runCli(
      [
        'run',
        '--repo',
        repoDir,
        '--base',
        baseSha,
        '--head',
        headSha,
        '--pr-title',
        'refactor: simplify clamp',
        '--pr-body',
        'Pure readability cleanup with no intended behavior changes.',
        '--confirm',
        '0',
        '--max-candidates',
        '2',
        '--fail-on-catch',
        '--json',
        '--record',
        recordFile,
      ],
      cap.io,
      {
        generatorClient,
        judges: [
          { judgeId: 'mock:judge-1', client: judge1Client },
          { judgeId: 'mock:judge-2', client: judge2Client },
        ],
      },
    );

    expect(exitCode).toBe(2);
    const report = PrVerificationReportSchema.parse(JSON.parse(cap.stdout));
    expect(report.telemetry.funnel).toEqual({
      generated: 2,
      repairedOnBase: 1,
      verifiedWeakCatches: 2,
      survivedRubFake: 1,
      assessed: 1,
      surfaced: 1,
    });
    expect(report.surfacedCatches).toHaveLength(1);
    expect(report.surfacedCatches[0]?.candidateId).toBe('dodgy-diff-01');
    expect(report.surfacedCatches[0]?.decision).toBe('SURFACE_CATCH');
    expect(report.surfacedCatches[0]?.finalScore).toBe(0.875);

    // Confirm RubFake KILL candidate was never sent to LLM judges
    expect(judge1Client.calls).toHaveLength(1);
    expect(judge2Client.calls).toHaveLength(1);
    expect(report.schemaVersion).toBe('1.2');
    expect(report.provenance?.llm.judges).toHaveLength(2);
    // Schema 1.2: per-role usage sums to the totals, and candidates record their package.
    const byRole = report.telemetry.usageByRole!;
    const roleInput =
      Object.values(byRole.generation).reduce((a, u) => a + u.inputTokens, 0) +
      byRole.repair.inputTokens +
      Object.values(byRole.judges).reduce((a, u) => a + u.inputTokens, 0);
    expect(roleInput).toBe(report.telemetry.inputTokens);
    expect(Object.keys(byRole.judges)).toHaveLength(2);
    expect(report.candidates.every((c) => c.packageRelativeDir !== undefined)).toBe(true);
    expect(report.provenance?.replay).toBe(false);

    // Replay the recorded LLM traffic offline (no clients injected, no network) and render Markdown.
    try {
      const replayCap = makeCaptureIo();
      const replayExit = await runCli(
        [
          'run',
          '--repo',
          repoDir,
          '--base',
          baseSha,
          '--head',
          headSha,
          '--pr-title',
          'refactor: simplify clamp',
          '--pr-body',
          'Pure readability cleanup with no intended behavior changes.',
          '--confirm',
          '0',
          '--max-candidates',
          '2',
          '--generator-model',
          'mock:mock-model-v1',
          '--judge',
          'mock:mock-model-v1',
          '--judge',
          'mock:mock-model-v1',
          '--replay',
          recordFile,
          '--format',
          'markdown',
          '--fail-on-catch',
        ],
        replayCap.io,
      );
      expect(replayCap.stderr).not.toContain('Error');
      expect(replayExit).toBe(2);
      expect(replayCap.stdout).toContain('## jittest-ts: 1 likely regression caught');
      expect(replayCap.stdout).toContain('dodgy-diff-01');
      expect(replayCap.stdout).toContain(
        'LLM responses were replayed deterministically from a recording.',
      );
    } finally {
      await fs.rm(recordDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 90_000);
});
