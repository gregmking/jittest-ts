import path from 'node:path';
import {
  EPHEMERAL_TEST_DIR,
  joinPosix,
  isWithin,
  moduleStem,
  normalizeFilePath,
  parseStackFrames,
  pathEndsWithSegment,
  stripModuleExtension,
  trimSlashes,
  type CandidateVerificationReceipt,
  type ChangedFile,
  type ChangedSymbol,
  type DiffContextBundle,
  type StackFrame,
} from '@jittest-ts/core';
import type { AstAnalysisResult } from './ast-analyzer.js';

/**
 * Checks whether an import/mock specifier matches a repository changed source file path
 * (handling relative imports, `.js` -> `.ts` ESM extensions, and nested monorepo paths).
 */
export function specifierMatchesChangedFile(
  specifier: string,
  changedFilePath: string,
  packageRelativeDir?: string,
): boolean {
  const changedNoExt = stripModuleExtension(normalizeFilePath(changedFilePath)).toLowerCase();
  const specNoExt = stripModuleExtension(normalizeFilePath(specifier)).toLowerCase();

  if (specNoExt === changedNoExt) return true;

  // Strip leading ./ and ../ segments for suffix matching against repo-relative changed path
  const cleanedSpec = specNoExt.replace(/^(?:\.\.?\/)+/, '');
  if (cleanedSpec.length === 0) return false;
  const isBareIndex = cleanedSpec === 'index';

  const matchesWithin = (candidate: string): boolean =>
    candidate === cleanedSpec || (!isBareIndex && candidate.endsWith(`/${cleanedSpec}`));

  if (matchesWithin(changedNoExt)) return true;

  if (packageRelativeDir) {
    const pkgPrefix = `${trimSlashes(packageRelativeDir).toLowerCase()}/`;
    if (changedNoExt.startsWith(pkgPrefix) && matchesWithin(changedNoExt.slice(pkgPrefix.length))) {
      return true;
    }
  }
  return false;
}

/**
 * Directory a relative barrel import (`..`, `../src`, `../src/index.js`) resolves to when
 * imported from `<package>/__ephemeral_catch__/`, as a repo-relative POSIX path; `null` for
 * non-barrel or out-of-repo specifiers.
 */
export function resolveRelativeBarrelDir(
  specifier: string,
  packageRelativeDir: string,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const spec = normalizeFilePath(specifier);
  const fromDir = joinPosix(trimSlashes(packageRelativeDir), EPHEMERAL_TEST_DIR);
  const resolved = path.posix.normalize(path.posix.join(fromDir, stripModuleExtension(spec)));
  if (resolved === '..' || resolved.startsWith('../')) return null;
  const normalized = resolved === '.' ? '' : resolved;

  const isDirectorySpecifier =
    spec === '.' ||
    spec === '..' ||
    spec.endsWith('/.') ||
    spec.endsWith('/..') ||
    spec.endsWith('/');
  if (isDirectorySpecifier) return trimSlashes(normalized);
  if (moduleStem(spec).toLowerCase() !== 'index') return null;
  const dir = path.posix.dirname(normalized);
  return dir === '.' ? '' : dir;
}

function owningPackageForPackageImport(
  specifier: string,
  diffContext: DiffContextBundle,
): string | null {
  for (const pkg of diffContext.owningPackages) {
    if (!pkg.name) continue;
    if (specifier === pkg.name || specifier.startsWith(`${pkg.name}/`)) return pkg.relativeRootDir;
  }
  return null;
}

/**
 * Directory scope an import exposes: a relative barrel's directory or an owning package's root.
 * `null` when the specifier is neither.
 */
export function importScopeDir(
  specifier: string,
  diffContext: DiffContextBundle,
  packageRelativeDir: string,
): string | null {
  return specifier.startsWith('.')
    ? resolveRelativeBarrelDir(specifier, packageRelativeDir)
    : owningPackageForPackageImport(specifier, diffContext);
}

/**
 * Checks whether an import specifier targets an owning package directly (e.g. 'zod' or
 * '@org/pkg/subpath') or a local barrel (`../index.js`, `../src`) whose directory contains at
 * least one changed source file.
 */
export function isOwningPackageOrBarrelImport(
  specifier: string,
  diffContext: DiffContextBundle,
  packageRelativeDir = '',
): boolean {
  const scope = importScopeDir(specifier, diffContext, packageRelativeDir);
  if (scope === null) return false;
  if (!specifier.startsWith('.')) return true;
  return diffContext.changedFiles.some((f) => f.category === 'source' && isWithin(scope, f.path));
}

export function framePathMatchesChangedFile(
  frameFilePath: string,
  changedFilePath: string,
): boolean {
  return pathEndsWithSegment(frameFilePath, changedFilePath);
}

/** Deduplicated head-failure frames from every error's top frame and raw stack. */
export function extractHeadErrorFrames(receipt: CandidateVerificationReceipt): StackFrame[] {
  const frames: StackFrame[] = [];
  const headRun = receipt.headRuns[0];
  if (!headRun) return frames;

  const seen = new Set<string>();
  const pushFrame = (f: StackFrame): void => {
    const key = `${normalizeFilePath(f.filePath).toLowerCase()}:${f.line ?? 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    frames.push(f);
  };

  for (const err of headRun.errors) {
    if (err.topUserFrame) pushFrame(err.topUserFrame);
    if (err.rawStack) {
      for (const frame of parseStackFrames(err.rawStack)) {
        const { column: _column, ...withoutColumn } = frame;
        pushFrame(withoutColumn);
      }
    }
  }

  return frames;
}

export function isLineInChangedHunkOrSymbol(
  file: ChangedFile,
  line: number,
  changedSymbols: readonly ChangedSymbol[],
  tolerance = 3,
): boolean {
  for (const hunk of file.hunks) {
    const start = Math.max(1, hunk.newStart - tolerance);
    const end = Math.max(hunk.newStart, hunk.newStart + Math.max(hunk.newCount, 1) - 1) + tolerance;
    if (line >= start && line <= end) return true;
  }

  const filePath = normalizeFilePath(file.path).toLowerCase();
  return changedSymbols.some(
    (sym) =>
      normalizeFilePath(sym.filePath).toLowerCase() === filePath &&
      sym.headRange !== undefined &&
      line >= sym.headRange.start &&
      line <= sym.headRange.end,
  );
}

export interface DiffCouplingResult {
  changedSourceFiles: ChangedFile[];
  matchedChangedFiles: string[];
  importedChangedFiles: string[];
  hasBarrelOrPackageImport: boolean;
  /** Changed symbols targeted by the candidate. */
  targetedSymbols: ChangedSymbol[];
  /** Changed symbols imported by name (or via namespace/barrel + reference) from their own module. */
  directlyImportedEligibleSymbols: ChangedSymbol[];
  /** Non-node_modules, non-candidate head failure frames matching a changed source file. */
  headFramesInChangedFiles: { frame: StackFrame; file: ChangedFile }[];
  /** Whether the candidate has any valid coupling to the diff. */
  isCoupledToDiff: boolean;
}

function isNonSutSpecifier(specifier: string): boolean {
  return specifier === 'vitest' || specifier.startsWith('node:');
}

export function analyzeDiffCoupling(
  ast: AstAnalysisResult,
  receipt: CandidateVerificationReceipt,
  diffContext: DiffContextBundle,
  packageRelativeDir?: string,
): DiffCouplingResult {
  const pkgRel = packageRelativeDir ?? diffContext.owningPackages[0]?.relativeRootDir ?? '';
  const changedSourceFiles = diffContext.changedFiles.filter((f) => f.category === 'source');
  const importedChangedFilesSet = new Set<string>();
  const matchedChangedFilesSet = new Set<string>();
  const importScopes: string[] = [];
  let hasBarrelOrPackageImport = false;

  for (const imp of ast.imports) {
    for (const file of changedSourceFiles) {
      if (specifierMatchesChangedFile(imp.specifier, file.path, packageRelativeDir)) {
        importedChangedFilesSet.add(file.path);
        matchedChangedFilesSet.add(file.path);
      }
    }
    if (isOwningPackageOrBarrelImport(imp.specifier, diffContext, pkgRel)) {
      hasBarrelOrPackageImport = true;
      const scope = importScopeDir(imp.specifier, diffContext, pkgRel);
      if (scope !== null) importScopes.push(scope);
    }
  }

  const headFramesInChangedFiles: { frame: StackFrame; file: ChangedFile }[] = [];
  for (const frame of extractHeadErrorFrames(receipt)) {
    if (frame.isNodeModules || frame.isInsideCandidateTest) continue;
    for (const file of changedSourceFiles) {
      if (framePathMatchesChangedFile(frame.filePath, file.path)) {
        headFramesInChangedFiles.push({ frame, file });
        matchedChangedFilesSet.add(file.path);
      }
    }
  }

  // Imported name -> specifiers it was imported from (so a same-named export from an
  // unrelated module never counts as targeting a changed symbol).
  const importSpecifiersByName = new Map<string, string[]>();
  const addImportedName = (name: string, specifier: string): void => {
    const list = importSpecifiersByName.get(name) ?? [];
    list.push(specifier);
    importSpecifiersByName.set(name, list);
  };
  for (const imp of ast.imports) {
    if (isNonSutSpecifier(imp.specifier)) continue;
    for (const ni of imp.namedImports) addImportedName(ni.imported, imp.specifier);
    if (imp.defaultLocal) addImportedName(imp.defaultLocal, imp.specifier);
  }

  const exposesFile = (filePath: string): boolean =>
    importedChangedFilesSet.has(filePath) ||
    importScopes.some((scope) => isWithin(scope, filePath));
  const importedFromSymbolModule = (name: string, sym: ChangedSymbol): boolean =>
    (importSpecifiersByName.get(name) ?? []).some(
      (spec) =>
        specifierMatchesChangedFile(spec, sym.filePath, packageRelativeDir) ||
        (importScopeDir(spec, diffContext, pkgRel) !== null &&
          isWithin(importScopeDir(spec, diffContext, pkgRel)!, sym.filePath)),
    );

  const targetedSymbols: ChangedSymbol[] = [];
  const directlyImportedEligibleSymbols: ChangedSymbol[] = [];

  for (const sym of diffContext.changedSymbols) {
    const dotIdx = sym.qualifiedName.indexOf('.');
    const parentClass = dotIdx !== -1 ? sym.qualifiedName.slice(0, dotIdx) : undefined;
    const fileExposed = exposesFile(sym.filePath);

    let isDirectlyImported = false;
    let isTargeted = false;

    if (parentClass) {
      const parentImported = importedFromSymbolModule(parentClass, sym);
      const memberReferenced = ast.referencedNames.has(sym.name);
      const parentReferenced = ast.referencedNames.has(parentClass);
      if (parentImported && memberReferenced) {
        isDirectlyImported = true;
        isTargeted = true;
      } else if ((fileExposed && memberReferenced) || (parentImported && parentReferenced)) {
        isTargeted = true;
      }
    } else if (
      importedFromSymbolModule(sym.name, sym) ||
      (fileExposed && ast.referencedNames.has(sym.name))
    ) {
      isDirectlyImported = true;
      isTargeted = true;
    }

    if (isTargeted) {
      targetedSymbols.push(sym);
      matchedChangedFilesSet.add(sym.filePath);
    }
    if (
      isDirectlyImported &&
      sym.exported &&
      sym.eligibleForCatchingTest &&
      !sym.signatureChanged
    ) {
      directlyImportedEligibleSymbols.push(sym);
    }
  }

  const isCoupledToDiff =
    changedSourceFiles.length === 0 ||
    importedChangedFilesSet.size > 0 ||
    hasBarrelOrPackageImport ||
    targetedSymbols.length > 0 ||
    headFramesInChangedFiles.length > 0;

  return {
    changedSourceFiles,
    matchedChangedFiles: [...matchedChangedFilesSet].sort(),
    importedChangedFiles: [...importedChangedFilesSet].sort(),
    hasBarrelOrPackageImport,
    targetedSymbols,
    directlyImportedEligibleSymbols,
    headFramesInChangedFiles,
    isCoupledToDiff,
  };
}
