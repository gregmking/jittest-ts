import path from 'node:path';
import ts from 'typescript';
import type {
  ChangedFile,
  ChangedSymbol,
  LineRange,
  RelatedTestFile,
  SymbolKind,
  TypeDefinitionSnippet,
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

function normalizePosix(p: string): string {
  return p.replaceAll('\\', '/');
}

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

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      symbols.push({
        name,
        qualifiedName: name,
        kind: 'function',
        exported: hasExportModifier(stmt) || reExported.has(name),
        signature: computeSignature(stmt, checker, sourceFile),
        range: getLineRange(sourceFile, stmt),
        node: stmt,
      });
      continue;
    }

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      const classExported = hasExportModifier(stmt) || reExported.has(className);
      symbols.push({
        name: className,
        qualifiedName: className,
        kind: 'class',
        exported: classExported,
        signature: computeSignature(stmt, checker, sourceFile),
        range: getLineRange(sourceFile, stmt),
        node: stmt,
      });

      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          const mName = member.name.getText(sourceFile);
          symbols.push({
            name: mName,
            qualifiedName: `${className}.${mName}`,
            kind: 'method',
            exported: classExported,
            signature: computeSignature(member, checker, sourceFile),
            range: getLineRange(sourceFile, member),
            node: member,
          });
        } else if (ts.isGetAccessorDeclaration(member) && member.name) {
          const gName = member.name.getText(sourceFile);
          symbols.push({
            name: gName,
            qualifiedName: `${className}.${gName}`,
            kind: 'getter',
            exported: classExported,
            signature: computeSignature(member, checker, sourceFile),
            range: getLineRange(sourceFile, member),
            node: member,
          });
        } else if (ts.isSetAccessorDeclaration(member) && member.name) {
          const sName = member.name.getText(sourceFile);
          symbols.push({
            name: sName,
            qualifiedName: `${className}.${sName}`,
            kind: 'setter',
            exported: classExported,
            signature: computeSignature(member, checker, sourceFile),
            range: getLineRange(sourceFile, member),
            node: member,
          });
        }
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
        symbols.push({
          name,
          qualifiedName: name,
          kind: isFn ? 'arrow_function' : 'variable',
          exported: stmtExported || reExported.has(name),
          signature: computeSignature(decl.initializer ?? decl, checker, sourceFile),
          range: getLineRange(sourceFile, stmt),
          node: decl,
        });
      }
    }
  }

  return symbols;
}

function rangesOverlap(a: LineRange, b: LineRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

function hunkToLineRange(start: number, count: number): LineRange {
  if (count === 0) {
    const anchor = Math.max(1, start);
    return { start: anchor, end: anchor };
  }
  const safeStart = Math.max(1, start);
  return { start: safeStart, end: safeStart + count - 1 };
}

function createOverlayProgram(
  repoRoot: string,
  rootAbsPaths: readonly string[],
  inMemoryFiles: ReadonlyMap<string, string>,
  readRevisionFile?: (posixRelPath: string) => string | undefined,
): ts.Program {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    strict: true,
    allowJs: true,
    skipLibCheck: true,
    noEmit: true,
  };

  const baseHost = ts.createCompilerHost(compilerOptions, true);
  const absRoot = path.resolve(repoRoot);
  const normalizedRoot = normalizePosix(absRoot).toLowerCase();
  const cache = new Map<string, string | null>();

  for (const [relPosix, content] of inMemoryFiles.entries()) {
    const abs = normalizePosix(path.resolve(absRoot, relPosix)).toLowerCase();
    cache.set(abs, content);
  }

  const lookupRevisionFile = (fileName: string): string | null | undefined => {
    const absResolved = path.resolve(fileName);
    const normAbs = normalizePosix(absResolved);
    const key = normAbs.toLowerCase();

    if (cache.has(key)) {
      return cache.get(key);
    }

    // For files inside the repo (outside node_modules), read hermetically from the git revision
    // rather than leaking the caller's current working tree.
    if (
      readRevisionFile &&
      key.startsWith(`${normalizedRoot}/`) &&
      !key.includes('/node_modules/')
    ) {
      const relPosix = normalizePosix(path.relative(absRoot, absResolved));
      const content = readRevisionFile(relPosix) ?? null;
      cache.set(key, content);
      return content;
    }

    return undefined;
  };

  const originalFileExists = baseHost.fileExists.bind(baseHost);
  const originalReadFile = baseHost.readFile.bind(baseHost);
  const originalGetSourceFile = baseHost.getSourceFile.bind(baseHost);

  baseHost.fileExists = (fileName) => {
    const rev = lookupRevisionFile(fileName);
    if (rev !== undefined) return rev !== null;
    return originalFileExists(fileName);
  };
  baseHost.readFile = (fileName) => {
    const rev = lookupRevisionFile(fileName);
    if (rev !== undefined) return rev ?? undefined;
    return originalReadFile(fileName);
  };
  baseHost.getSourceFile = (fileName, languageVersion, onError, shouldCreateNew) => {
    const rev = lookupRevisionFile(fileName);
    if (rev !== undefined) {
      return rev !== null ? ts.createSourceFile(fileName, rev, languageVersion, true) : undefined;
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNew);
  };

  return ts.createProgram([...rootAbsPaths], compilerOptions, baseHost);
}

function collectReferencedTypes(
  nodes: readonly ts.Node[],
  checker: ts.TypeChecker,
  repoRoot: string,
  maxSnippets: number,
): TypeDefinitionSnippet[] {
  const snippets: TypeDefinitionSnippet[] = [];
  const seen = new Set<string>();
  const normalizedRoot = normalizePosix(path.resolve(repoRoot)).toLowerCase();

  const visit = (node: ts.Node): void => {
    if (snippets.length >= maxSnippets) return;

    if (ts.isTypeReferenceNode(node)) {
      const rawSym = checker.getSymbolAtLocation(node.typeName);
      const sym =
        rawSym && (rawSym.flags & ts.SymbolFlags.Alias) !== 0
          ? checker.getAliasedSymbol(rawSym)
          : rawSym;
      const decls = sym?.getDeclarations() ?? [];
      for (const decl of decls) {
        if (snippets.length >= maxSnippets) break;
        if (
          !ts.isInterfaceDeclaration(decl) &&
          !ts.isTypeAliasDeclaration(decl) &&
          !ts.isEnumDeclaration(decl)
        ) {
          continue;
        }
        const sf = decl.getSourceFile();
        const absFile = normalizePosix(path.resolve(sf.fileName));
        if (
          absFile.toLowerCase().includes('/node_modules/') ||
          !absFile.toLowerCase().startsWith(normalizedRoot)
        ) {
          continue;
        }
        const relFile = normalizePosix(path.relative(repoRoot, sf.fileName));
        const name = decl.name.text;
        const key = `${relFile}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const rawText = decl.getText(sf).trim();
        const declarationText = rawText.length > 1200 ? `${rawText.slice(0, 1200)}\n// ...truncated` : rawText;
        snippets.push({
          name,
          filePath: relFile,
          declarationText,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  for (const n of nodes) {
    visit(n);
  }

  return snippets;
}

export interface AnalyzeTypeScriptDiffInput {
  repoRoot: string;
  changedFiles: readonly ChangedFile[];
  baseFiles: ReadonlyMap<string, string>;
  headFiles: ReadonlyMap<string, string>;
  readBaseFile?: (posixRelPath: string) => string | undefined;
  readHeadFile?: (posixRelPath: string) => string | undefined;
  maxTypeSnippets?: number;
}

export interface AnalyzeTypeScriptDiffResult {
  changedSymbols: ChangedSymbol[];
  referencedTypes: TypeDefinitionSnippet[];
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

  const baseRootPaths: string[] = [];
  const headRootPaths: string[] = [];

  for (const file of sourceFiles) {
    const baseRel = file.status === 'renamed' && file.previousPath ? file.previousPath : file.path;
    if (input.baseFiles.has(baseRel)) {
      baseRootPaths.push(path.resolve(input.repoRoot, baseRel));
    }
    if (input.headFiles.has(file.path)) {
      headRootPaths.push(path.resolve(input.repoRoot, file.path));
    }
  }

  const baseProgram =
    baseRootPaths.length > 0
      ? createOverlayProgram(input.repoRoot, baseRootPaths, input.baseFiles, input.readBaseFile)
      : null;
  const headProgram =
    headRootPaths.length > 0
      ? createOverlayProgram(input.repoRoot, headRootPaths, input.headFiles, input.readHeadFile)
      : null;

  const baseChecker = baseProgram?.getTypeChecker() ?? null;
  const headChecker = headProgram?.getTypeChecker() ?? null;

  const changedSymbols: ChangedSymbol[] = [];
  const headNodesForTypes: ts.Node[] = [];

  for (const file of sourceFiles) {
    const baseRel = file.status === 'renamed' && file.previousPath ? file.previousPath : file.path;
    const baseSf = baseProgram?.getSourceFile(path.resolve(input.repoRoot, baseRel));
    const headSf = headProgram?.getSourceFile(path.resolve(input.repoRoot, file.path));

    const baseAll = baseSf && baseChecker ? extractSymbolsFromSourceFile(baseSf, baseChecker) : [];
    const headAll = headSf && headChecker ? extractSymbolsFromSourceFile(headSf, headChecker) : [];

    const baseByName = new Map(baseAll.map((s) => [s.qualifiedName, s]));
    const headByName = new Map(headAll.map((s) => [s.qualifiedName, s]));

    const oldHunkRanges = file.hunks.map((h) => hunkToLineRange(h.oldStart, h.oldCount));
    const newHunkRanges = file.hunks.map((h) => hunkToLineRange(h.newStart, h.newCount));

    const touchedNames = new Set<string>();
    for (const sym of headAll) {
      if (newHunkRanges.some((hr) => rangesOverlap(sym.range, hr))) {
        touchedNames.add(sym.qualifiedName);
      }
    }
    for (const sym of baseAll) {
      if (oldHunkRanges.some((hr) => rangesOverlap(sym.range, hr))) {
        touchedNames.add(sym.qualifiedName);
      }
    }

    // Prefer more specific class members over the enclosing class if a member inside the class was touched.
    const touchedMemberClasses = new Set<string>();
    for (const qn of touchedNames) {
      const dotIdx = qn.indexOf('.');
      if (dotIdx !== -1) {
        touchedMemberClasses.add(qn.slice(0, dotIdx));
      }
    }

    for (const qn of [...touchedNames].sort()) {
      const baseSym = baseByName.get(qn);
      const headSym = headByName.get(qn);

      if (
        (headSym?.kind === 'class' || baseSym?.kind === 'class') &&
        touchedMemberClasses.has(qn)
      ) {
        continue;
      }

      if (baseSym && headSym) {
        headNodesForTypes.push(headSym.node);
        const rawBaseText = baseSf ? baseSym.node.getText(baseSf).trim() : '';
        const baseSourceExcerpt =
          rawBaseText.length > 0
            ? rawBaseText.length > 3500
              ? `${rawBaseText.slice(0, 3500)}\n// ...truncated`
              : rawBaseText
            : undefined;
        changedSymbols.push({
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
          ...(baseSourceExcerpt !== undefined ? { baseSourceExcerpt } : {}),
          eligibleForCatchingTest: true,
        });
      } else if (headSym && !baseSym) {
        headNodesForTypes.push(headSym.node);
        changedSymbols.push({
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
      } else if (baseSym && !headSym) {
        changedSymbols.push({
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
  }

  const referencedTypes =
    headChecker && headNodesForTypes.length > 0
      ? collectReferencedTypes(
          headNodesForTypes,
          headChecker,
          input.repoRoot,
          input.maxTypeSnippets ?? 15,
        )
      : [];

  return { changedSymbols, referencedTypes };
}

function getModuleStem(posixPath: string): string {
  const base = posixPath.slice(posixPath.lastIndexOf('/') + 1);
  return base.replace(/\.[cm]?[jt]sx?$/, '');
}

export interface FindRelatedTestsInput {
  changedSourcePaths: readonly string[];
  repoFiles: readonly string[];
  readRepoFile: (posixRelativePath: string) => Promise<string | undefined>;
  maxTotal?: number;
  maxExcerptLines?: number;
}

/**
 * Finds nearby existing test files that import or correspond to the changed source modules,
 * returning bounded excerpts so downstream test generators follow repository idioms.
 */
export async function findRelatedTestFiles(
  input: FindRelatedTestsInput,
): Promise<RelatedTestFile[]> {
  const maxTotal = input.maxTotal ?? 4;
  const maxExcerptLines = input.maxExcerptLines ?? 80;
  const testFiles = input.repoFiles.filter((f) => classifyFileCategory(f) === 'test');
  if (testFiles.length === 0 || input.changedSourcePaths.length === 0) {
    return [];
  }

  const targetStems = new Set(input.changedSourcePaths.map((p) => getModuleStem(p)));
  const scored: { filePath: string; score: number }[] = [];

  for (const tf of testFiles) {
    const stem = getModuleStem(tf).replace(/\.(test|spec)$/, '');
    let score = 0;
    if (targetStems.has(stem)) score += 3;
    for (const src of input.changedSourcePaths) {
      const srcDir = src.includes('/') ? src.slice(0, src.lastIndexOf('/')) : '';
      if (srcDir && tf.startsWith(srcDir)) {
        score += 1;
      }
    }
    if (score > 0) {
      scored.push({ filePath: tf, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath));
  const candidates = scored.slice(0, maxTotal * 2);
  const results: RelatedTestFile[] = [];

  for (const cand of candidates) {
    if (results.length >= maxTotal) break;
    const content = await input.readRepoFile(cand.filePath);
    if (!content) continue;

    const importsTargetModule = [...targetStems].some((stem) =>
      new RegExp(`from\\s+['"][^'"]*/?${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.[cm]?js)?['"]`).test(
        content,
      ),
    );
    const lines = content.split(/\r?\n/);
    const excerpt = lines.slice(0, maxExcerptLines).join('\n');
    results.push({
      filePath: cand.filePath,
      importsTargetModule,
      excerpt,
    });
  }

  return results;
}
