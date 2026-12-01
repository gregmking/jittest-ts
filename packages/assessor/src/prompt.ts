import { z } from 'zod';
import {
  JudgeLabelSchema,
  JudgeSeveritySchema,
  RubFakeRuleIdSchema,
  type CandidateVerificationReceipt,
  type DiffContextBundle,
  type GeneratedCandidate,
  type JudgeLabel,
  type JudgeSeverity,
  type RubFakeRuleId,
  type RubFakeVerdict,
} from '@jittest-ts/core';

export interface BuildAssessorPromptInput {
  candidate: GeneratedCandidate;
  receipt: CandidateVerificationReceipt;
  rubFake: RubFakeVerdict;
  diffContext: DiffContextBundle;
}

function formatDiffSummary(diffContext: DiffContextBundle): string {
  const parts: string[] = [];
  for (const file of diffContext.changedFiles) {
    if (file.category !== 'source') continue;
    const hunks = file.hunks
      .map((h) => {
        const lines = [
          `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`,
          ...h.removedLines.map((l) => `- ${l}`),
          ...h.addedLines.map((l) => `+ ${l}`),
        ];
        return lines.join('\n');
      })
      .join('\n');
    parts.push(`### ${file.path} (${file.status})\n\`\`\`diff\n${hunks}\n\`\`\``);
  }
  return parts.join('\n\n') || '(no source hunks)';
}

function formatHeadFailure(receipt: CandidateVerificationReceipt): string {
  const head = receipt.headRuns[0];
  if (!head) return '(no head run recorded)';
  const lines = [
    `Outcome: ${head.outcome} (verified across ${receipt.determinism.runsPerRevision} deterministic run(s) per revision)`,
  ];
  for (const err of head.errors.slice(0, 3)) {
    lines.push(`- ${err.name} [${err.classification}]: ${err.message}`);
    if (err.expected !== undefined || err.actual !== undefined) {
      lines.push(`  expected=${err.expected ?? 'n/a'} | actual=${err.actual ?? 'n/a'}`);
    }
    if (err.topUserFrame) {
      lines.push(
        `  topUserFrame=${err.topUserFrame.filePath}:${err.topUserFrame.line ?? '?'} (${err.topUserFrame.functionName ?? 'anonymous'})`,
      );
    }
  }
  return lines.join('\n');
}

function formatRubFake(rubFake: RubFakeVerdict): string {
  const lines = [
    `Action: ${rubFake.action} | priorScore=${rubFake.priorScore.toFixed(2)} | scoreDelta=${rubFake.scoreDelta >= 0 ? '+' : ''}${rubFake.scoreDelta.toFixed(2)}`,
    `Summary: ${rubFake.summary}`,
  ];
  if (rubFake.findings.length > 0) {
    for (const f of rubFake.findings) {
      lines.push(`- [${f.severity}] ${f.ruleId} (weight=${f.weight}): ${f.message}`);
    }
  }
  return lines.join('\n');
}

/**
 * Builds the grounded semantic judge dossier prompt (ADR-007).
 */
export function buildAssessorPrompt(input: BuildAssessorPromptInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const { candidate, receipt, rubFake, diffContext } = input;

  const systemPrompt = [
    'You are an expert TypeScript verification judge in a Catching JiTTests pipeline.',
    'A candidate test PASSED deterministically on BASE and FAILED deterministically on HEAD.',
    'Determine whether this weak catch proves a genuine unintended regression (TRUE_REGRESSION), reflects an intentional PR change (INTENTIONAL_CHANGE), is a brittle/over-specified/fake test (BRITTLE_OR_FAKE_TEST), or lacks clear evidence (UNCERTAIN).',
    'Weigh the PR intent metadata, exact diff hunks, head failure evidence, and deterministic RubFake static/trace findings.',
    'Return STRICT JSON ONLY matching:',
    '{',
    '  "label": "TRUE_REGRESSION" | "INTENTIONAL_CHANGE" | "BRITTLE_OR_FAKE_TEST" | "UNCERTAIN",',
    '  "regressionProbability": 0.0 to 1.0,',
    '  "severity": "HIGH" | "MEDIUM" | "LOW",',
    '  "rationale": "concise grounded rationale citing specific diff lines and failure evidence (<= 1000 chars)",',
    '  "citedRubFakeRules": ["RF_..."]',
    '}',
  ].join('\n');

  const meta = diffContext.changeMetadata;
  const metaSection = meta
    ? [
        meta.prTitle ? `PR Title: ${meta.prTitle}` : null,
        meta.prBody ? `PR Body:\n${meta.prBody.slice(0, 2000)}` : null,
        meta.commitMessages.length > 0
          ? `Commit Messages:\n${meta.commitMessages.map((m) => `- ${m}`).join('\n')}`
          : null,
      ]
        .filter((x): x is string => x !== null)
        .join('\n\n') || '(none provided)'
    : '(none provided)';

  const userPrompt = [
    `## PR Intent Metadata\n${metaSection}`,
    `## Source Diff Hunks\n${formatDiffSummary(diffContext)}`,
    `## Candidate Catching Test (${candidate.candidateId} | strategy=${candidate.strategy})\nTarget Symbol: ${candidate.targetSymbol ?? 'unspecified'}\nHypothesis: ${candidate.hypothesis}\n\`\`\`ts\n${candidate.code}\n\`\`\``,
    `## Dual-Revision Execution Receipt\n${formatHeadFailure(receipt)}`,
    `## Deterministic RubFake Findings\n${formatRubFake(rubFake)}`,
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}

const RawJudgeResponseSchema = z.object({
  label: JudgeLabelSchema,
  regressionProbability: z.number(),
  severity: JudgeSeveritySchema.optional(),
  rationale: z.string().min(1),
  citedRubFakeRules: z.array(z.string()).optional(),
});

export interface ParsedJudgeVote {
  label: JudgeLabel;
  regressionProbability: number;
  severity: JudgeSeverity;
  rationale: string;
  citedRubFakeRules: RubFakeRuleId[];
}

const VALID_RUBFAKE_RULES = new Set<string>(RubFakeRuleIdSchema.options);

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const taggedJsonFence = /```json\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (taggedJsonFence && taggedJsonFence[1]) {
    return taggedJsonFence[1].trim();
  }
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export function parseJudgeVoteResponse(rawContent: string): ParsedJudgeVote | null {
  try {
    const parsed = RawJudgeResponseSchema.safeParse(JSON.parse(extractJsonObject(rawContent)));
    if (!parsed.success) return null;

    const prob = Math.min(1, Math.max(0, Math.round(parsed.data.regressionProbability * 10_000) / 10_000));
    const cited = (parsed.data.citedRubFakeRules ?? []).filter((r): r is RubFakeRuleId =>
      VALID_RUBFAKE_RULES.has(r),
    );

    return {
      label: parsed.data.label,
      regressionProbability: prob,
      severity: parsed.data.severity ?? 'MEDIUM',
      rationale: parsed.data.rationale.trim().slice(0, 1200),
      citedRubFakeRules: [...new Set(cited)],
    };
  } catch {
    return null;
  }
}
