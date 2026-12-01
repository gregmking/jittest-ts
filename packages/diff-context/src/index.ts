import path from 'node:path';
import {
  DiffContextBundleSchema,
  SCHEMA_VERSION,
  isWithin,
  type ChangeMetadata,
  type DiffContextBundle,
} from '@jittest-ts/core';
import {
  getCommitMessages,
  getFileAtRevision,
  getFileAtRevisionSync,
  getRawUnifiedDiff,
  listFilesAtRevision,
  readFilesAtRevision,
  resolveCommitSha,
} from './git.js';
import { isLockfilePath, parseUnifiedDiff } from './diff-parser.js';
import { discoverOwningPackages } from './package-discovery.js';
import { analyzeTypeScriptDiff, findRelatedTestFiles, type RevisionSource } from './ts-analyzer.js';

export {
  classifyFileCategory,
  isLockfilePath,
  parseUnifiedDiff,
  unquoteGitPath,
} from './diff-parser.js';
export {
  detectPackageManager,
  discoverOwningPackages,
  findOwningPackageDir,
} from './package-discovery.js';
export {
  DEFAULT_MAX_RELATED_TESTS,
  analyzeTypeScriptDiff,
  findRelatedTestFiles,
  type AnalyzeTypeScriptDiffInput,
  type AnalyzedPackage,
  type RevisionSource,
} from './ts-analyzer.js';
export {
  getCommitMessages,
  getFileAtRevision,
  getRawUnifiedDiff,
  listFilesAtRevision,
  readFilesAtRevision,
  resolveCommitSha,
  runGit,
} from './git.js';

export interface ExtractDiffContextOptions {
  repoRoot: string;
  baseRef: string;
  headRef: string;
  prTitle?: string;
  prBody?: string;
  maxTypeSnippets?: number;
  maxRelatedTests?: number;
}

/** Files eagerly batch-read per revision so the TypeScript host rarely spawns git synchronously. */
const PREFETCH_EXT_RE = /\.(?:[cm]?tsx?|json)$/;
const MAX_PREFETCH_FILES = 8000;

function selectPrefetchPaths(files: readonly string[], packageDirs: readonly string[]): string[] {
  const selected: string[] = [];
  for (const file of files) {
    if (selected.length >= MAX_PREFETCH_FILES) break;
    if (!PREFETCH_EXT_RE.test(file) || file.split('/').includes('node_modules')) continue;
    const isRootLevel = !file.includes('/');
    if (isRootLevel || packageDirs.some((dir) => isWithin(dir, file))) selected.push(file);
  }
  return selected;
}

async function buildRevisionSource(
  repoRoot: string,
  sha: string,
  files: readonly string[],
  packageDirs: readonly string[],
): Promise<RevisionSource> {
  const fileSet = new Set(files);
  const cache = await readFilesAtRevision(repoRoot, sha, selectPrefetchPaths(files, packageDirs));
  return {
    files: fileSet,
    readFile: (rel) => {
      if (!fileSet.has(rel)) return undefined;
      const cached = cache.get(rel);
      if (cached !== undefined) return cached;
      const content = getFileAtRevisionSync(repoRoot, sha, rel);
      if (content !== undefined) cache.set(rel, content);
      return content;
    },
  };
}

/**
 * End-to-end deterministic diff-context extractor (ADR-004).
 * Reads git history directly without mutating the working tree and returns
 * a Zod-validated DiffContextBundle.
 */
export async function extractDiffContext(
  options: ExtractDiffContextOptions,
): Promise<DiffContextBundle> {
  const repoRoot = path.resolve(options.repoRoot);
  const [baseSha, headSha] = await Promise.all([
    resolveCommitSha(repoRoot, options.baseRef),
    resolveCommitSha(repoRoot, options.headRef),
  ]);

  const [rawDiff, baseRepoFileList, headRepoFileList, commitMessages] = await Promise.all([
    getRawUnifiedDiff(repoRoot, baseSha, headSha),
    listFilesAtRevision(repoRoot, baseSha),
    listFilesAtRevision(repoRoot, headSha),
    getCommitMessages(repoRoot, baseSha, headSha),
  ]);

  const changedFiles = parseUnifiedDiff(rawDiff);
  const lockfileChanged = changedFiles.some(
    (f) =>
      isLockfilePath(f.path) || (f.previousPath !== undefined && isLockfilePath(f.previousPath)),
  );

  const headRepoFiles = new Set(headRepoFileList);
  const changedSourceFiles = changedFiles.filter((f) => f.category === 'source');
  const changedSourcePaths = changedSourceFiles.map((f) => f.path);

  const readHeadFile = (relPath: string): Promise<string | undefined> =>
    getFileAtRevision(repoRoot, headSha, relPath);

  const owningPackages = await discoverOwningPackages({
    repoRoot,
    changedSourcePaths,
    repoFiles: headRepoFiles,
    readRepoFile: readHeadFile,
  });
  const packageDirs = owningPackages.map((p) => p.relativeRootDir);

  // Load changed source file contents at both revisions for dual-program TypeScript analysis.
  const baseFiles = new Map<string, string>();
  const headFiles = new Map<string, string>();
  const [baseSource, headSource] = await Promise.all([
    buildRevisionSource(repoRoot, baseSha, baseRepoFileList, packageDirs),
    buildRevisionSource(repoRoot, headSha, headRepoFileList, packageDirs),
  ]);

  for (const file of changedSourceFiles) {
    const baseRel = file.status === 'renamed' && file.previousPath ? file.previousPath : file.path;
    const baseContent = file.status === 'added' ? undefined : baseSource.readFile?.(baseRel);
    const headContent = file.status === 'deleted' ? undefined : headSource.readFile?.(file.path);
    if (baseContent !== undefined) baseFiles.set(baseRel, baseContent);
    if (headContent !== undefined) headFiles.set(file.path, headContent);
  }

  const { changedSymbols, referencedTypes } = analyzeTypeScriptDiff({
    repoRoot,
    changedFiles,
    baseFiles,
    headFiles,
    base: baseSource,
    head: headSource,
    packages: owningPackages.map((p) => ({
      relativeRootDir: p.relativeRootDir,
      ...(p.tsconfigPath !== undefined ? { tsconfigPath: p.tsconfigPath } : {}),
    })),
    ...(options.maxTypeSnippets !== undefined ? { maxTypeSnippets: options.maxTypeSnippets } : {}),
  });

  const relatedTestFiles = await findRelatedTestFiles({
    changedSourcePaths,
    repoFiles: headRepoFileList,
    readRepoFile: readHeadFile,
    ...(options.maxRelatedTests !== undefined ? { maxTotal: options.maxRelatedTests } : {}),
  });

  const changeMetadata: ChangeMetadata = {
    commitMessages,
    ...(options.prTitle !== undefined ? { prTitle: options.prTitle } : {}),
    ...(options.prBody !== undefined ? { prBody: options.prBody } : {}),
  };

  return DiffContextBundleSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    repoRoot,
    baseSha,
    headSha,
    extractedAt: new Date().toISOString(),
    changeMetadata,
    owningPackages,
    changedFiles,
    changedSymbols,
    referencedTypes,
    relatedTestFiles,
    lockfileChanged,
  });
}
