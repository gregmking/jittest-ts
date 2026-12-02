import crypto from 'node:crypto';
import { classifyFileCategory } from '@jittest-ts/diff-context';
import { runGit } from '@jittest-ts/platform';
import {
  BenchmarkManifestSchema,
  type BenchmarkCase,
  type BenchmarkManifest,
  type BenchmarkRepoSpec,
  type BenchmarkSplit,
  type ConstructionMethod,
} from './manifest.js';

/**
 * Case mining: proposes draft benchmark cases from a local clone's mainline history.
 *
 * - Fix commits that change source and a test in the same package become positives
 *   (`reverted_fix_proxy`: base = fix, head = fix^, ground truth = the fix's test).
 * - Refactor / feature / perf commits become negatives (`clean_refactor` / `clean_feature`);
 *   optionally a few fix commits are reserved as forward `intentional_bugfix` negatives
 *   (never also used as positives, so no commit pair appears twice).
 * - Titles are label-blind by default: every case gets the same neutral template derived
 *   from the changed source paths, so the title cannot reveal the label (the v1 leak).
 *
 * Output is a draft: run `benchmark validate --verify-ground-truth` and curate before use.
 */

export type MinedTitleMode = 'neutral' | 'upstream';

export interface MinedCommitFile {
  path: string;
  added: number;
  deleted: number;
}

export interface MinedCommit {
  sha: string;
  parents: string[];
  committedAt: string;
  subject: string;
  files: MinedCommitFile[];
}

export type MinedCommitKind = 'fix' | 'refactor' | 'feature' | 'other';

export interface MineCasesOptions {
  repoPath: string;
  repo: BenchmarkRepoSpec;
  /** Only commits committed on/after this date (ISO 8601; post-cutoff guard). */
  since: string;
  until?: string | undefined;
  /** Ref whose first-parent history is mined (default `HEAD`). */
  ref?: string | undefined;
  maxPositives?: number | undefined;
  maxNegatives?: number | undefined;
  /** Fix commits reserved as forward `intentional_bugfix` negatives (default 0). */
  bugfixNegatives?: number | undefined;
  /** Fraction of cases assigned to `eval` (default 0.5), by a stable hash of repo + commit. */
  evalFraction?: number | undefined;
  titleMode?: MinedTitleMode | undefined;
  /** Upper bound on changed source files per commit (default 8). */
  maxSourceFiles?: number | undefined;
  /** Upper bound on changed source lines (added + deleted) per commit (default 400). */
  maxChangedLines?: number | undefined;
}

export interface MinedSkip {
  sha: string;
  subject: string;
  reason: string;
}

export interface MineCasesResult {
  repo: BenchmarkRepoSpec;
  cases: BenchmarkCase[];
  skipped: MinedSkip[];
  /** Commits scanned on the first-parent history in the date window. */
  scanned: number;
}

export const MINE_DEFAULTS = {
  maxPositives: 20,
  maxNegatives: 20,
  bugfixNegatives: 0,
  evalFraction: 0.5,
  titleMode: 'neutral' as MinedTitleMode,
  maxSourceFiles: 8,
  maxChangedLines: 400,
} as const;

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';

/** Parses `git log --numstat --format=%x1e%H%x1f%P%x1f%cI%x1f%s` output. */
export function parseMinedGitLog(stdout: string): MinedCommit[] {
  const commits: MinedCommit[] = [];
  for (const record of stdout.split(RECORD_SEP)) {
    if (record.trim() === '') continue;
    const newline = record.indexOf('\n');
    const header = newline === -1 ? record : record.slice(0, newline);
    const body = newline === -1 ? '' : record.slice(newline + 1);
    const [sha, parents, committedAt, ...subjectParts] = header.split(FIELD_SEP);
    if (!sha || committedAt === undefined) continue;
    const files: MinedCommitFile[] = [];
    for (const line of body.split('\n')) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (!m) continue;
      files.push({
        path: m[3]!,
        // Binary files report "-"; they never count as source or test lines.
        added: m[1] === '-' ? 0 : Number(m[1]),
        deleted: m[2] === '-' ? 0 : Number(m[2]),
      });
    }
    commits.push({
      sha,
      parents: (parents ?? '').split(' ').filter(Boolean),
      committedAt,
      subject: subjectParts.join(FIELD_SEP).trim(),
      files,
    });
  }
  return commits;
}

const SKIP_SUBJECT_RE = /^(?:revert\b|release\b|version packages\b|v?\d+\.\d+\.\d+\b|merge\b)/i;

/** Classifies a commit by its conventional-commit type (or a leading verb). */
export function classifyMinedCommit(subject: string): MinedCommitKind {
  if (SKIP_SUBJECT_RE.test(subject.trim())) return 'other';
  const conventional = /^(\w+)(?:\([^)]*\))?!?:/.exec(subject.trim());
  const type = conventional?.[1]?.toLowerCase();
  if (type !== undefined) {
    if (type === 'fix' || type === 'bugfix' || type === 'hotfix') return 'fix';
    if (type === 'refactor' || type === 'perf') return 'refactor';
    if (type === 'feat' || type === 'feature') return 'feature';
    return 'other';
  }
  if (/^fix(?:es|ed)?\b/i.test(subject.trim())) return 'fix';
  if (/^(?:refactor|simplify|extract|rename)\b/i.test(subject.trim())) return 'refactor';
  if (/^(?:add|support|implement|introduce)\b/i.test(subject.trim())) return 'feature';
  return 'other';
}

/** Deepest directory holding a `package.json` that contains `filePath` (`''` for the root). */
export function nearestPackageDir(filePath: string, packageDirs: ReadonlySet<string>): string {
  const parts = filePath.split('/');
  for (let i = parts.length - 1; i > 0; i--) {
    const dir = parts.slice(0, i).join('/');
    if (packageDirs.has(dir)) return dir;
  }
  return '';
}

/** Stable dev/eval assignment from a hash of repo + commit (no RNG, no ordering effects). */
export function assignMinedSplit(
  repoId: string,
  sha: string,
  evalFraction: number,
): BenchmarkSplit {
  const digest = crypto.createHash('sha256').update(`${repoId}:${sha}`).digest();
  const bucket = digest.readUInt32BE(0) / 0x1_0000_0000;
  return bucket < evalFraction ? 'eval' : 'dev';
}

/**
 * Label-blind title: depends only on the changed source paths, which are identical whether a
 * commit is applied forward (negative) or reversed (positive).
 */
export function neutralMinedTitle(sourcePaths: readonly string[]): string {
  const sorted = [...sourcePaths].sort();
  if (sorted.length === 1) return `Update ${sorted[0]!}`;
  const dirs = sorted.map((p) => p.split('/').slice(0, -1).join('/'));
  let common = dirs[0] ?? '';
  for (const d of dirs) {
    while (common !== '' && d !== common && !d.startsWith(`${common}/`)) {
      common = common.split('/').slice(0, -1).join('/');
    }
  }
  return common === ''
    ? `Update ${sorted.length} source files`
    : `Update ${sorted.length} files in ${common}`;
}

interface CommitShape {
  sourceFiles: MinedCommitFile[];
  testFiles: MinedCommitFile[];
  packageDir: string;
  skipReason?: string;
}

function commitShape(
  commit: MinedCommit,
  packageDirs: ReadonlySet<string>,
  limits: { maxSourceFiles: number; maxChangedLines: number },
): CommitShape {
  const sourceFiles = commit.files.filter((f) => classifyFileCategory(f.path) === 'source');
  const testFiles = commit.files.filter((f) => classifyFileCategory(f.path) === 'test');
  const packages = new Set(sourceFiles.map((f) => nearestPackageDir(f.path, packageDirs)));
  const packageDir = [...packages][0] ?? '';
  const changedLines = sourceFiles.reduce((n, f) => n + f.added + f.deleted, 0);
  const shape: CommitShape = { sourceFiles, testFiles, packageDir };
  if (sourceFiles.length === 0) return { ...shape, skipReason: 'no TypeScript source changes' };
  if (sourceFiles.length > limits.maxSourceFiles) {
    return {
      ...shape,
      skipReason: `${sourceFiles.length} source files > ${limits.maxSourceFiles}`,
    };
  }
  if (changedLines > limits.maxChangedLines) {
    return {
      ...shape,
      skipReason: `${changedLines} changed source lines > ${limits.maxChangedLines}`,
    };
  }
  if (packages.size > 1) {
    return { ...shape, skipReason: `source changes span ${packages.size} packages` };
  }
  return shape;
}

/** The changed test in the same package with the most added lines (the fix's regression test). */
function pickGroundTruthTest(
  shape: CommitShape,
  packageDirs: ReadonlySet<string>,
): MinedCommitFile | undefined {
  return shape.testFiles
    .filter((f) => f.added > 0 && nearestPackageDir(f.path, packageDirs) === shape.packageDir)
    .sort((a, b) => b.added - a.added || a.path.localeCompare(b.path))[0];
}

/** Lists every directory holding a `package.json` at `sha`. */
async function packageDirsAt(repoPath: string, sha: string): Promise<Set<string>> {
  const out = await runGit(repoPath, ['ls-tree', '-r', '--name-only', sha]);
  const dirs = new Set<string>();
  for (const line of out.split('\n')) {
    if (line === 'package.json') dirs.add('');
    else if (line.endsWith('/package.json') && !line.includes('node_modules/')) {
      dirs.add(line.slice(0, -'/package.json'.length));
    }
  }
  return dirs;
}

/** Selects up to `count` items by a stable hash order (independent of commit order). */
function stableTake<T extends { sha: string }>(
  items: readonly T[],
  count: number,
  salt: string,
): T[] {
  const key = (sha: string) => crypto.createHash('sha256').update(`${salt}:${sha}`).digest('hex');
  return [...items].sort((a, b) => key(a.sha).localeCompare(key(b.sha))).slice(0, count);
}

export async function mineBenchmarkCases(options: MineCasesOptions): Promise<MineCasesResult> {
  const cfg = {
    maxPositives: options.maxPositives ?? MINE_DEFAULTS.maxPositives,
    maxNegatives: options.maxNegatives ?? MINE_DEFAULTS.maxNegatives,
    bugfixNegatives: options.bugfixNegatives ?? MINE_DEFAULTS.bugfixNegatives,
    evalFraction: options.evalFraction ?? MINE_DEFAULTS.evalFraction,
    titleMode: options.titleMode ?? MINE_DEFAULTS.titleMode,
    maxSourceFiles: options.maxSourceFiles ?? MINE_DEFAULTS.maxSourceFiles,
    maxChangedLines: options.maxChangedLines ?? MINE_DEFAULTS.maxChangedLines,
  };
  const repoId = options.repo.id;
  const logArgs = [
    'log',
    '--first-parent',
    '--no-merges',
    '--no-renames',
    '--numstat',
    `--since=${options.since}`,
    ...(options.until !== undefined ? [`--until=${options.until}`] : []),
    '--format=%x1e%H%x1f%P%x1f%cI%x1f%s',
    options.ref ?? 'HEAD',
    '--',
  ];
  const commits = parseMinedGitLog(await runGit(options.repoPath, logArgs));
  const skipped: MinedSkip[] = [];
  const skip = (c: MinedCommit, reason: string) =>
    skipped.push({ sha: c.sha, subject: c.subject, reason });

  interface Eligible {
    sha: string;
    commit: MinedCommit;
    kind: MinedCommitKind;
    shape: CommitShape;
    groundTruth?: MinedCommitFile;
  }
  const fixes: Eligible[] = [];
  const cleans: Eligible[] = [];
  for (const commit of commits) {
    const kind = classifyMinedCommit(commit.subject);
    if (kind === 'other') {
      skip(commit, 'not a fix, refactor, or feature commit');
      continue;
    }
    if (commit.parents.length !== 1) {
      skip(commit, 'root or merge commit');
      continue;
    }
    const packageDirs = await packageDirsAt(options.repoPath, commit.sha);
    const shape = commitShape(commit, packageDirs, cfg);
    if (shape.skipReason !== undefined) {
      skip(commit, shape.skipReason);
      continue;
    }
    if (kind === 'fix') {
      const groundTruth = pickGroundTruthTest(shape, packageDirs);
      fixes.push({
        sha: commit.sha,
        commit,
        kind,
        shape,
        ...(groundTruth !== undefined ? { groundTruth } : {}),
      });
    } else {
      cleans.push({ sha: commit.sha, commit, kind, shape });
    }
  }

  // Reserve some fixes as forward negatives first, so a commit pair is never used twice.
  const reserved = new Set(
    stableTake(fixes, cfg.bugfixNegatives, `${repoId}:bugfix-negative`).map((f) => f.sha),
  );
  const positivePool = fixes.filter((f) => !reserved.has(f.sha));
  for (const f of positivePool) {
    if (f.groundTruth === undefined) skip(f.commit, 'fix has no added test lines in its package');
  }
  const positives = stableTake(
    positivePool.filter((f) => f.groundTruth !== undefined),
    cfg.maxPositives,
    `${repoId}:positive`,
  );
  const negatives = stableTake(
    [...cleans, ...fixes.filter((f) => reserved.has(f.sha))],
    cfg.maxNegatives,
    `${repoId}:negative`,
  );

  const toCase = (e: Eligible, positive: boolean): BenchmarkCase => {
    const parent = e.commit.parents[0]!;
    const method: ConstructionMethod = positive
      ? 'reverted_fix_proxy'
      : e.kind === 'fix'
        ? 'intentional_bugfix'
        : e.kind === 'refactor'
          ? 'clean_refactor'
          : 'clean_feature';
    const title =
      cfg.titleMode === 'neutral'
        ? neutralMinedTitle(e.shape.sourceFiles.map((f) => f.path))
        : positive
          ? `Revert "${e.commit.subject}"`
          : e.commit.subject;
    return {
      // Ids carry no label hint (`<repo>-<sha10>`).
      id: `${repoId}-${e.sha.slice(0, 10)}`,
      repoId,
      baseSha: positive ? e.sha : parent,
      headSha: positive ? parent : e.sha,
      ...(e.shape.packageDir !== '' ? { packageRelativeDir: e.shape.packageDir } : {}),
      label: positive ? 'bug_introducing' : 'clean_change',
      constructionMethod: method,
      split: assignMinedSplit(repoId, e.sha, cfg.evalFraction),
      prTitle: title,
      ...(positive && e.groundTruth !== undefined
        ? { groundTruthTestPath: e.groundTruth.path, groundTruthTestRef: e.sha }
        : {}),
      notes: `${positive ? 'Reversed' : 'Forward'} commit ${e.sha.slice(0, 10)} (${e.commit.subject}), committed ${e.commit.committedAt}. Mined; verify before use.`,
    };
  };

  const cases = [
    ...positives.map((p) => toCase(p, true)),
    ...negatives.map((n) => toCase(n, false)),
  ];
  cases.sort((a, b) => a.id.localeCompare(b.id));
  return { repo: options.repo, cases, skipped, scanned: commits.length };
}

export interface MergeMinedResult {
  manifest: BenchmarkManifest;
  added: number;
  /** Mined case ids left out because the id or commit pair already exists. */
  duplicates: string[];
}

/**
 * Appends mined cases to an existing manifest (or starts a new one), adding the repo spec when
 * missing and skipping cases whose id or commit pair is already present. The result is
 * schema-validated, so split leakage or id collisions fail here rather than at run time.
 */
export function mergeMinedCases(
  existing: BenchmarkManifest | undefined,
  mined: MineCasesResult,
  name = 'jittest-ts-benchmark-mined',
): MergeMinedResult {
  const base: BenchmarkManifest = existing ?? {
    schemaVersion: '1.0',
    name,
    repos: [],
    cases: [],
  };
  const repos = base.repos.some((r) => r.id === mined.repo.id)
    ? base.repos
    : [...base.repos, mined.repo];
  const ids = new Set(base.cases.map((c) => c.id));
  const pairs = new Set(
    base.cases.map((c) => `${c.repoId}::${[c.baseSha, c.headSha].sort().join('..')}`),
  );
  const duplicates: string[] = [];
  const cases = [...base.cases];
  for (const c of mined.cases) {
    const pair = `${c.repoId}::${[c.baseSha, c.headSha].sort().join('..')}`;
    if (ids.has(c.id) || pairs.has(pair)) {
      duplicates.push(c.id);
      continue;
    }
    ids.add(c.id);
    pairs.add(pair);
    cases.push(c);
  }
  if (cases.length === 0) {
    throw new Error(`No cases mined for "${mined.repo.id}" and no existing manifest to extend.`);
  }
  const manifest = BenchmarkManifestSchema.parse({ ...base, repos, cases });
  return { manifest, added: cases.length - base.cases.length, duplicates };
}
