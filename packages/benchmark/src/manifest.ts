import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const BenchmarkLabelSchema = z.enum(['bug_introducing', 'clean_change']);
export type BenchmarkLabel = z.infer<typeof BenchmarkLabelSchema>;

export const ConstructionMethodSchema = z.enum([
  'true_historical_bug',
  'reverted_fix_proxy',
  'intentional_bugfix',
  'clean_refactor',
  'clean_feature',
]);
export type ConstructionMethod = z.infer<typeof ConstructionMethodSchema>;

export const BenchmarkSplitSchema = z.enum(['dev', 'eval']);
export type BenchmarkSplit = z.infer<typeof BenchmarkSplitSchema>;

/** File-system-safe stem for a case's checkpoint/recording files (one definition, D23). */
export function caseFileStem(caseId: string): string {
  return caseId.replace(/[^A-Za-z0-9._-]/g, '_');
}

const POSITIVE_METHODS = new Set<ConstructionMethod>(['true_historical_bug', 'reverted_fix_proxy']);

export const BenchmarkRepoSpecSchema = z.object({
  id: z.string().min(1),
  url: z.string().min(1),
  defaultPackage: z.string().optional(),
});
export type BenchmarkRepoSpec = z.infer<typeof BenchmarkRepoSpecSchema>;

export const BenchmarkCaseSchema = z
  .object({
    id: z.string().min(1),
    repoId: z.string().min(1),
    baseSha: z.string().min(4),
    headSha: z.string().min(4),
    packageRelativeDir: z.string().optional(),
    label: BenchmarkLabelSchema,
    constructionMethod: ConstructionMethodSchema,
    split: BenchmarkSplitSchema,
    prTitle: z.string().min(1),
    prBody: z.string().optional(),
    /** Optional ground-truth regression test path (for catchability pre-validation). */
    groundTruthTestPath: z.string().min(1).optional(),
    /** Optional git ref holding the ground-truth regression test file (defaults to baseSha for proxy cases). */
    groundTruthTestRef: z.string().min(4).optional(),
    notes: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.baseSha === c.headSha) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['headSha'],
        message: 'headSha must differ from baseSha',
      });
    }
    const isPosMethod = POSITIVE_METHODS.has(c.constructionMethod);
    if (c.label === 'bug_introducing' && !isPosMethod) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['constructionMethod'],
        message: `Positive label "bug_introducing" cannot use negative constructionMethod "${c.constructionMethod}"`,
      });
    }
    if (c.label === 'clean_change' && isPosMethod) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['constructionMethod'],
        message: `Negative label "clean_change" cannot use positive constructionMethod "${c.constructionMethod}"`,
      });
    }
  });
export type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>;

export const BenchmarkManifestSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    name: z.string().min(1),
    description: z.string().optional(),
    repos: z.array(BenchmarkRepoSpecSchema).min(1),
    cases: z.array(BenchmarkCaseSchema).min(1),
  })
  .superRefine((manifest, ctx) => {
    const repoIds = new Set<string>();
    for (const [idx, repo] of manifest.repos.entries()) {
      if (repoIds.has(repo.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['repos', idx, 'id'],
          message: `Duplicate repo id "${repo.id}"`,
        });
      }
      repoIds.add(repo.id);
    }

    const caseIds = new Set<string>();
    const stems = new Map<string, string>();
    const commitPairSplit = new Map<string, { split: BenchmarkSplit; caseId: string }>();

    for (const [idx, c] of manifest.cases.entries()) {
      if (caseIds.has(c.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', idx, 'id'],
          message: `Duplicate case id "${c.id}"`,
        });
      }
      caseIds.add(c.id);

      // Distinct ids must not share checkpoint files (e.g. `a/b` and `a_b`) (B32).
      const stem = caseFileStem(c.id);
      const stemOwner = stems.get(stem);
      if (stemOwner !== undefined && stemOwner !== c.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', idx, 'id'],
          message: `Case id "${c.id}" maps to the same file stem "${stem}" as "${stemOwner}"`,
        });
      }
      stems.set(stem, c.id);

      if (!repoIds.has(c.repoId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', idx, 'repoId'],
          message: `Unknown repoId "${c.repoId}" (not declared in manifest.repos)`,
        });
      }

      // Prevent dev/eval leakage even when the same commit pair appears forward and reversed.
      const pairKey = `${c.repoId}::${[c.baseSha, c.headSha].sort().join('..')}`;
      const prev = commitPairSplit.get(pairKey);
      if (prev && prev.split !== c.split) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', idx, 'split'],
          message: `Split leakage: commit pair ${pairKey} appears in both "${prev.split}" (${prev.caseId}) and "${c.split}" (${c.id})`,
        });
      } else if (!prev) {
        commitPairSplit.set(pairKey, { split: c.split, caseId: c.id });
      }
    }
  });
export type BenchmarkManifest = z.infer<typeof BenchmarkManifestSchema>;

export interface ManifestSummary {
  totalCases: number;
  byLabel: Record<BenchmarkLabel, number>;
  bySplit: Record<BenchmarkSplit, number>;
  byMethod: Partial<Record<ConstructionMethod, number>>;
  byRepo: Record<string, number>;
  warnings: string[];
}

export function summarizeManifest(manifest: BenchmarkManifest): ManifestSummary {
  const byLabel: Record<BenchmarkLabel, number> = { bug_introducing: 0, clean_change: 0 };
  const bySplit: Record<BenchmarkSplit, number> = { dev: 0, eval: 0 };
  const byMethod: Partial<Record<ConstructionMethod, number>> = {};
  const byRepo: Record<string, number> = {};

  for (const c of manifest.cases) {
    byLabel[c.label] += 1;
    bySplit[c.split] += 1;
    byMethod[c.constructionMethod] = (byMethod[c.constructionMethod] ?? 0) + 1;
    byRepo[c.repoId] = (byRepo[c.repoId] ?? 0) + 1;
  }

  const warnings: string[] = [];
  if (byLabel.bug_introducing === 0 || byLabel.clean_change === 0) {
    warnings.push(
      'Manifest is single-class; both bug_introducing and clean_change cases are needed.',
    );
  } else {
    const posRatio = byLabel.bug_introducing / manifest.cases.length;
    if (posRatio < 0.3 || posRatio > 0.7) {
      warnings.push(
        `Class imbalance detected: ${(posRatio * 100).toFixed(1)}% bug_introducing (target ~50%).`,
      );
    }
  }
  if (bySplit.dev === 0 || bySplit.eval === 0) {
    warnings.push('Manifest should contain both "dev" and "eval" splits for held-out calibration.');
  }

  return {
    totalCases: manifest.cases.length,
    byLabel,
    bySplit,
    byMethod,
    byRepo,
    warnings,
  };
}

export interface CaseFilterOptions {
  split?: BenchmarkSplit | 'all';
  pattern?: string;
}

export function filterManifestCases(
  manifest: BenchmarkManifest,
  options: CaseFilterOptions = {},
): BenchmarkCase[] {
  const split = options.split ?? 'all';
  const needle = options.pattern?.trim().toLowerCase();

  return manifest.cases.filter((c) => {
    if (split !== 'all' && c.split !== split) return false;
    if (!needle) return true;
    return (
      c.id.toLowerCase().includes(needle) ||
      c.repoId.toLowerCase().includes(needle) ||
      c.label.toLowerCase().includes(needle) ||
      c.constructionMethod.toLowerCase().includes(needle)
    );
  });
}

export async function loadBenchmarkManifest(manifestPath: string): Promise<BenchmarkManifest> {
  const abs = path.resolve(manifestPath);
  const raw = await fs.readFile(abs, 'utf8');
  let json: unknown;
  try {
    json = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`Invalid JSON in benchmark manifest "${abs}": ${(err as Error).message}`, {
      cause: err,
    });
  }
  const parsed = BenchmarkManifestSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid benchmark manifest "${abs}": ${issues}`);
  }
  return parsed.data;
}
