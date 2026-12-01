import type {
  CandidateVerificationReceipt,
  ChangedFile,
  ChangedSymbol,
  DiffContextBundle,
  StackFrame,
} from '@jittest-ts/core';
import type { AstAnalysisResult } from './ast-analyzer.js';

export function normalizePosix(p: string): string {
  return p.replace(/^file:\/\/\/?/i, '').replaceAll('\\', '/');
}

export function stripSourceExtension(p: string): string {
  return p.replace(/\.[cm]?[jt]sx?$/, '');
}

export function getModuleStem(posixPath: string): string {
  const norm = normalizePosix(posixPath);
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  return stripSourceExtension(base);
}

function isBarrelImportSpecifier(specifier: string): boolean {
  const norm = normalizePosix(specifier);
  if (norm === '.' || norm === '..' || norm.endsWith('/.') || norm.endsWith('/..')) {
    return true;
  }
  const stem = getModuleStem(norm).toLowerCase();
  return stem === 'index';
}

/**
 * Checks whether an import/mock specifier matches a repository changed source file path
 * (handling relative imports, `.js` -> `.ts` ESM extensions, and nested monorepo paths).
 */
export function specifierMatchesChangedFile(
  specifier: string,
  changedFilePath: string,
  packageRelativeDir?: string,
): boolean {
  const normSpec = normalizePosix(specifier);
  const normChanged = normalizePosix(changedFilePath);
  const changedNoExt = stripSourceExtension(normChanged).toLowerCase();
  const specNoExt = stripSourceExtension(normSpec).toLowerCase();

  if (specNoExt === changedNoExt) return true;

  // Strip leading ./ and ../ segments for suffix matching against repo-relative changed path
  const cleanedSpec = specNoExt.replace(/^(?:\.\.?\/)+/, '');
  if (cleanedSpec.length === 0) return false;

  const isBareIndex = cleanedSpec === 'index';

  if (changedNoExt === cleanedSpec || (!isBareIndex && changedNoExt.endsWith(`/${cleanedSpec}`))) {
    return true;
  }

  // If packageRelativeDir is provided, try matching relative to package root
  if (packageRelativeDir) {
    const pkgPrefix = `${normalizePosix(packageRelativeDir).replace(/\/+$/, '').toLowerCase()}/`;
    if (changedNoExt.startsWith(pkgPrefix)) {
      const withinPkg = changedNoExt.slice(pkgPrefix.length);
      if (withinPkg === cleanedSpec || (!isBareIndex && withinPkg.endsWith(`/${cleanedSpec}`))) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Checks whether an import specifier targets an owning package directly (e.g. 'zod' or '@org/pkg/subpath')
 * or a local barrel entry (`../index.js`, `../src/index.js`).
 */
export function isOwningPackageOrBarrelImport(
  specifier: string,
  diffContext: DiffContextBundle,
): boolean {
  if (specifier.startsWith('.')) {
    return isBarrelImportSpecifier(specifier);
  }
  for (const pkg of diffContext.owningPackages) {
    if (!pkg.name) continue;
    if (specifier === pkg.name || specifier.startsWith(`${pkg.name}/`)) {
      return true;
    }
  }
  return false;
}

export function framePathMatchesChangedFile(
  frameFilePath: string,
  changedFilePath: string,
): boolean {
  const normFrame = normalizePosix(frameFilePath).toLowerCase();
  const normChanged = normalizePosix(changedFilePath).toLowerCase();
  return normFrame === normChanged || normFrame.endsWith(`/${normChanged}`);
}

const RAW_STACK_FRAME_PATTERNS: readonly RegExp[] = [
  /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/,
  /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/,
  /^\s*[❯>]\s+(?:(.+?)\s+)?([^\s()]+):(\d+):(\d+)\s*$/,
];

export function extractHeadErrorFrames(receipt: CandidateVerificationReceipt): StackFrame[] {
  const frames: StackFrame[] = [];
  const headRun = receipt.headRuns[0];
  if (!headRun) return frames;

  const seen = new Set<string>();
  const pushFrame = (f: StackFrame): void => {
    const key = `${normalizePosix(f.filePath).toLowerCase()}:${f.line ?? 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    frames.push(f);
  };

  for (const err of headRun.errors) {
    if (err.topUserFrame) {
      pushFrame(err.topUserFrame);
    }
    if (!err.rawStack) continue;
    for (const rawLine of err.rawStack.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      for (const pattern of RAW_STACK_FRAME_PATTERNS) {
        const m = pattern.exec(line);
        if (!m) continue;
        let fnName: string | undefined;
        let filePath: string | undefined;
        let lineNum: number | undefined;
        if (m.length === 5) {
          fnName = m[1]?.trim() || undefined;
          filePath = m[2]?.trim();
          lineNum = Number.parseInt(m[3]!, 10);
        } else if (m.length === 4) {
          filePath = m[1]?.trim();
          lineNum = Number.parseInt(m[2]!, 10);
        }
        if (!filePath) break;
        const norm = normalizePosix(filePath);
        if (norm.startsWith('node:') || norm.startsWith('internal/')) break;
        const lower = norm.toLowerCase();
        pushFrame({
          filePath: norm,
          ...(lineNum !== undefined && Number.isFinite(lineNum) && lineNum >= 1
            ? { line: lineNum }
            : {}),
          ...(fnName !== undefined ? { functionName: fnName } : {}),
          isInsideCandidateTest:
            lower.includes('/__ephemeral_catch__/') || lower.startsWith('__ephemeral_catch__/'),
          isNodeModules: lower.includes('/node_modules/') || lower.startsWith('node_modules/'),
        });
        break;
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
    if (line >= start && line <= end) {
      return true;
    }
  }

  for (const sym of changedSymbols) {
    if (normalizePosix(sym.filePath).toLowerCase() !== normalizePosix(file.path).toLowerCase()) {
      continue;
    }
    if (sym.headRange && line >= sym.headRange.start && line <= sym.headRange.end) {
      return true;
    }
  }

  return false;
}

export interface DiffCouplingResult {
  changedSourceFiles: ChangedFile[];
  matchedChangedFiles: string[];
  importedChangedFiles: string[];
  hasBarrelOrPackageImport: boolean;
  /** Changed symbols targeted by the candidate (qualifiedName -> ChangedSymbol). */
  targetedSymbols: ChangedSymbol[];
  /** Changed symbols directly imported by name (or namespace) from the SUT. */
  directlyImportedEligibleSymbols: ChangedSymbol[];
  /** Non-node_modules, non-candidate head failure frames matching a changed source file. */
  headFramesInChangedFiles: { frame: StackFrame; file: ChangedFile }[];
  /** Whether the candidate has any valid coupling to the diff. */
  isCoupledToDiff: boolean;
}

export function analyzeDiffCoupling(
  ast: AstAnalysisResult,
  receipt: CandidateVerificationReceipt,
  diffContext: DiffContextBundle,
  packageRelativeDir?: string,
): DiffCouplingResult {
  const changedSourceFiles = diffContext.changedFiles.filter((f) => f.category === 'source');
  const importedChangedFilesSet = new Set<string>();
  const matchedChangedFilesSet = new Set<string>();
  let hasBarrelOrPackageImport = false;

  for (const imp of ast.imports) {
    for (const file of changedSourceFiles) {
      if (specifierMatchesChangedFile(imp.specifier, file.path, packageRelativeDir)) {
        importedChangedFilesSet.add(file.path);
        matchedChangedFilesSet.add(file.path);
      }
    }
    if (isOwningPackageOrBarrelImport(imp.specifier, diffContext)) {
      hasBarrelOrPackageImport = true;
    }
  }

  const headFrames = extractHeadErrorFrames(receipt);
  const headFramesInChangedFiles: { frame: StackFrame; file: ChangedFile }[] = [];
  for (const frame of headFrames) {
    if (frame.isNodeModules || frame.isInsideCandidateTest) continue;
    for (const file of changedSourceFiles) {
      if (framePathMatchesChangedFile(frame.filePath, file.path)) {
        headFramesInChangedFiles.push({ frame, file });
        matchedChangedFilesSet.add(file.path);
      }
    }
  }

  const namedImportedNames = new Set<string>();
  for (const imp of ast.imports) {
    if (imp.specifier === 'vitest' || imp.specifier.startsWith('node:')) continue;
    for (const ni of imp.namedImports) {
      namedImportedNames.add(ni.imported);
    }
    if (imp.defaultLocal) {
      namedImportedNames.add(imp.defaultLocal);
    }
  }

  const targetedSymbols: ChangedSymbol[] = [];
  const directlyImportedEligibleSymbols: ChangedSymbol[] = [];

  for (const sym of diffContext.changedSymbols) {
    const dotIdx = sym.qualifiedName.indexOf('.');
    const parentClass = dotIdx !== -1 ? sym.qualifiedName.slice(0, dotIdx) : undefined;
    const importsThisFileOrBarrel =
      importedChangedFilesSet.has(sym.filePath) || hasBarrelOrPackageImport;

    let isDirectlyImported = false;
    let isTargeted = false;

    if (parentClass) {
      const parentImported = namedImportedNames.has(parentClass);
      const memberReferenced = ast.referencedNames.has(sym.name);
      const parentReferenced = ast.referencedNames.has(parentClass);
      if (parentImported && memberReferenced) {
        isDirectlyImported = true;
        isTargeted = true;
      } else if (
        (importsThisFileOrBarrel && memberReferenced) ||
        (parentImported && parentReferenced)
      ) {
        isTargeted = true;
      }
    } else {
      const nameImported = namedImportedNames.has(sym.name);
      const nameReferenced = ast.referencedNames.has(sym.name);
      if (nameImported) {
        isDirectlyImported = true;
        isTargeted = true;
      } else if (importsThisFileOrBarrel && nameReferenced) {
        isDirectlyImported = true;
        isTargeted = true;
      }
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
