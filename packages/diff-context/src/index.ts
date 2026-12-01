import path from 'node:path';
import {
  DiffContextBundleSchema,
  type ChangeMetadata,
  type DiffContextBundle,
} from '@jittest-ts/core';
import {
  getCommitMessages,
  getFileAtRevision,
  getFileAtRevisionSync,
  getRawUnifiedDiff,
  listFilesAtRevision,
  resolveCommitSha,
} from './git.js';
import { isLockfilePath, parseUnifiedDiff } from './diff-parser.js';
import { discoverOwningPackages } from './package-discovery.js';
import { analyzeTypeScriptDiff, findRelatedTestFiles } from './ts-analyzer.js';

export { classifyFileCategory, isLockfilePath, parseUnifiedDiff } from './diff-parser.js';
export { detectPackageManager, discoverOwningPackages } from './package-discovery.js';
export { analyzeTypeScriptDiff, findRelatedTestFiles } from './ts-analyzer.js';
export {
  getCommitMessages,
  getFileAtRevision,
  getRawUnifiedDiff,
  listFilesAtRevision,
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

  const [rawDiff, headRepoFileList, commitMessages] = await Promise.all([
    getRawUnifiedDiff(repoRoot, baseSha, headSha),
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

  // Load changed source file contents at both revisions for dual-program TypeScript analysis.
  const baseFiles = new Map<string, string>();
  const headFiles = new Map<string, string>();

  await Promise.all(
    changedSourceFiles.map(async (file) => {
      const baseRel =
        file.status === 'renamed' && file.previousPath ? file.previousPath : file.path;
      const [baseContent, headContent] = await Promise.all([
        file.status === 'added'
          ? Promise.resolve(undefined)
          : getFileAtRevision(repoRoot, baseSha, baseRel),
        file.status === 'deleted'
          ? Promise.resolve(undefined)
          : getFileAtRevision(repoRoot, headSha, file.path),
      ]);
      if (baseContent !== undefined) baseFiles.set(baseRel, baseContent);
      if (headContent !== undefined) headFiles.set(file.path, headContent);
    }),
  );

  const { changedSymbols, referencedTypes } = analyzeTypeScriptDiff({
    repoRoot,
    changedFiles,
    baseFiles,
    headFiles,
    readBaseFile: (relPath) => getFileAtRevisionSync(repoRoot, baseSha, relPath),
    readHeadFile: (relPath) => getFileAtRevisionSync(repoRoot, headSha, relPath),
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
    schemaVersion: '1.0',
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
