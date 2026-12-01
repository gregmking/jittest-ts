import ts from 'typescript';
import { scanTsDirectiveComments } from './ast/comments.js';
import {
  detectAssertionCalls,
  detectCasts,
  detectDynamicImports,
  detectFsReads,
  detectMocking,
  detectNewDate,
  detectPropertyAccess,
  detectReflectionAndClocks,
  detectTestRegistration,
  type DetectorContext,
} from './ast/detectors.js';
import {
  ASSERT_MODULE_SPECIFIERS,
  FS_MODULE_SPECIFIERS,
  TEST_FRAMEWORK_SPECIFIERS,
} from './ast/matchers.js';
import { getLine, getStringLiteralValue } from './ast/syntax.js';
import type { AstAnalysisResult, ImportRecord, SutImportBinding } from './ast/types.js';

export type {
  AssertionRecord,
  AstAnalysisResult,
  FsReadSignal,
  ImportRecord,
  ModuleMockRecord,
  SignalSite,
  SutImportBinding,
  TsDirectiveComment,
} from './ast/types.js';

function isTypeOnlyImport(clause: ts.ImportClause): boolean {
  return clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
}

interface ImportBindings {
  imports: ImportRecord[];
  sutImportedLocals: Map<string, SutImportBinding>;
  fsNamespaceLocals: Set<string>;
  fsReadFnLocals: Set<string>;
  assertLocals: Set<string>;
}

/** Pass 1: collect static imports so detectors know SUT, fs, and assert bindings regardless of order. */
function collectImports(sf: ts.SourceFile): ImportBindings {
  const bindings: ImportBindings = {
    imports: [],
    sutImportedLocals: new Map(),
    fsNamespaceLocals: new Set(),
    fsReadFnLocals: new Set(),
    assertLocals: new Set(['assert']),
  };

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = getStringLiteralValue(stmt.moduleSpecifier);
    if (!spec) continue;
    const namedImports: { imported: string; local: string }[] = [];
    let defaultLocal: string | undefined;
    let namespaceLocal: string | undefined;

    const clause = stmt.importClause;
    if (clause && !isTypeOnlyImport(clause)) {
      defaultLocal = clause.name?.text;
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        namespaceLocal = named.name.text;
      } else if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          if (el.isTypeOnly) continue;
          namedImports.push({
            imported: el.propertyName?.text ?? el.name.text,
            local: el.name.text,
          });
        }
      }
    }

    bindings.imports.push({
      specifier: spec,
      line: getLine(sf, stmt),
      namedImports,
      ...(defaultLocal !== undefined ? { defaultLocal } : {}),
      ...(namespaceLocal !== undefined ? { namespaceLocal } : {}),
    });

    if (FS_MODULE_SPECIFIERS.has(spec)) {
      if (defaultLocal) bindings.fsNamespaceLocals.add(defaultLocal);
      if (namespaceLocal) bindings.fsNamespaceLocals.add(namespaceLocal);
      for (const ni of namedImports) {
        if (ni.imported === 'readFile' || ni.imported === 'readFileSync') {
          bindings.fsReadFnLocals.add(ni.local);
        } else if (ni.imported === 'promises') {
          bindings.fsNamespaceLocals.add(ni.local);
        }
      }
      continue;
    }

    if (ASSERT_MODULE_SPECIFIERS.has(spec)) {
      if (defaultLocal) bindings.assertLocals.add(defaultLocal);
      if (namespaceLocal) bindings.assertLocals.add(namespaceLocal);
      continue;
    }

    if (!TEST_FRAMEWORK_SPECIFIERS.has(spec) && !spec.startsWith('node:')) {
      if (defaultLocal)
        bindings.sutImportedLocals.set(defaultLocal, { imported: 'default', specifier: spec });
      if (namespaceLocal)
        bindings.sutImportedLocals.set(namespaceLocal, { imported: '*', specifier: spec });
      for (const ni of namedImports) {
        bindings.sutImportedLocals.set(ni.local, { imported: ni.imported, specifier: spec });
      }
    }
  }
  return bindings;
}

function collectCatchBindings(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCatchClause(node) &&
      node.variableDeclaration &&
      ts.isIdentifier(node.variableDeclaration.name)
    ) {
      names.add(node.variableDeclaration.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * Pure single-file TypeScript AST analyzer for candidate catching tests (ADR-006).
 * Performs zero disk I/O and zero type-checker instantiation.
 *
 * Candidates execute as `.test.ts`, so they are parsed as TS (not TSX): `<any>value`
 * type assertions must be visible to the unsafe-cast rules.
 */
export function analyzeCandidateAst(candidateCode: string): AstAnalysisResult {
  const sf = ts.createSourceFile(
    'candidate.test.ts',
    candidateCode,
    ts.ScriptTarget.ES2024,
    true,
    ts.ScriptKind.TS,
  );
  const bindings = collectImports(sf);

  const ctx: DetectorContext = {
    sf,
    sutImportedLocals: bindings.sutImportedLocals,
    fsNamespaceLocals: bindings.fsNamespaceLocals,
    fsReadFnLocals: bindings.fsReadFnLocals,
    assertLocals: bindings.assertLocals,
    errorBindings: collectCatchBindings(sf),
    consumedInnerCasts: new Set(),
    result: {
      activeTestCount: 0,
      skippedOrOnlyCount: 0,
      hasExpectAssertionsZero: false,
      imports: bindings.imports,
      sutImportedLocals: bindings.sutImportedLocals,
      referencedNames: new Set(),
      callLines: new Set(),
      assertions: [],
      moduleMocks: [],
      mockCallCount: 0,
      spyOnCount: 0,
      hasFakeTimers: false,
      hasClockOrRandomStub: false,
      hasEnvStub: false,
      typeEscapeHatches: [],
      nullishUnsafeCasts: [],
      tsDirectiveComments: [],
      privateMemberAccesses: [],
      timerCalls: [],
      wallClockOrRandomCalls: [],
      envReads: [],
      callCountOrOrderSignals: [],
      sourceTextInspectionSignals: [],
      fsReadSignals: [],
    },
  };

  const visit = (node: ts.Node, insideSkippedSuite: boolean): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;

    detectPropertyAccess(node, ctx);
    detectCasts(node, ctx);
    detectNewDate(node, ctx);

    let childSkipped = insideSkippedSuite;
    if (ts.isCallExpression(node)) {
      ctx.result.callLines.add(getLine(sf, node));
      detectDynamicImports(node, ctx);
      const suiteSkipped = detectTestRegistration(node, insideSkippedSuite, ctx);
      if (suiteSkipped !== undefined) childSkipped = suiteSkipped;
      detectAssertionCalls(node, ctx);
      detectMocking(node, ctx);
      detectReflectionAndClocks(node, ctx);
      detectFsReads(node, ctx);
    }

    ts.forEachChild(node, (child) => {
      visit(child, childSkipped);
    });
  };

  visit(sf, false);
  ctx.result.tsDirectiveComments = scanTsDirectiveComments(sf);
  return ctx.result;
}
