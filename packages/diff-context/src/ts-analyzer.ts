import path from 'node:path';
import ts from 'typescript';
import {
  LIMITS,
  TRUNCATION_MARKER,
  escapeRegExp,
  isWithin,
  moduleStem,
  posixDirname,
  toPosix,
  truncate,
  type ChangedFile,
  type ChangedSymbol,
  type LineRange,
  type RelatedTestFile,
  type SymbolKind,
  type TypeDefinitionSnippet,
} from '@jittest-ts/core';
import { classifyFileCategory } from './diff-parser.js';

interface ExtractedSymbol {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  exported: boolean;
  signature: string;
  range: LineRange;
  node: ts.Node;
}

const CASE_SENSITIVE_FS = ts.sys.useCaseSensitiveFileNames;

function getLineRange(sourceFile: ts.SourceFile, node: ts.Node): LineRange {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  return { start, end: Math.max(start, end) };
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function collectReExportedNames(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        names.add(spec.propertyName?.text ?? spec.name.text);
      }
    } else if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression)) {
      names.add(stmt.expression.text);
    }
  }
  return names;
}

function computeSignature(
  node: ts.Node,
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
): string {
  try {
    const type = checker.getTypeAtLocation(node);
    const str = checker.typeToString(
      type,
      node,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    );
    if (str && str !== 'any' && str !== 'error') {
      return str.replace(/\s+/g, ' ').trim();
    }
  } catch {
    // Fall back to syntactic header extraction below
  }

  // Deterministic syntactic fallback: take declaration header up to opening body brace
  const text = node.getText(sourceFile);
  const bodyIdx = text.indexOf('{');
  const header = bodyIdx === -1 ? text : text.slice(0, bodyIdx);
  return header.replace(/\s+/g, ' ').trim();
}

function extractSymbolsFromSourceFile(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
): ExtractedSymbol[] {
  const reExported = collectReExportedNames(sourceFile);
  const symbols: ExtractedSymbol[] = [];
  const make = (
    node: ts.Node,
    name: string,
    qualifiedName: string,
    kind: SymbolKind,
    exported: boolean,
    rangeNode: ts.Node = node,
    signatureNode: ts.Node = node,
  ): ExtractedSymbol => ({
    name,
    qualifiedName,
    kind,
    exported,
    signature: computeSignature(signatureNode, checker, sourceFile),
    range: getLineRange(sourceFile, rangeNode),
    node,
  });

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      symbols.push(
        make(stmt, name, name, 'function', hasExportModifier(stmt) || reExported.has(name)),
      );
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      const classExported = hasExportModifier(stmt) || reExported.has(className);
      symbols.push(make(stmt, className, className, 'class', classExported));

      for (const member of stmt.members) {
        const kind: SymbolKind | null = ts.isMethodDeclaration(member)
          ? 'method'
          : ts.isGetAccessorDeclaration(member)
            ? 'getter'
            : ts.isSetAccessorDeclaration(member)
              ? 'setter'
              : null;
        if (kind === null || !member.name) continue;
        const memberName = member.name.getText(sourceFile);
        symbols.push(make(member, memberName, `${className}.${memberName}`, kind, classExported));
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const stmtExported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const isFn =
          decl.initializer !== undefined &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
        symbols.push(
          make(
            decl,
            name,
            name,
            isFn ? 'arrow_function' : 'variable',
            stmtExported || reExported.has(name),
            stmt,
            decl.initializer ?? decl,
          ),
        );
      }
    }
  }

  return symbols;
}

function rangesOverlap(a: LineRange, b: LineRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

function hunkToLineRange(start: number, count: number): LineRange {
  const anchor = Math.max(1, start);
  return { start: anchor, end: count === 0 ? anchor : anchor + count - 1 };
}

/** Repository view at a single revision, read hermetically from git (never the working tree). */
export interface RevisionSource {
  /** Every repo-relative POSIX path that exists at the revision (enables spawn-free `fileExists`). */
  files?: ReadonlySet<string>;
  /** Synchronous reader for repo-relative POSIX paths at the revision. */
  readFile?: (posixRelPath: string) => string | undefined;
}

function fsKey(p: string): string {
  return CASE_SENSITIVE_FS ? p : p.toLowerCase();
}

/**
 * Resolves absolute paths inside the repository (outside `node_modules`) against a git revision,
 * and everything else (installed dependency typings, lib files) against the real filesystem.
 */
class RevisionHost {
  private readonly absRoot: string;
  private readonly cache = new Map<string, string | null>();
  private readonly canonicalFiles: Map<string, string> | undefined;
  private readonly directories: Set<string> | undefined;

  constructor(
    repoRoot: string,
    private readonly source: RevisionSource,
    inMemoryFiles: ReadonlyMap<string, string>,
  ) {
    this.absRoot = path.resolve(repoRoot);
    if (source.files) {
      this.canonicalFiles = new Map();
      this.directories = new Set(['']);
      for (const file of source.files) {
        this.canonicalFiles.set(fsKey(file), file);
        let dir = posixDirname(file);
        while (dir !== '' && !this.directories.has(fsKey(dir))) {
          this.directories.add(fsKey(dir));
          dir = posixDirname(dir);
        }
      }
    }
    for (const [relPosix, content] of inMemoryFiles) {
      this.cache.set(fsKey(relPosix), content);
    }
  }

  /** Repo-relative POSIX path for an in-repo, non-`node_modules` absolute path; otherwise null. */
  toRepoRelative(fileName: string): string | null {
    const abs = path.resolve(fileName);
    if (!isWithin(this.absRoot, abs, { caseInsensitive: !CASE_SENSITIVE_FS })) return null;
    const rel = toPosix(path.relative(this.absRoot, abs));
    if (rel.split('/').includes('node_modules')) return null;
    return rel;
  }

  /** Content at the revision (`null` = does not exist), or `undefined` when not a repo path. */
  read(fileName: string): string | null | undefined {
    const rel = this.toRepoRelative(fileName);
    if (rel === null) return undefined;
    const key = fsKey(rel);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    let content: string | null = null;
    const canonical = this.canonicalFiles ? this.canonicalFiles.get(key) : rel;
    if (canonical !== undefined && this.source.readFile) {
      content = this.source.readFile(canonical) ?? null;
    }
    this.cache.set(key, content);
    return content;
  }

  fileExists(fileName: string): boolean | undefined {
    const rel = this.toRepoRelative(fileName);
    if (rel === null) return undefined;
    if (this.canonicalFiles) {
      return this.cache.get(fsKey(rel)) != null || this.canonicalFiles.has(fsKey(rel));
    }
    return this.read(fileName) !== null;
  }

  directoryExists(dirName: string): boolean | undefined {
    if (!this.directories) return undefined;
    const rel = this.toRepoRelative(dirName);
    if (rel === null) return undefined;
    return this.directories.has(fsKey(rel));
  }
}

const DEFAULT_COMPILER_OPTIONS = {
  target: ts.ScriptTarget.ES2024,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  strict: true,
} as const satisfies ts.CompilerOptions;

/** Options that must hold for hermetic, emit-free analysis regardless of the target tsconfig. */
const FORCED_COMPILER_OPTIONS: ts.CompilerOptions = {
  noEmit: true,
  skipLibCheck: true,
  allowJs: true,
  composite: false,
  incremental: false,
  declaration: false,
  declarationMap: false,
  emitDeclarationOnly: false,
};

/**
 * Loads `tsconfigRelPath` (following `extends`) from the revision via `host`, so `paths`,
 * `baseUrl`, `jsx`, and module settings match the target package (ADR-004). Gaps are filled
 * with Bundler-resolution defaults; on any error the defaults are used.
 */
function loadCompilerOptions(
  repoRoot: string,
  tsconfigRelPath: string | undefined,
  host: RevisionHost,
): ts.CompilerOptions {
  if (!tsconfigRelPath) return { ...DEFAULT_COMPILER_OPTIONS, ...FORCED_COMPILER_OPTIONS };

  const absConfig = path.resolve(repoRoot, tsconfigRelPath);
  const readFile = (f: string): string | undefined => {
    const rev = host.read(f);
    return rev === undefined ? ts.sys.readFile(f) : (rev ?? undefined);
  };
  const parseHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: CASE_SENSITIVE_FS,
    readDirectory: () => [],
    fileExists: (f) => host.fileExists(f) ?? ts.sys.fileExists(f),
    readFile,
  };

  const read = ts.readConfigFile(absConfig, readFile);
  if (read.error || read.config === undefined) {
    return { ...DEFAULT_COMPILER_OPTIONS, ...FORCED_COMPILER_OPTIONS };
  }
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    parseHost,
    path.dirname(absConfig),
    undefined,
    absConfig,
  );
  const options: ts.CompilerOptions = { ...parsed.options };
  if (options.module === undefined && options.moduleResolution === undefined) {
    options.module = DEFAULT_COMPILER_OPTIONS.module;
    options.moduleResolution = DEFAULT_COMPILER_OPTIONS.moduleResolution;
  }
  options.target ??= DEFAULT_COMPILER_OPTIONS.target;
  options.jsx ??= DEFAULT_COMPILER_OPTIONS.jsx;
  delete options.tsBuildInfoFile;
  return { ...options, ...FORCED_COMPILER_OPTIONS };
}

function createRevisionProgram(
  repoRoot: string,
  rootAbsPaths: readonly string[],
  inMemoryFiles: ReadonlyMap<string, string>,
  source: RevisionSource,
  tsconfigRelPath: string | undefined,
): ts.Program {
  const host = new RevisionHost(repoRoot, source, inMemoryFiles);
  const compilerOptions = loadCompilerOptions(repoRoot, tsconfigRelPath, host);
  const compilerHost = ts.createCompilerHost(compilerOptions, true);

  const originalFileExists = compilerHost.fileExists.bind(compilerHost);
  const originalReadFile = compilerHost.readFile.bind(compilerHost);
  const originalGetSourceFile = compilerHost.getSourceFile.bind(compilerHost);
  const originalDirectoryExists = compilerHost.directoryExists?.bind(compilerHost);
  const originalRealpath = compilerHost.realpath?.bind(compilerHost);

  compilerHost.fileExists = (fileName) => host.fileExists(fileName) ?? originalFileExists(fileName);
  compilerHost.readFile = (fileName) => {
    const rev = host.read(fileName);
    return rev === undefined ? originalReadFile(fileName) : (rev ?? undefined);
  };
  compilerHost.directoryExists = (dirName) =>
    host.directoryExists(dirName) ??
    originalDirectoryExists?.(dirName) ??
    ts.sys.directoryExists(dirName);
  compilerHost.realpath = (p) =>
    host.toRepoRelative(p) !== null ? p : (originalRealpath?.(p) ?? p);
  compilerHost.getSourceFile = (fileName, languageVersion, onError, shouldCreateNew) => {
    const rev = host.read(fileName);
    if (rev !== undefined) {
      return rev !== null ? ts.createSourceFile(fileName, rev, languageVersion, true) : undefined;
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNew);
  };

  return ts.createProgram([...rootAbsPaths], compilerOptions, compilerHost);
}

function collectReferencedTypes(
  nodes: readonly ts.Node[],
  checker: ts.TypeChecker,
  repoRoot: string,
  maxSnippets: number,
  seen: Set<string>,
): TypeDefinitionSnippet[] {
  const snippets: TypeDefinitionSnippet[] = [];
  const absRoot = path.resolve(repoRoot);

  const visit = (node: ts.Node): void => {
    if (snippets.length >= maxSnippets) return;

    if (ts.isTypeReferenceNode(node)) {
      const rawSym = checker.getSymbolAtLocation(node.typeName);
      const sym =
        rawSym && (rawSym.flags & ts.SymbolFlags.Alias) !== 0
          ? checker.getAliasedSymbol(rawSym)
          : rawSym;
      for (const decl of sym?.getDeclarations() ?? []) {
        if (snippets.length >= maxSnippets) break;
        if (
          !ts.isInterfaceDeclaration(decl) &&
          !ts.isTypeAliasDeclaration(decl) &&
          !ts.isEnumDeclaration(decl)
        ) {
          continue;
        }
        const sf = decl.getSourceFile();
        const absFile = path.resolve(sf.fileName);
        if (
          !isWithin(absRoot, absFile, { caseInsensitive: !CASE_SENSITIVE_FS }) ||
          toPosix(absFile).split('/').includes('node_modules')
        ) {
          continue;
        }
        const relFile = toPosix(path.relative(absRoot, absFile));
        const name = decl.name.text;
        const key = `${relFile}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);

        snippets.push({
          name,
          filePath: relFile,
          declarationText: truncate(decl.getText(sf).trim(), LIMITS.typeSnippet, TRUNCATION_MARKER),
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  for (const n of nodes) visit(n);
  return snippets;
}

export interface AnalyzedPackage {
  relativeRootDir: string;
  tsconfigPath?: string;
}

export interface AnalyzeTypeScriptDiffInput {
  repoRoot: string;
  changedFiles: readonly ChangedFile[];
  baseFiles: ReadonlyMap<string, string>;
  headFiles: ReadonlyMap<string, string>;
  /** Hermetic BASE repository view (file list + reader). */
  base?: RevisionSource;
  /** Hermetic HEAD repository view (file list + reader). */
  head?: RevisionSource;
  /** Owning packages; each changed file is analyzed with its package's tsconfig. */
  packages?: readonly AnalyzedPackage[];
  maxTypeSnippets?: number;
}

export interface AnalyzeTypeScriptDiffResult {
  changedSymbols: ChangedSymbol[];
  referencedTypes: TypeDefinitionSnippet[];
}

function owningPackageFor(
  filePath: string,
  packages: readonly AnalyzedPackage[],
): AnalyzedPackage | undefined {
  let best: AnalyzedPackage | undefined;
  for (const pkg of packages) {
    if (!isWithin(pkg.relativeRootDir, filePath)) continue;
    if (!best || pkg.relativeRootDir.length > best.relativeRootDir.length) best = pkg;
  }
  return best;
}

function baseRelPath(file: ChangedFile): string {
  return file.status === 'renamed' && file.previousPath ? file.previousPath : file.path;
}

/**
 * Runs dual-revision TypeScript Compiler API analysis on all changed source files,
 * mapping diff hunks to enclosing declarations, detecting signature changes, and
 * collecting referenced type snippets.
 */
export function analyzeTypeScriptDiff(
  input: AnalyzeTypeScriptDiffInput,
): AnalyzeTypeScriptDiffResult {
  const sourceFiles = input.changedFiles.filter((f) => f.category === 'source');
  if (sourceFiles.length === 0) {
    return { changedSymbols: [], referencedTypes: [] };
  }

  // Group changed files by the tsconfig of their owning package (one program pair per group).
  const groups = new Map<string, ChangedFile[]>();
  for (const file of sourceFiles) {
    const tsconfig = owningPackageFor(file.path, input.packages ?? [])?.tsconfigPath ?? '';
    const list = groups.get(tsconfig) ?? [];
    list.push(file);
    groups.set(tsconfig, list);
  }

  const changedSymbols: ChangedSymbol[] = [];
  const referencedTypes: TypeDefinitionSnippet[] = [];
  const seenTypes = new Set<string>();
  const maxTypeSnippets = input.maxTypeSnippets ?? 15;

  for (const [tsconfig, files] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const tsconfigRel = tsconfig === '' ? undefined : tsconfig;
    const baseRoots = files
      .map(baseRelPath)
      .filter((rel) => input.baseFiles.has(rel))
      .map((rel) => path.resolve(input.repoRoot, rel));
    const headRoots = files
      .filter((f) => input.headFiles.has(f.path))
      .map((f) => path.resolve(input.repoRoot, f.path));

    const baseProgram =
      baseRoots.length > 0
        ? createRevisionProgram(
            input.repoRoot,
            baseRoots,
            input.baseFiles,
            input.base ?? {},
            tsconfigRel,
          )
        : null;
    const headProgram =
      headRoots.length > 0
        ? createRevisionProgram(
            input.repoRoot,
            headRoots,
            input.headFiles,
            input.head ?? {},
            tsconfigRel,
          )
        : null;
    const baseChecker = baseProgram?.getTypeChecker() ?? null;
    const headChecker = headProgram?.getTypeChecker() ?? null;
    const headNodesForTypes: ts.Node[] = [];

    for (const file of files) {
      const baseSf = baseProgram?.getSourceFile(path.resolve(input.repoRoot, baseRelPath(file)));
      const headSf = headProgram?.getSourceFile(path.resolve(input.repoRoot, file.path));
      changedSymbols.push(
        ...diffFileSymbols(file, baseSf, baseChecker, headSf, headChecker, headNodesForTypes),
      );
    }

    if (headChecker && headNodesForTypes.length > 0 && referencedTypes.length < maxTypeSnippets) {
      referencedTypes.push(
        ...collectReferencedTypes(
          headNodesForTypes,
          headChecker,
          input.repoRoot,
          maxTypeSnippets - referencedTypes.length,
          seenTypes,
        ),
      );
    }
  }

  return { changedSymbols, referencedTypes };
}

function diffFileSymbols(
  file: ChangedFile,
  baseSf: ts.SourceFile | undefined,
  baseChecker: ts.TypeChecker | null,
  headSf: ts.SourceFile | undefined,
  headChecker: ts.TypeChecker | null,
  headNodesForTypes: ts.Node[],
): ChangedSymbol[] {
  const baseAll = baseSf && baseChecker ? extractSymbolsFromSourceFile(baseSf, baseChecker) : [];
  const headAll = headSf && headChecker ? extractSymbolsFromSourceFile(headSf, headChecker) : [];
  const baseByName = new Map(baseAll.map((s) => [s.qualifiedName, s]));
  const headByName = new Map(headAll.map((s) => [s.qualifiedName, s]));

  const oldHunkRanges = file.hunks.map((h) => hunkToLineRange(h.oldStart, h.oldCount));
  const newHunkRanges = file.hunks.map((h) => hunkToLineRange(h.newStart, h.newCount));

  const touchedNames = new Set<string>();
  for (const sym of headAll) {
    if (newHunkRanges.some((hr) => rangesOverlap(sym.range, hr)))
      touchedNames.add(sym.qualifiedName);
  }
  for (const sym of baseAll) {
    if (oldHunkRanges.some((hr) => rangesOverlap(sym.range, hr)))
      touchedNames.add(sym.qualifiedName);
  }

  // Prefer more specific class members over the enclosing class if a member inside the class was touched.
  const touchedMemberClasses = new Set<string>();
  for (const qn of touchedNames) {
    const dotIdx = qn.indexOf('.');
    if (dotIdx !== -1) touchedMemberClasses.add(qn.slice(0, dotIdx));
  }

  const results: ChangedSymbol[] = [];
  for (const qn of [...touchedNames].sort()) {
    const baseSym = baseByName.get(qn);
    const headSym = headByName.get(qn);

    if ((headSym?.kind === 'class' || baseSym?.kind === 'class') && touchedMemberClasses.has(qn)) {
      continue;
    }

    if (baseSym && headSym) {
      headNodesForTypes.push(headSym.node);
      const rawBaseText = baseSf ? baseSym.node.getText(baseSf).trim() : '';
      results.push({
        name: headSym.name,
        qualifiedName: headSym.qualifiedName,
        kind: headSym.kind,
        filePath: file.path,
        exported: headSym.exported || baseSym.exported,
        status: 'modified',
        baseSignature: baseSym.signature,
        headSignature: headSym.signature,
        signatureChanged: baseSym.signature !== headSym.signature,
        baseRange: baseSym.range,
        headRange: headSym.range,
        ...(rawBaseText.length > 0
          ? {
              baseSourceExcerpt: truncate(rawBaseText, LIMITS.baseSourceExcerpt, TRUNCATION_MARKER),
            }
          : {}),
        eligibleForCatchingTest: true,
      });
    } else if (headSym) {
      headNodesForTypes.push(headSym.node);
      results.push({
        name: headSym.name,
        qualifiedName: headSym.qualifiedName,
        kind: headSym.kind,
        filePath: file.path,
        exported: headSym.exported,
        status: 'added',
        headSignature: headSym.signature,
        signatureChanged: true,
        headRange: headSym.range,
        eligibleForCatchingTest: false,
      });
    } else if (baseSym) {
      results.push({
        name: baseSym.name,
        qualifiedName: baseSym.qualifiedName,
        kind: baseSym.kind,
        filePath: file.path,
        exported: baseSym.exported,
        status: 'removed',
        baseSignature: baseSym.signature,
        signatureChanged: true,
        baseRange: baseSym.range,
        eligibleForCatchingTest: false,
      });
    }
  }
  return results;
}

export interface FindRelatedTestsInput {
  changedSourcePaths: readonly string[];
  repoFiles: readonly string[];
  readRepoFile: (posixRelativePath: string) => Promise<string | undefined>;
  maxTotal?: number;
  maxExcerptLines?: number;
}

/** Default number of related test files extracted into the bundle. */
export const DEFAULT_MAX_RELATED_TESTS = 4;

/**
 * Finds nearby existing test files that import or correspond to the changed source modules,
 * returning bounded excerpts so downstream test generators follow repository idioms.
 */
export async function findRelatedTestFiles(
  input: FindRelatedTestsInput,
): Promise<RelatedTestFile[]> {
  const maxTotal = input.maxTotal ?? DEFAULT_MAX_RELATED_TESTS;
  const maxExcerptLines = input.maxExcerptLines ?? 80;
  const testFiles = input.repoFiles.filter((f) => classifyFileCategory(f) === 'test');
  if (testFiles.length === 0 || input.changedSourcePaths.length === 0) {
    return [];
  }

  const targetStems = new Set(input.changedSourcePaths.map((p) => moduleStem(p)));
  const sourceDirs = input.changedSourcePaths.map((p) => posixDirname(p)).filter((d) => d !== '');
  const importPatterns = [...targetStems].map(
    (stem) => new RegExp(`from\\s+['"](?:[^'"]*/)?${escapeRegExp(stem)}(?:\\.[cm]?[jt]sx?)?['"]`),
  );

  const scored: { filePath: string; score: number }[] = [];
  for (const tf of testFiles) {
    const stem = moduleStem(tf).replace(/\.(test|spec)$/, '');
    let score = targetStems.has(stem) ? 3 : 0;
    score += sourceDirs.filter((dir) => isWithin(dir, tf)).length;
    if (score > 0) scored.push({ filePath: tf, score });
  }

  scored.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath));
  const results: RelatedTestFile[] = [];

  for (const cand of scored.slice(0, maxTotal * 2)) {
    if (results.length >= maxTotal) break;
    const content = await input.readRepoFile(cand.filePath);
    if (!content) continue;
    results.push({
      filePath: cand.filePath,
      importsTargetModule: importPatterns.some((re) => re.test(content)),
      excerpt: content.split(/\r?\n/).slice(0, maxExcerptLines).join('\n'),
    });
  }

  return results;
}
