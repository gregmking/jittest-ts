import {
  CandidateVerificationReceiptSchema,
  EPHEMERAL_TEST_DIR,
  SCHEMA_VERSION,
  computeWeakCatchVerdict,
  isHeadCatchOutcome,
  joinPosix,
  toSafeCandidateId,
  type CandidateVerificationReceipt,
  type PreparedRevisions,
  type Revision,
  type RevisionExecutionReceipt,
  type SandboxBackend,
} from '@jittest-ts/core';

export interface VerifyCandidateOptions {
  backend: SandboxBackend;
  prepared: PreparedRevisions;
  candidateId: string;
  candidateCode: string;
  /** Number of additional confirmation runs after an initial weak catch (default 2 -> 3 total runs). */
  confirmationRuns?: number;
  testTimeoutMs?: number;
  processTimeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Orchestrates dual-revision candidate verification with early short-circuiting
 * and multi-run flake elimination (ADR-003).
 */
export async function verifyCandidate(
  options: VerifyCandidateOptions,
): Promise<CandidateVerificationReceipt> {
  const confirmationRuns = options.confirmationRuns ?? 2;
  const { prepared } = options;
  const candidateFilePath = joinPosix(
    prepared.packageRelativeDir,
    `${EPHEMERAL_TEST_DIR}/${toSafeCandidateId(options.candidateId)}.test.ts`,
  );

  const runOnce = (revision: Revision, runIndex: number): Promise<RevisionExecutionReceipt> =>
    options.backend.runCandidate({
      prepared,
      revision,
      candidateId: options.candidateId,
      candidateCode: options.candidateCode,
      runIndex,
      ...(options.testTimeoutMs !== undefined ? { testTimeoutMs: options.testTimeoutMs } : {}),
      ...(options.processTimeoutMs !== undefined
        ? { processTimeoutMs: options.processTimeoutMs }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });

  const baseRuns: RevisionExecutionReceipt[] = [];
  const headRuns: RevisionExecutionReceipt[] = [];

  // Run 1 on base: short-circuit immediately if base does not PASS cleanly.
  const baseRun1 = await runOnce('base', 1);
  baseRuns.push(baseRun1);

  if (baseRun1.outcome === 'PASS') {
    const headRun1 = await runOnce('head', 1);
    headRuns.push(headRun1);

    // Only run confirmation passes when Run 1 looks like a Weak Catch.
    if (isHeadCatchOutcome(headRun1.outcome) && confirmationRuns > 0) {
      for (let i = 2; i <= confirmationRuns + 1; i++) {
        const bRun = await runOnce('base', i);
        baseRuns.push(bRun);
        const hRun = await runOnce('head', i);
        headRuns.push(hRun);

        // Early stop on flake or sandbox violation during confirmation
        if (bRun.outcome !== 'PASS' || hRun.outcome !== headRun1.outcome) {
          break;
        }
      }
    }
  }

  const verdictRes = computeWeakCatchVerdict(baseRuns, headRuns);

  return CandidateVerificationReceiptSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    candidateId: options.candidateId,
    candidateFilePath,
    baseSha: prepared.baseSha,
    headSha: prepared.headSha,
    backend: options.backend.name,
    verdict: verdictRes.verdict,
    verdictReason: verdictRes.reason,
    determinism: {
      runsPerRevision: baseRuns.length,
      baseConsistent: verdictRes.baseConsistent,
      headConsistent: verdictRes.headConsistent,
    },
    baseRuns,
    headRuns,
    environment: {
      installStrategy: prepared.installStrategy,
      lockfileChanged: prepared.lockfileChanged,
      isolation: prepared.isolation,
      ...prepared.environmentDetails,
    },
    verifiedAt: new Date().toISOString(),
  });
}
