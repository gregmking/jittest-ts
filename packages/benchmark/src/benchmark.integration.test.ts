import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MockLlmClient,
  RecordingLlmClient,
  ReplayLlmClient,
  createJsonlRecordingSink,
  loadLlmRecording,
} from '@jittest-ts/llm';
import { runGit } from '@jittest-ts/platform';
import { runPrVerificationPipeline } from '../../cli/src/pipeline.js';
import {
  BenchmarkManifestSchema,
  calibrateFusion,
  loadBenchmarkRunReports,
  runAblationSuite,
  runBenchmark,
  type BenchmarkManifest,
} from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_NODE_MODULES = path.resolve(__dirname, '../../../node_modules');

async function writeFixture(root: string, relPosix: string, content: string): Promise<void> {
  const full = path.join(root, ...relPosix.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

describe('@jittest-ts/benchmark end-to-end record & offline replay integration', () => {
  let rootDir: string;
  let reposDir: string;
  let repoDir: string;
  let manifest: BenchmarkManifest;

  beforeAll(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jittest-bench-e2e-'));
    reposDir = path.join(rootDir, 'repos');
    repoDir = path.join(reposDir, 'fixture-math');
    await fs.mkdir(repoDir, { recursive: true });

    await runGit(repoDir, ['init', '-b', 'main']);
    await runGit(repoDir, ['config', 'user.name', 'Bench Fixture']);
    await runGit(repoDir, ['config', 'user.email', 'bench@example.com']);

    await writeFixture(repoDir, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    await writeFixture(
      repoDir,
      'package.json',
      JSON.stringify({ name: 'fixture-math', type: 'module' }),
    );
    await writeFixture(
      repoDir,
      'src/clamp.ts',
      'export function clamp(val: number, min: number, max: number): number {\n  return Math.min(max, Math.max(min, val));\n}\n',
    );
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'feat: initial clamp']);
    const c1 = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    await writeFixture(
      repoDir,
      'src/clamp.ts',
      'export function clamp(val: number, min: number, max: number): number {\n  if (val > max) return max;\n  return val;\n}\n',
    );
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'refactor: simplify clamp']);
    const c2 = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    await writeFixture(
      repoDir,
      'src/clamp.ts',
      'export function clamp(val: number, min: number, max: number): number {\n  return Math.min(max, Math.max(min, val));\n}\n',
    );
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'fix: restore min clamp guard']);
    const c3 = (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(WORKSPACE_NODE_MODULES, path.join(repoDir, 'node_modules'), linkType);

    manifest = BenchmarkManifestSchema.parse({
      schemaVersion: '1.0',
      name: 'e2e-fixture-bench',
      repos: [{ id: 'fixture-math', url: 'https://example.com/fixture-math.git' }],
      cases: [
        {
          id: 'dev-bug',
          repoId: 'fixture-math',
          baseSha: c1,
          headSha: c2,
          label: 'bug_introducing',
          constructionMethod: 'true_historical_bug',
          split: 'dev',
          prTitle: 'refactor: simplify clamp',
          prBody: 'Readability cleanup with no intended behavior change.',
        },
        {
          id: 'eval-fix',
          repoId: 'fixture-math',
          baseSha: c2,
          headSha: c3,
          label: 'clean_change',
          constructionMethod: 'intentional_bugfix',
          split: 'eval',
          prTitle: 'fix: restore min clamp guard',
          prBody: 'Intentionally restores lower-bound clamping.',
        },
      ],
    });
  });

  afterAll(async () => {
    await fs.unlink(path.join(repoDir, 'node_modules')).catch(() => undefined);
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('records live benchmark LLM traffic, replays deterministically offline, and runs ablations', async () => {
    const captureOut = path.join(rootDir, 'run-capture');
    const replayOut = path.join(rootDir, 'run-replay');

    const catchBugCode = [
      "import { expect, it } from 'vitest';",
      "import { clamp } from '../src/clamp.js';",
      "it('clamps below min', () => { expect(clamp(-5, 0, 10)).toBe(0); });",
    ].join('\n');

    const catchFixCode = [
      "import { expect, it } from 'vitest';",
      "import { clamp } from '../src/clamp.js';",
      "it('returns raw below min', () => { expect(clamp(-5, 0, 10)).toBe(-5); });",
    ].join('\n');

    const mockGen = new MockLlmClient((req) => {
      const isBugCase = /^-\s+return Math\.min/m.test(req.userPrompt);
      return JSON.stringify({
        candidates: [
          {
            title: isBugCase ? 'clamps below min' : 'old behavior below min',
            targetSymbol: 'clamp',
            hypothesis: 'checks lower bound behavior',
            code: isBugCase ? catchBugCode : catchFixCode,
          },
        ],
      });
    });

    const mockJudge = new MockLlmClient((req) => {
      const isIntentionalFix = req.userPrompt.includes('restore min clamp guard');
      return JSON.stringify({
        label: isIntentionalFix ? 'INTENTIONAL_CHANGE' : 'TRUE_REGRESSION',
        regressionProbability: isIntentionalFix ? 0.05 : 0.92,
        severity: isIntentionalFix ? 'LOW' : 'HIGH',
        rationale: isIntentionalFix ? 'Intentional bugfix.' : 'Unintended min-clamp regression.',
        citedRubFakeRules: ['RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION'],
      });
    });

    // 1. Capture run with JSONL recording
    const captured = await runBenchmark({
      manifest,
      reposDir,
      outDir: captureOut,
      concurrency: 1,
      executeCase: async (spec, ctx) => {
        const sink = createJsonlRecordingSink(ctx.recordingPath);
        return runPrVerificationPipeline({
          repoRoot: ctx.repoPath,
          baseRef: spec.baseSha,
          headRef: spec.headSha,
          prTitle: spec.prTitle,
          ...(spec.prBody !== undefined ? { prBody: spec.prBody } : {}),
          strategyMode: 'both',
          maxCandidates: 2,
          confirmationRuns: 0,
          generatorClient: new RecordingLlmClient(mockGen, sink),
          judges: [{ judgeId: 'mock:judge-1', client: new RecordingLlmClient(mockJudge, sink) }],
          assessorConfig: { assessKilledCandidatesForAblation: true },
        });
      },
    });

    expect(captured.summary.succeeded).toBe(2);
    expect(captured.summary.failed).toBe(0);

    // 2. Deterministic 100% offline replay from recorded JSONL (zero calls to mockGen/mockJudge)
    const genCallsBeforeReplay = mockGen.calls.length;
    const judgeCallsBeforeReplay = mockJudge.calls.length;

    const replayed = await runBenchmark({
      manifest,
      reposDir,
      outDir: replayOut,
      replayDir: path.join(captureOut, 'recordings'),
      concurrency: 1,
      executeCase: async (spec, ctx) => {
        const entries = loadLlmRecording(ctx.replayPath!);
        const replayClient = ReplayLlmClient.fromRecording(entries, {
          provider: mockGen.provider,
          defaultModel: mockGen.defaultModel,
        });
        return runPrVerificationPipeline({
          repoRoot: ctx.repoPath,
          baseRef: spec.baseSha,
          headRef: spec.headSha,
          prTitle: spec.prTitle,
          ...(spec.prBody !== undefined ? { prBody: spec.prBody } : {}),
          strategyMode: 'both',
          maxCandidates: 2,
          confirmationRuns: 0,
          generatorClient: replayClient,
          judges: [
            { judgeId: 'mock:judge-1', model: mockJudge.defaultModel, client: replayClient },
          ],
          assessorConfig: { assessKilledCandidatesForAblation: true },
        });
      },
    });

    expect(replayed.summary.replayMode).toBe(true);
    expect(replayed.summary.succeeded).toBe(2);
    expect(mockGen.calls.length).toBe(genCallsBeforeReplay);
    expect(mockJudge.calls.length).toBe(judgeCallsBeforeReplay);

    // 3. Offline ablation & calibration over replayed reports
    const reports = await loadBenchmarkRunReports(manifest, replayOut);
    const suite = runAblationSuite(manifest, reports);
    const full = suite.arms.find((a) => a.armId === 'full')!;
    expect(full.metrics.confusion).toEqual({ tp: 1, fp: 0, tn: 1, fn: 0 });
    expect(full.metrics.f1).toBe(1);

    const cal = calibrateFusion(manifest, reports, { maxFpr: 0.1 });
    expect(cal.evalCalibrated.falsePositiveRate.estimate).toBe(0);
  }, 90_000);
});
