import { describe, expect, it } from 'vitest';
import {
  AnthropicLlmClient,
  CandidateAssessmentSchema,
  CandidateVerificationReceiptSchema,
  ChangedFileSchema,
  ChangedSymbolSchema,
  DiffContextBundleSchema,
  GeminiLlmClient,
  LineRangeSchema,
  MockLlmClient,
  OpenAiCompatibleLlmClient,
  ReplayLlmClient,
  RevisionExecutionReceiptSchema,
  RubFakeFindingSchema,
  RubFakeMetricsSchema,
  RubFakeVerdictSchema,
  computeWeakCatchVerdict,
  type RevisionExecutionReceipt,
} from './index.js';

function makeReceipt(
  revision: 'base' | 'head',
  outcome: RevisionExecutionReceipt['outcome'],
  runIndex = 1,
): RevisionExecutionReceipt {
  return {
    revision,
    sha: revision === 'base' ? 'aaaa1111' : 'bbbb2222',
    runIndex,
    outcome,
    exitCode: outcome === 'PASS' ? 0 : 1,
    timedOut: false,
    durationMs: 120,
    numTotalTests: outcome === 'COLLECTION_OR_SETUP_ERROR' ? 0 : 1,
    numPassedTests: outcome === 'PASS' ? 1 : 0,
    numFailedTests: outcome === 'PASS' || outcome === 'COLLECTION_OR_SETUP_ERROR' ? 0 : 1,
    suspiciousZeroAssertions: false,
    errors: [],
    stdoutExcerpt: '',
    stderrExcerpt: '',
  };
}

describe('computeWeakCatchVerdict', () => {
  it('classifies consistent base=PASS and head=ASSERTION_FAILURE as VERIFIED_WEAK_CATCH', () => {
    const res = computeWeakCatchVerdict(
      [
        makeReceipt('base', 'PASS', 1),
        makeReceipt('base', 'PASS', 2),
        makeReceipt('base', 'PASS', 3),
      ],
      [
        makeReceipt('head', 'ASSERTION_FAILURE', 1),
        makeReceipt('head', 'ASSERTION_FAILURE', 2),
        makeReceipt('head', 'ASSERTION_FAILURE', 3),
      ],
    );
    expect(res.verdict).toBe('VERIFIED_WEAK_CATCH');
    expect(res.baseConsistent).toBe(true);
    expect(res.headConsistent).toBe(true);
  });

  it('classifies consistent base=PASS and head=SUT_RUNTIME_CRASH as VERIFIED_WEAK_CATCH', () => {
    const res = computeWeakCatchVerdict(
      [makeReceipt('base', 'PASS', 1), makeReceipt('base', 'PASS', 2)],
      [makeReceipt('head', 'SUT_RUNTIME_CRASH', 1), makeReceipt('head', 'SUT_RUNTIME_CRASH', 2)],
    );
    expect(res.verdict).toBe('VERIFIED_WEAK_CATCH');
  });

  it('classifies base=PASS and head=PASS as NO_CATCH', () => {
    const res = computeWeakCatchVerdict(
      [makeReceipt('base', 'PASS', 1)],
      [makeReceipt('head', 'PASS', 1)],
    );
    expect(res.verdict).toBe('NO_CATCH');
  });

  it('classifies non-deterministic flips across confirmation runs as FLAKY', () => {
    const res = computeWeakCatchVerdict(
      [makeReceipt('base', 'PASS', 1), makeReceipt('base', 'PASS', 2)],
      [makeReceipt('head', 'ASSERTION_FAILURE', 1), makeReceipt('head', 'PASS', 2)],
    );
    expect(res.verdict).toBe('FLAKY');
    expect(res.headConsistent).toBe(false);
  });

  it('gives SANDBOX_VIOLATION precedence even if other runs differed', () => {
    const res = computeWeakCatchVerdict(
      [makeReceipt('base', 'PASS', 1), makeReceipt('base', 'SANDBOX_VIOLATION', 2)],
      [makeReceipt('head', 'ASSERTION_FAILURE', 1), makeReceipt('head', 'ASSERTION_FAILURE', 2)],
    );
    expect(res.verdict).toBe('SANDBOX_VIOLATION');
  });

  it('supports short-circuiting headRuns when base fails or violates sandbox', () => {
    const failedBase = computeWeakCatchVerdict(
      [makeReceipt('base', 'COLLECTION_OR_SETUP_ERROR', 1)],
      [],
    );
    expect(failedBase.verdict).toBe('INVALID_CANDIDATE');

    const assertionBase = computeWeakCatchVerdict(
      [makeReceipt('base', 'ASSERTION_FAILURE', 1)],
      [],
    );
    expect(assertionBase.verdict).toBe('INVALID_CANDIDATE');

    const sandboxBase = computeWeakCatchVerdict([makeReceipt('base', 'SANDBOX_VIOLATION', 1)], []);
    expect(sandboxBase.verdict).toBe('SANDBOX_VIOLATION');
  });

  it('throws if base passed but headRuns is empty', () => {
    expect(() => computeWeakCatchVerdict([makeReceipt('base', 'PASS', 1)], [])).toThrow(
      /requires at least one head run/,
    );
  });

  it('throws on empty baseRuns or mismatched revision labels', () => {
    expect(() => computeWeakCatchVerdict([], [makeReceipt('head', 'PASS', 1)])).toThrow();
    expect(() =>
      computeWeakCatchVerdict([makeReceipt('head', 'PASS', 1)], [makeReceipt('head', 'PASS', 1)]),
    ).toThrow(/Expected revision "base"/);
    expect(() =>
      computeWeakCatchVerdict([makeReceipt('base', 'PASS', 1)], [makeReceipt('base', 'PASS', 1)]),
    ).toThrow(/Expected revision "head"/);
  });

  it('classifies collection/setup error on either revision as INVALID_CANDIDATE', () => {
    const resBase = computeWeakCatchVerdict(
      [makeReceipt('base', 'COLLECTION_OR_SETUP_ERROR', 1)],
      [makeReceipt('head', 'ASSERTION_FAILURE', 1)],
    );
    expect(resBase.verdict).toBe('INVALID_CANDIDATE');

    const resHead = computeWeakCatchVerdict(
      [makeReceipt('base', 'PASS', 1)],
      [makeReceipt('head', 'COLLECTION_OR_SETUP_ERROR', 1)],
    );
    expect(resHead.verdict).toBe('INVALID_CANDIDATE');
  });
});

describe('core Zod schema invariants', () => {
  it('rejects inverted LineRange (end < start)', () => {
    expect(LineRangeSchema.safeParse({ start: 10, end: 5 }).success).toBe(false);
  });

  it('enforces ChangedFile previousPath invariant for renamed vs non-renamed files', () => {
    expect(
      ChangedFileSchema.safeParse({
        path: 'src/b.ts',
        status: 'renamed',
        category: 'source',
        hunks: [],
      }).success,
    ).toBe(false);

    expect(
      ChangedFileSchema.safeParse({
        path: 'src/b.ts',
        previousPath: 'src/a.ts',
        status: 'modified',
        category: 'source',
        hunks: [],
      }).success,
    ).toBe(false);

    expect(
      ChangedFileSchema.safeParse({
        path: 'src/b.ts',
        previousPath: 'src/a.ts',
        status: 'renamed',
        category: 'source',
        hunks: [],
      }).success,
    ).toBe(true);
  });

  it('rejects added or removed ChangedSymbol marked eligibleForCatchingTest', () => {
    const baseSym = {
      name: 'foo',
      qualifiedName: 'foo',
      kind: 'function' as const,
      filePath: 'src/foo.ts',
      exported: true,
      signatureChanged: true,
    };

    expect(
      ChangedSymbolSchema.safeParse({
        ...baseSym,
        status: 'added',
        eligibleForCatchingTest: true,
      }).success,
    ).toBe(false);

    expect(
      ChangedSymbolSchema.safeParse({
        ...baseSym,
        status: 'added',
        baseRange: { start: 1, end: 5 },
        eligibleForCatchingTest: false,
      }).success,
    ).toBe(false);

    expect(
      ChangedSymbolSchema.safeParse({
        ...baseSym,
        status: 'removed',
        eligibleForCatchingTest: true,
      }).success,
    ).toBe(false);
  });

  it('enforces RevisionExecutionReceipt count and PASS invariants', () => {
    // Passed + failed > total
    expect(
      RevisionExecutionReceiptSchema.safeParse({
        ...makeReceipt('base', 'PASS', 1),
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 1,
      }).success,
    ).toBe(false);

    // PASS with 0 passed tests
    expect(
      RevisionExecutionReceiptSchema.safeParse({
        ...makeReceipt('base', 'PASS', 1),
        numTotalTests: 0,
        numPassedTests: 0,
      }).success,
    ).toBe(false);

    // PASS with timedOut === true
    expect(
      RevisionExecutionReceiptSchema.safeParse({
        ...makeReceipt('base', 'PASS', 1),
        timedOut: true,
      }).success,
    ).toBe(false);
  });

  it('enforces CandidateVerificationReceipt revision tagging and run-count invariants', () => {
    const baseRun = makeReceipt('base', 'PASS', 1);
    const headRun = makeReceipt('head', 'ASSERTION_FAILURE', 1);

    // Valid VERIFIED_WEAK_CATCH
    expect(
      CandidateVerificationReceiptSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-001',
        candidateFilePath: '__ephemeral_catch__/cand-001.test.ts',
        baseSha: 'aaaa1111',
        headSha: 'bbbb2222',
        backend: 'local-worktree',
        verdict: 'VERIFIED_WEAK_CATCH',
        verdictReason: 'Passed on base (1/1) and failed on head with ASSERTION_FAILURE (1/1).',
        determinism: { runsPerRevision: 1, baseConsistent: true, headConsistent: true },
        baseRuns: [baseRun],
        headRuns: [headRun],
        verifiedAt: new Date().toISOString(),
      }).success,
    ).toBe(true);

    // Reject VERIFIED_WEAK_CATCH when determinism.runsPerRevision disagrees with actual runs
    expect(
      CandidateVerificationReceiptSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-002',
        candidateFilePath: '__ephemeral_catch__/cand-002.test.ts',
        baseSha: 'aaaa1111',
        headSha: 'bbbb2222',
        backend: 'local-worktree',
        verdict: 'VERIFIED_WEAK_CATCH',
        verdictReason: 'Claimed 3 runs but only recorded 1.',
        determinism: { runsPerRevision: 3, baseConsistent: true, headConsistent: true },
        baseRuns: [baseRun],
        headRuns: [headRun],
        verifiedAt: new Date().toISOString(),
      }).success,
    ).toBe(false);

    // Reject mismatched revision label inside baseRuns
    expect(
      CandidateVerificationReceiptSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-003',
        candidateFilePath: '__ephemeral_catch__/cand-003.test.ts',
        baseSha: 'aaaa1111',
        headSha: 'bbbb2222',
        backend: 'local-worktree',
        verdict: 'INVALID_CANDIDATE',
        verdictReason: 'Short-circuited.',
        determinism: { runsPerRevision: 1, baseConsistent: true, headConsistent: true },
        baseRuns: [headRun],
        headRuns: [],
        verifiedAt: new Date().toISOString(),
      }).success,
    ).toBe(false);

    // Allow short-circuited INVALID_CANDIDATE with empty headRuns
    expect(
      CandidateVerificationReceiptSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-004',
        candidateFilePath: '__ephemeral_catch__/cand-004.test.ts',
        baseSha: 'aaaa1111',
        headSha: 'bbbb2222',
        backend: 'local-worktree',
        verdict: 'INVALID_CANDIDATE',
        verdictReason: 'Base failed collection; head short-circuited.',
        determinism: { runsPerRevision: 1, baseConsistent: true, headConsistent: true },
        baseRuns: [makeReceipt('base', 'COLLECTION_OR_SETUP_ERROR', 1)],
        headRuns: [],
        verifiedAt: new Date().toISOString(),
      }).success,
    ).toBe(true);
  });

  it('validates a DiffContextBundle with optional changeMetadata', () => {
    const parsed = DiffContextBundleSchema.parse({
      schemaVersion: '1.0',
      repoRoot: '/repo',
      baseSha: '1111111',
      headSha: '2222222',
      extractedAt: new Date().toISOString(),
      changeMetadata: {
        commitMessages: ['fix: guard empty token header'],
        prTitle: 'Guard empty token header',
      },
      owningPackages: [
        {
          name: 'example-pkg',
          rootDir: '/repo',
          relativeRootDir: '',
          packageManager: 'pnpm',
        },
      ],
      changedFiles: [],
      changedSymbols: [],
      referencedTypes: [],
      relatedTestFiles: [],
      lockfileChanged: false,
    });
    expect(parsed.changeMetadata?.prTitle).toBe('Guard empty token header');
  });

  it('enforces RubFakeFinding, RubFakeMetrics, and RubFakeVerdict invariants', () => {
    const baseMetrics = {
      activeTestCount: 1,
      skippedOrOnlyCount: 0,
      assertionCount: 2,
      strongAssertionCount: 2,
      weakAssertionCount: 0,
      mockCallCount: 0,
      typeEscapeHatchCount: 0,
      targetedChangedSymbols: ['parseToken'],
      matchedChangedFiles: ['src/auth.ts'],
    };

    // Weight sign must match severity
    expect(
      RubFakeFindingSchema.safeParse({
        ruleId: 'RF_KILL_SNAPSHOT_ASSERTION',
        severity: 'KILL',
        weight: -0.5,
        message: 'bad kill weight',
      }).success,
    ).toBe(false);
    expect(
      RubFakeFindingSchema.safeParse({
        ruleId: 'RF_DOWNRANK_TYPE_ESCAPE_HATCH',
        severity: 'DOWNRANK',
        weight: 0.2,
        message: 'bad downrank weight',
      }).success,
    ).toBe(false);
    expect(
      RubFakeFindingSchema.safeParse({
        ruleId: 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
        severity: 'BOOST',
        weight: 0,
        message: 'bad boost weight',
      }).success,
    ).toBe(false);

    // Metrics assertion count invariant
    expect(
      RubFakeMetricsSchema.safeParse({
        ...baseMetrics,
        assertionCount: 1,
        strongAssertionCount: 1,
        weakAssertionCount: 1,
      }).success,
    ).toBe(false);

    // Valid KILL verdict
    expect(
      RubFakeVerdictSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-kill',
        action: 'KILL',
        priorScore: 0,
        scoreDelta: 0,
        summary: 'Killed by snapshot assertion.',
        findings: [
          {
            ruleId: 'RF_KILL_SNAPSHOT_ASSERTION',
            severity: 'KILL',
            weight: 0,
            message: 'Snapshot assertion detected.',
            line: 12,
          },
        ],
        metrics: baseMetrics,
      }).success,
    ).toBe(true);

    // Reject KILL verdict with non-zero priorScore or missing KILL finding
    expect(
      RubFakeVerdictSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-bad-kill',
        action: 'KILL',
        priorScore: 0.5,
        scoreDelta: 0,
        summary: 'Invalid kill score.',
        findings: [
          {
            ruleId: 'RF_KILL_SNAPSHOT_ASSERTION',
            severity: 'KILL',
            weight: 0,
            message: 'Snapshot assertion detected.',
          },
        ],
        metrics: baseMetrics,
      }).success,
    ).toBe(false);
    expect(
      RubFakeVerdictSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-bad-kill2',
        action: 'KILL',
        priorScore: 0,
        scoreDelta: 0,
        summary: 'Missing kill finding.',
        findings: [],
        metrics: baseMetrics,
      }).success,
    ).toBe(false);

    // Reject non-KILL verdict when KILL finding is present
    expect(
      RubFakeVerdictSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-kill-mismatch',
        action: 'PASS',
        priorScore: 0.5,
        scoreDelta: 0,
        summary: 'Should have been KILL.',
        findings: [
          {
            ruleId: 'RF_KILL_SNAPSHOT_ASSERTION',
            severity: 'KILL',
            weight: 0,
            message: 'Snapshot assertion detected.',
          },
        ],
        metrics: baseMetrics,
      }).success,
    ).toBe(false);

    // Threshold enforcement for BOOST / DOWNRANK / PASS
    expect(
      RubFakeVerdictSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-boost-valid',
        action: 'BOOST',
        priorScore: 0.8,
        scoreDelta: 0.3,
        summary: 'Boosted clean public contract.',
        findings: [
          {
            ruleId: 'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
            severity: 'BOOST',
            weight: 0.2,
            message: 'Clean public assertion.',
          },
          {
            ruleId: 'RF_BOOST_DIRECT_DIFF_SYMBOL_IMPORT',
            severity: 'BOOST',
            weight: 0.1,
            message: 'Direct import.',
          },
        ],
        metrics: baseMetrics,
      }).success,
    ).toBe(true);

    expect(
      RubFakeVerdictSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-pass-out-of-band',
        action: 'PASS',
        priorScore: 0.7,
        scoreDelta: 0.2,
        summary: 'PASS should have been BOOST.',
        findings: [
          {
            ruleId: 'RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION',
            severity: 'BOOST',
            weight: 0.2,
            message: 'Clean public assertion.',
          },
        ],
        metrics: baseMetrics,
      }).success,
    ).toBe(false);
  });

  it('enforces CandidateAssessmentSchema invariants', () => {
    const validVote = {
      judgeId: 'openai:gpt-5',
      provider: 'openai',
      model: 'gpt-5',
      label: 'TRUE_REGRESSION' as const,
      regressionProbability: 0.9,
      severity: 'HIGH' as const,
      rationale: 'Unintended regression on empty token.',
      citedRubFakeRules: ['RF_BOOST_CLEAN_PUBLIC_CONTRACT_ASSERTION' as const],
      parseStatus: 'OK' as const,
      latencyMs: 120,
    };

    expect(
      CandidateAssessmentSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-1',
        decision: 'SURFACE_CATCH',
        finalScore: 0.85,
        meanJudgeProbability: 0.9,
        voteSpread: 0,
        majorityLabel: 'TRUE_REGRESSION',
        ensembleStatus: 'OK',
        rubFakeAction: 'BOOST',
        rubFakePriorScore: 0.8,
        votes: [validVote],
        assessedAt: new Date().toISOString(),
      }).success,
    ).toBe(true);

    // Reject SURFACE_CATCH when RubFake action is KILL
    expect(
      CandidateAssessmentSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-kill',
        decision: 'SURFACE_CATCH',
        finalScore: 0.85,
        meanJudgeProbability: 0.9,
        voteSpread: 0,
        majorityLabel: 'TRUE_REGRESSION',
        ensembleStatus: 'OK',
        rubFakeAction: 'KILL',
        rubFakePriorScore: 0,
        votes: [validVote],
        assessedAt: new Date().toISOString(),
      }).success,
    ).toBe(false);

    // Reject SURFACE_CATCH when majorityLabel is not TRUE_REGRESSION
    expect(
      CandidateAssessmentSchema.safeParse({
        schemaVersion: '1.0',
        candidateId: 'cand-intentional',
        decision: 'SURFACE_CATCH',
        finalScore: 0.75,
        meanJudgeProbability: 0.75,
        voteSpread: 0,
        majorityLabel: 'INTENTIONAL_CHANGE',
        ensembleStatus: 'OK',
        rubFakeAction: 'PASS',
        rubFakePriorScore: 0.5,
        votes: [{ ...validVote, label: 'INTENTIONAL_CHANGE' }],
        assessedAt: new Date().toISOString(),
      }).success,
    ).toBe(false);
  });
});

describe('LlmClient adapters', () => {
  it('formats requests and parses responses for OpenAI-compatible, Anthropic, and Gemini clients', async () => {
    const openaiClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'gpt-test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-test',
            choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 8 },
          }),
          { status: 200 },
        ),
    });
    const oaiRes = await openaiClient.complete({
      model: 'gpt-test',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      jsonMode: true,
    });
    expect(oaiRes.content).toBe('{"ok":true}');
    expect(oaiRes.usage).toEqual({ inputTokens: 12, outputTokens: 8 });

    const anthropicClient = new AnthropicLlmClient({
      apiKey: 'ant-test',
      defaultModel: 'claude-test',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'claude-test',
            content: [{ type: 'text', text: '{"ok":"anthropic"}' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 20, output_tokens: 10 },
          }),
          { status: 200 },
        ),
    });
    const antRes = await anthropicClient.complete({
      model: 'claude-test',
      systemPrompt: 'sys',
      userPrompt: 'usr',
    });
    expect(antRes.content).toBe('{"ok":"anthropic"}');
    expect(antRes.usage).toEqual({ inputTokens: 20, outputTokens: 10 });

    let gemUrl = '';
    let gemApiKeyHeader = '';
    const geminiClient = new GeminiLlmClient({
      apiKey: 'gem-test',
      defaultModel: 'gemini-test',
      fetchImpl: async (input, init) => {
        gemUrl = String(input);
        gemApiKeyHeader = String(
          (init?.headers as Record<string, string> | undefined)?.['x-goog-api-key'] ?? '',
        );
        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: '{"ok":"gemini"}' }] }, finishReason: 'STOP' },
            ],
            usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 6 },
          }),
          { status: 200 },
        );
      },
    });
    const gemRes = await geminiClient.complete({
      model: 'gemini-test',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      jsonMode: true,
    });
    expect(gemUrl).not.toContain('gem-test');
    expect(gemApiKeyHeader).toBe('gem-test');
    expect(gemRes.content).toBe('{"ok":"gemini"}');
    expect(gemRes.usage).toEqual({ inputTokens: 15, outputTokens: 6 });

    // Contextual error wrapping includes provider + model when fetch rejects/aborts
    const abortClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'deepseek-test',
      providerName: 'openrouter',
      defaultTimeoutMs: 5000,
      fetchImpl: async () => {
        throw new Error('The operation was aborted due to timeout');
      },
    });
    await expect(
      abortClient.complete({ model: 'deepseek-test', systemPrompt: 's', userPrompt: 'u' }),
    ).rejects.toThrow(
      /\[openrouter:deepseek-test\] LLM request failed after \d+ms: The operation was aborted/,
    );

    // Body-read timeout (after 200 OK headers) must also be wrapped with provider + model context
    const bodyAbortClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'deepseek-test',
      providerName: 'openrouter',
      fetchImpl: async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('The operation was aborted due to timeout');
          },
          text: async () => '',
        }) as unknown as Response,
    });
    await expect(
      bodyAbortClient.complete({ model: 'deepseek-test', systemPrompt: 's', userPrompt: 'u' }),
    ).rejects.toThrow(
      /\[openrouter:deepseek-test\] LLM request failed after \d+ms: The operation was aborted/,
    );

    // supportsJsonMode: false omits response_format and extraBody merges custom fields
    let capturedBody = '';
    const noJsonModeClient = new OpenAiCompatibleLlmClient({
      apiKey: 'sk-test',
      defaultModel: 'deepseek-test',
      providerName: 'openrouter',
      supportsJsonMode: false,
      extraBody: { reasoning: { max_tokens: 2000 } },
      fetchImpl: async (_url, init) => {
        capturedBody = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            model: 'deepseek-test',
            choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        );
      },
    });
    await noJsonModeClient.complete({
      model: 'deepseek-test',
      systemPrompt: 's',
      userPrompt: 'u',
      jsonMode: true,
    });
    const parsedReq = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(parsedReq).not.toHaveProperty('response_format');
    expect(parsedReq.reasoning).toEqual({ max_tokens: 2000 });
  });

  it('supports MockLlmClient and ReplayLlmClient deterministically', async () => {
    const mock = new MockLlmClient((req) => `echo:${req.userPrompt}`);
    const r1 = await mock.complete({ model: 'm', systemPrompt: 's', userPrompt: 'hello' });
    expect(r1.content).toBe('echo:hello');
    expect(mock.calls).toHaveLength(1);

    const replay = new ReplayLlmClient(['first', 'second']);
    expect(
      (await replay.complete({ model: 'r', systemPrompt: 's', userPrompt: '1' })).content,
    ).toBe('first');
    expect(
      (await replay.complete({ model: 'r', systemPrompt: 's', userPrompt: '2' })).content,
    ).toBe('second');
    await expect(
      replay.complete({ model: 'r', systemPrompt: 's', userPrompt: '3' }),
    ).rejects.toThrow(/Exhausted all 2 recorded LLM responses/);
  });
});
