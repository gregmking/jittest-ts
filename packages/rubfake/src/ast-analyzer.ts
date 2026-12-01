import ts from 'typescript';

export interface ImportRecord {
  specifier: string;
  line: number;
  namedImports: { imported: string; local: string }[];
  defaultLocal?: string;
  namespaceLocal?: string;
}

export interface ModuleMockRecord {
  specifier: string;
  line: number;
}

export interface SignalSite {
  line: number;
  evidence: string;
}

export interface FsReadSignal {
  line: number;
  evidence: string;
  pathLiterals: string[];
  usesSourceDirAnchor: boolean;
}

export interface AssertionRecord {
  line: number;
  matcherName: string;
  negated: boolean;
  isStrong: boolean;
  isWeak: boolean;
  isTautological: boolean;
  isSnapshot: boolean;
  isCallCountOrOrder: boolean;
  isThreshold: boolean;
  isBrittleErrorMessage: boolean;
  inspectsStackOrToString: boolean;
  evidence: string;
}

export interface AstAnalysisResult {
  activeTestCount: number;
  skippedOrOnlyCount: number;
  hasExpectAssertionsZero: boolean;
  expectAssertionsZeroLine?: number;
  imports: ImportRecord[];
  /** Local identifier names bound from non-test, non-vitest, non-node:* modules. */
  sutImportedLocals: Map<string, { imported: string; specifier: string }>;
  /** All identifier and property-access names referenced in executable code. */
  referencedNames: Set<string>;
  /** All CallExpression 1-based line numbers (for matching @ts-ignore directives). */
  callLines: Set<number>;
  assertions: AssertionRecord[];
  moduleMocks: ModuleMockRecord[];
  mockCallCount: number;
  spyOnCount: number;
  hasFakeTimers: boolean;
  hasClockOrRandomStub: boolean;
  hasEnvStub: boolean;
  typeEscapeHatches: SignalSite[];
  nullishUnsafeCasts: SignalSite[];
  tsDirectiveComments: { directive: string; line: number; isNocheck: boolean }[];
  privateMemberAccesses: SignalSite[];
  timerCalls: SignalSite[];
  wallClockOrRandomCalls: SignalSite[];
  envReads: SignalSite[];
  callCountOrOrderSignals: SignalSite[];
  sourceTextInspectionSignals: SignalSite[];
  fsReadSignals: FsReadSignal[];
}

const STRONG_MATCHERS = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toMatchObject',
  'toContain',
  'toContainEqual',
  'toHaveLength',
  'toHaveProperty',
  'toMatch',
  'toBeInstanceOf',
  'toBeCloseTo',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeNaN',
  'toSatisfy',
  'toThrow',
  'toThrowError',
  'strictEqual',
  'deepStrictEqual',
  'equal',
  'deepEqual',
  'notEqual',
  'notStrictEqual',
  'throws',
  'rejects',
  'match',
]);

const WEAK_MATCHERS = new Set([
  'toBeDefined',
  'toBeUndefined',
  'toBeNull',
  'toBeTruthy',
  'toBeFalsy',
  'assert',
]);

const SNAPSHOT_MATCHERS = new Set([
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toMatchFileSnapshot',
]);

const CALL_COUNT_OR_ORDER_MATCHERS = new Set([
  'toHaveBeenCalledTimes',
  'toHaveBeenNthCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveNthReturnedWith',
  'toHaveLastReturnedWith',
]);

const THRESHOLD_MATCHERS = new Set([
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeCloseTo',
]);

const EQUALITY_MATCHERS = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'strictEqual',
  'deepStrictEqual',
  'equal',
  'deepEqual',
]);

const FS_MODULE_SPECIFIERS = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const TEST_FRAMEWORK_SPECIFIERS = new Set([
  'vitest',
  'node:test',
  'node:assert',
  'node:assert/strict',
  'assert',
]);

function getLine(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getLineFromPos(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function truncate(text: string, maxLen = 200): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 3)}...` : compact;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function getStringLiteralValue(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  const unwrapped = ts.isExpression(node) ? unwrapParens(node) : node;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
}

function isNullishLiteral(expr: ts.Expression): boolean {
  const u = unwrapParens(expr);
  if (u.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(u) && u.text === 'undefined') return true;
  if (ts.isVoidExpression(u)) return true;
  return false;
}

function canonicalizeExpression(expr: ts.Expression, sf: ts.SourceFile): string {
  const u = unwrapParens(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
    return JSON.stringify(u.text);
  }
  if (ts.isNumericLiteral(u)) {
    return String(Number(u.text));
  }
  if (u.kind === ts.SyntaxKind.TrueKeyword) return 'true';
  if (u.kind === ts.SyntaxKind.FalseKeyword) return 'false';
  if (u.kind === ts.SyntaxKind.NullKeyword) return 'null';
  if (ts.isIdentifier(u)) return u.text;
  if (ts.isPropertyAccessExpression(u)) {
    return `${canonicalizeExpression(u.expression, sf)}.${u.name.text}`;
  }
  if (ts.isElementAccessExpression(u)) {
    return `${canonicalizeExpression(u.expression, sf)}[${canonicalizeExpression(u.argumentExpression, sf)}]`;
  }
  if (ts.isArrayLiteralExpression(u)) {
    return `[${u.elements.map((e) => canonicalizeExpression(e, sf)).join(',')}]`;
  }
  if (ts.isObjectLiteralExpression(u)) {
    const props = u.properties.map((p) => {
      if (ts.isPropertyAssignment(p)) {
        return `${p.name.getText(sf)}:${canonicalizeExpression(p.initializer, sf)}`;
      }
      if (ts.isShorthandPropertyAssignment(p)) {
        return `${p.name.text}:${p.name.text}`;
      }
      return p.getText(sf).replace(/\s+/g, '');
    });
    return `{${props.join(',')}}`;
  }
  if (ts.isPrefixUnaryExpression(u)) {
    return `${ts.tokenToString(u.operator) ?? ''}${canonicalizeExpression(u.operand, sf)}`;
  }
  if (ts.isBinaryExpression(u)) {
    return `${canonicalizeExpression(u.left, sf)}${u.operatorToken.getText(sf)}${canonicalizeExpression(u.right, sf)}`;
  }
  return u.getText(sf).replace(/\s+/g, '');
}

function isAlwaysTrueLiteralMatcher(
  expectArg: ts.Expression,
  matcherName: string,
  negated: boolean,
): boolean {
  if (negated) return false;
  const u = unwrapParens(expectArg);
  if (matcherName === 'toBeTruthy') {
    return (
      u.kind === ts.SyntaxKind.TrueKeyword ||
      (ts.isNumericLiteral(u) && Number(u.text) !== 0) ||
      ((ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) && u.text.length > 0)
    );
  }
  if (matcherName === 'toBeFalsy') {
    return (
      u.kind === ts.SyntaxKind.FalseKeyword ||
      u.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(u) && u.text === 'undefined') ||
      (ts.isNumericLiteral(u) && Number(u.text) === 0) ||
      ((ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) && u.text.length === 0)
    );
  }
  if (matcherName === 'toBeNull') {
    return u.kind === ts.SyntaxKind.NullKeyword;
  }
  if (matcherName === 'toBeUndefined') {
    return ts.isIdentifier(u) && u.text === 'undefined';
  }
  if (matcherName === 'toBeDefined') {
    return (
      u.kind === ts.SyntaxKind.TrueKeyword ||
      u.kind === ts.SyntaxKind.FalseKeyword ||
      ts.isNumericLiteral(u) ||
      ts.isStringLiteral(u) ||
      ts.isNoSubstitutionTemplateLiteral(u) ||
      ts.isObjectLiteralExpression(u) ||
      ts.isArrayLiteralExpression(u)
    );
  }
  return false;
}

function extractCalleeChain(
  expr: ts.Expression,
): { rootName: string; properties: string[] } | null {
  const props: string[] = [];
  let cur: ts.Expression = unwrapParens(expr);
  while (true) {
    if (ts.isPropertyAccessExpression(cur)) {
      props.unshift(cur.name.text);
      cur = unwrapParens(cur.expression);
      continue;
    }
    if (ts.isCallExpression(cur)) {
      // Handle parameterized test chains like it.each([...])('name', fn) or it.skipIf(cond)('name', fn)
      cur = unwrapParens(cur.expression);
      continue;
    }
    if (ts.isIdentifier(cur)) {
      return { rootName: cur.text, properties: props };
    }
    return null;
  }
}

interface ParsedExpectAssertion {
  expectArg: ts.Expression;
  matcherName: string;
  matcherArgs: readonly ts.Expression[];
  negated: boolean;
}

function tryParseExpectAssertion(call: ts.CallExpression): ParsedExpectAssertion | null {
  if (!ts.isPropertyAccessExpression(call.expression)) return null;
  const matcherName = call.expression.name.text;
  let cur: ts.Expression = unwrapParens(call.expression.expression);
  let negated = false;

  while (ts.isPropertyAccessExpression(cur)) {
    const mod = cur.name.text;
    if (mod === 'not') {
      negated = !negated;
      cur = unwrapParens(cur.expression);
    } else if (mod === 'resolves' || mod === 'rejects') {
      cur = unwrapParens(cur.expression);
    } else {
      return null;
    }
  }

  if (
    ts.isCallExpression(cur) &&
    ts.isIdentifier(cur.expression) &&
    cur.expression.text === 'expect' &&
    cur.arguments.length >= 1
  ) {
    return {
      expectArg: cur.arguments[0]!,
      matcherName,
      matcherArgs: call.arguments,
      negated,
    };
  }

  return null;
}

function collectStringLiteralsAndAnchors(node: ts.Node): {
  literals: string[];
  usesSourceDirAnchor: boolean;
} {
  const literals: string[] = [];
  let usesSourceDirAnchor = false;

  const walk = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      literals.push(n.text);
    } else if (ts.isTemplateExpression(n)) {
      if (n.head.text) literals.push(n.head.text);
      for (const span of n.templateSpans) {
        if (span.literal.text) literals.push(span.literal.text);
      }
    } else if (ts.isIdentifier(n) && (n.text === '__dirname' || n.text === '__filename')) {
      usesSourceDirAnchor = true;
    } else if (
      ts.isPropertyAccessExpression(n) &&
      ts.isMetaProperty(n.expression) &&
      n.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
      n.name.text === 'url'
    ) {
      usesSourceDirAnchor = true;
    }
    ts.forEachChild(n, walk);
  };

  walk(node);
  return { literals, usesSourceDirAnchor };
}

function scanTsDirectiveComments(
  code: string,
  sf: ts.SourceFile,
): { directive: string; line: number; isNocheck: boolean }[] {
  const results: { directive: string; line: number; isNocheck: boolean }[] = [];
  const scanner = ts.createScanner(
    ts.ScriptTarget.ES2024,
    false,
    ts.LanguageVariant.Standard,
    code,
  );

  while (true) {
    const token = scanner.scan();
    if (token === ts.SyntaxKind.EndOfFileToken) break;
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const text = scanner.getTokenText();
      const match = /@(ts-ignore|ts-expect-error|ts-nocheck)\b/.exec(text);
      if (match?.[1]) {
        results.push({
          directive: `@${match[1]}`,
          line: getLineFromPos(sf, scanner.getTokenStart()),
          isNocheck: match[1] === 'ts-nocheck',
        });
      }
    }
  }

  return results;
}

function isUnsafeCastType(typeNode: ts.TypeNode): boolean {
  return typeNode.kind === ts.SyntaxKind.AnyKeyword || typeNode.kind === ts.SyntaxKind.NeverKeyword;
}

function isDoubleCastThroughUnknown(node: ts.AsExpression | ts.TypeAssertion): boolean {
  const inner = unwrapParens(node.expression);
  if (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) {
    return inner.type.kind === ts.SyntaxKind.UnknownKeyword;
  }
  return false;
}

function exprInspectsStackOrSutToString(
  expr: ts.Expression,
  sf: ts.SourceFile,
  sutImportedLocals: ReadonlyMap<string, { imported: string; specifier: string }>,
): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isPropertyAccessExpression(n) && n.name.text === 'stack') {
      found = true;
      return;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const propName = n.expression.name.text;
      if (propName === 'toString') {
        const recv = unwrapParens(n.expression.expression);
        if (ts.isIdentifier(recv) && sutImportedLocals.has(recv.text)) {
          found = true;
          return;
        }
        if (
          ts.isPropertyAccessExpression(recv) &&
          ts.isIdentifier(recv.expression) &&
          sutImportedLocals.has(recv.expression.text)
        ) {
          found = true;
          return;
        }
      }
      if (
        propName === 'call' &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === 'toString' &&
        n.expression.expression.getText(sf).includes('Function.prototype')
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return found;
}

function isErrorMessageAccess(expr: ts.Expression): boolean {
  const u = unwrapParens(expr);
  return ts.isPropertyAccessExpression(u) && u.name.text === 'message';
}

/**
 * Pure single-file TypeScript AST analyzer for candidate catching tests (ADR-006).
 * Performs zero disk I/O and zero type-checker instantiation.
 */
export function analyzeCandidateAst(candidateCode: string): AstAnalysisResult {
  const sf = ts.createSourceFile(
    'candidate.test.ts',
    candidateCode,
    ts.ScriptTarget.ES2024,
    true,
    ts.ScriptKind.TSX,
  );

  const imports: ImportRecord[] = [];
  const sutImportedLocals = new Map<string, { imported: string; specifier: string }>();
  const fsNamespaceLocals = new Set<string>();
  const fsReadFnLocals = new Set<string>();
  const assertLocals = new Set<string>(['assert']);

  // Pass 1: collect static imports so Pass 2 knows SUT & fs bindings regardless of order
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = getStringLiteralValue(stmt.moduleSpecifier);
    if (!spec) continue;
    const line = getLine(sf, stmt);
    const namedImports: { imported: string; local: string }[] = [];
    let defaultLocal: string | undefined;
    let namespaceLocal: string | undefined;

    const clause = stmt.importClause;
    if (clause && clause.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
      if (clause.name) {
        defaultLocal = clause.name.text;
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          namespaceLocal = clause.namedBindings.name.text;
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            namedImports.push({
              imported: el.propertyName?.text ?? el.name.text,
              local: el.name.text,
            });
          }
        }
      }
    }

    imports.push({
      specifier: spec,
      line,
      namedImports,
      ...(defaultLocal !== undefined ? { defaultLocal } : {}),
      ...(namespaceLocal !== undefined ? { namespaceLocal } : {}),
    });

    if (FS_MODULE_SPECIFIERS.has(spec)) {
      if (defaultLocal) fsNamespaceLocals.add(defaultLocal);
      if (namespaceLocal) fsNamespaceLocals.add(namespaceLocal);
      for (const ni of namedImports) {
        if (ni.imported === 'readFile' || ni.imported === 'readFileSync') {
          fsReadFnLocals.add(ni.local);
        } else if (ni.imported === 'promises') {
          fsNamespaceLocals.add(ni.local);
        }
      }
      continue;
    }

    if (spec === 'node:assert' || spec === 'node:assert/strict' || spec === 'assert') {
      if (defaultLocal) assertLocals.add(defaultLocal);
      if (namespaceLocal) assertLocals.add(namespaceLocal);
      continue;
    }

    if (!TEST_FRAMEWORK_SPECIFIERS.has(spec) && !spec.startsWith('node:')) {
      if (defaultLocal) {
        sutImportedLocals.set(defaultLocal, { imported: 'default', specifier: spec });
      }
      if (namespaceLocal) {
        sutImportedLocals.set(namespaceLocal, { imported: '*', specifier: spec });
      }
      for (const ni of namedImports) {
        sutImportedLocals.set(ni.local, { imported: ni.imported, specifier: spec });
      }
    }
  }

  let activeTestCount = 0;
  let skippedOrOnlyCount = 0;
  let hasExpectAssertionsZero = false;
  let expectAssertionsZeroLine: number | undefined;
  const referencedNames = new Set<string>();
  const callLines = new Set<number>();
  const assertions: AssertionRecord[] = [];
  const moduleMocks: ModuleMockRecord[] = [];
  let mockCallCount = 0;
  let spyOnCount = 0;
  let hasFakeTimers = false;
  let hasClockOrRandomStub = false;
  let hasEnvStub = false;
  const typeEscapeHatches: SignalSite[] = [];
  const nullishUnsafeCasts: SignalSite[] = [];
  const privateMemberAccesses: SignalSite[] = [];
  const timerCalls: SignalSite[] = [];
  const wallClockOrRandomCalls: SignalSite[] = [];
  const envReads: SignalSite[] = [];
  const callCountOrOrderSignals: SignalSite[] = [];
  const sourceTextInspectionSignals: SignalSite[] = [];
  const fsReadSignals: FsReadSignal[] = [];

  // Track inner AsExpressions already accounted for as part of `x as unknown as T`
  const consumedInnerCasts = new Set<ts.Node>();

  const visit = (node: ts.Node, insideSkippedSuite: boolean): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) {
      return;
    }

    // Track referenced identifiers & property names in executable code
    if (ts.isIdentifier(node)) {
      referencedNames.add(node.text);
    } else if (ts.isPropertyAccessExpression(node)) {
      referencedNames.add(node.name.text);

      // Detect process.env reads
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        node.name.text === 'env'
      ) {
        envReads.push({ line: getLine(sf, node), evidence: truncate(node.getText(sf)) });
      }

      // Detect .mock.calls.length / .mock.calls[...]
      if (
        node.name.text === 'calls' &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'mock'
      ) {
        const parent = node.parent;
        if (
          (ts.isPropertyAccessExpression(parent) && parent.name.text === 'length') ||
          ts.isElementAccessExpression(parent)
        ) {
          callCountOrOrderSignals.push({
            line: getLine(sf, parent),
            evidence: truncate(parent.getText(sf)),
          });
        }
      }

      // Detect (obj as any)._private
      if (node.name.text.startsWith('_')) {
        const recv = unwrapParens(node.expression);
        if (ts.isAsExpression(recv) || ts.isTypeAssertionExpression(recv)) {
          if (isUnsafeCastType(recv.type) || isDoubleCastThroughUnknown(recv)) {
            privateMemberAccesses.push({
              line: getLine(sf, node),
              evidence: truncate(node.getText(sf)),
            });
          }
        }
      }
    }

    // Detect bracket access to leading-underscore private properties: obj['_secret']
    if (ts.isElementAccessExpression(node)) {
      const key = getStringLiteralValue(node.argumentExpression);
      if (key?.startsWith('_')) {
        privateMemberAccesses.push({
          line: getLine(sf, node),
          evidence: truncate(node.getText(sf)),
        });
      }
    }

    // Detect null! / undefined! non-null assertions on nullish literals
    if (ts.isNonNullExpression(node) && isNullishLiteral(node.expression)) {
      nullishUnsafeCasts.push({ line: getLine(sf, node), evidence: truncate(node.getText(sf)) });
    }

    // Detect `as any`, `as unknown as T`, and nullish unsafe casts
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      if (!consumedInnerCasts.has(node)) {
        const isAny = node.type.kind === ts.SyntaxKind.AnyKeyword;
        const isNever = node.type.kind === ts.SyntaxKind.NeverKeyword;
        const isDoubleUnknown = isDoubleCastThroughUnknown(node);

        if (isDoubleUnknown) {
          const inner = unwrapParens(node.expression);
          consumedInnerCasts.add(inner);
          typeEscapeHatches.push({ line: getLine(sf, node), evidence: truncate(node.getText(sf)) });
          if (
            (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
            isNullishLiteral(inner.expression)
          ) {
            nullishUnsafeCasts.push({
              line: getLine(sf, node),
              evidence: truncate(node.getText(sf)),
            });
          }
        } else if (isAny) {
          typeEscapeHatches.push({ line: getLine(sf, node), evidence: truncate(node.getText(sf)) });
          if (isNullishLiteral(node.expression)) {
            nullishUnsafeCasts.push({
              line: getLine(sf, node),
              evidence: truncate(node.getText(sf)),
            });
          }
        } else if (isNever && isNullishLiteral(node.expression)) {
          nullishUnsafeCasts.push({
            line: getLine(sf, node),
            evidence: truncate(node.getText(sf)),
          });
        }
      }
    }

    // Detect zero-arg `new Date()`
    if (ts.isNewExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Date' &&
        (!node.arguments || node.arguments.length === 0)
      ) {
        wallClockOrRandomCalls.push({
          line: getLine(sf, node),
          evidence: truncate(node.getText(sf)),
        });
      }
    }

    if (ts.isCallExpression(node)) {
      callLines.add(getLine(sf, node));

      // Dynamic import('...')
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = getStringLiteralValue(node.arguments[0]);
        if (spec) {
          imports.push({ specifier: spec, line: getLine(sf, node), namedImports: [] });
        }
      }

      // require('...')
      if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const spec = getStringLiteralValue(node.arguments[0]);
        if (spec) {
          imports.push({ specifier: spec, line: getLine(sf, node), namedImports: [] });
        }
      }

      // Check test / describe registrations (avoid double-counting inner call of it.each([...])(...))
      const isInnerParameterizedCallee =
        ts.isCallExpression(node.parent) && node.parent.expression === node;

      if (!isInnerParameterizedCallee) {
        const chain = extractCalleeChain(node.expression);
        if (chain) {
          if (chain.rootName === 'describe' || chain.rootName === 'suite') {
            const hasSkipOrTodo = chain.properties.some((p) => p === 'skip' || p === 'todo');
            const hasOnly = chain.properties.includes('only');
            if (hasSkipOrTodo || hasOnly) {
              skippedOrOnlyCount += 1;
            }
            const nextSkipped = insideSkippedSuite || hasSkipOrTodo;
            ts.forEachChild(node, (child) => {
              visit(child, nextSkipped);
            });
            return;
          }

          if (chain.rootName === 'it' || chain.rootName === 'test') {
            const hasSkipOrTodo = chain.properties.some((p) => p === 'skip' || p === 'todo');
            const hasOnly = chain.properties.includes('only');
            if (hasSkipOrTodo || insideSkippedSuite) {
              skippedOrOnlyCount += 1;
            } else {
              activeTestCount += 1;
              if (hasOnly) {
                skippedOrOnlyCount += 1;
              }
            }
          }
        }
      }

      // Check expect.assertions(0)
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'expect' &&
        node.expression.name.text === 'assertions'
      ) {
        const arg0 = node.arguments[0] ? unwrapParens(node.arguments[0]) : undefined;
        if (arg0 && ts.isNumericLiteral(arg0) && Number(arg0.text) === 0) {
          hasExpectAssertionsZero = true;
          expectAssertionsZeroLine = getLine(sf, node);
        }
      }

      // Check Vitest expect(...).matcher(...) assertions
      const expectAssertion = tryParseExpectAssertion(node);
      if (expectAssertion) {
        const { expectArg, matcherName, matcherArgs, negated } = expectAssertion;
        const line = getLine(sf, node);
        const evidence = truncate(node.getText(sf));
        const isSnapshot = SNAPSHOT_MATCHERS.has(matcherName);
        const isCallCountOrOrder = CALL_COUNT_OR_ORDER_MATCHERS.has(matcherName);
        const isThreshold = THRESHOLD_MATCHERS.has(matcherName);

        let isTautological = false;
        if (
          !negated &&
          EQUALITY_MATCHERS.has(matcherName) &&
          matcherArgs[0] &&
          canonicalizeExpression(expectArg, sf) === canonicalizeExpression(matcherArgs[0], sf)
        ) {
          isTautological = true;
        } else if (isAlwaysTrueLiteralMatcher(expectArg, matcherName, negated)) {
          isTautological = true;
        }

        const firstMatcherStr = getStringLiteralValue(matcherArgs[0]);
        const isBrittleErrorMessage =
          ((matcherName === 'toThrow' || matcherName === 'toThrowError') &&
            firstMatcherStr !== undefined &&
            firstMatcherStr.trim().length >= 20) ||
          (isErrorMessageAccess(expectArg) &&
            (matcherName === 'toBe' ||
              matcherName === 'toEqual' ||
              matcherName === 'toStrictEqual') &&
            firstMatcherStr !== undefined &&
            firstMatcherStr.trim().length >= 20);

        const inspectsStackOrToString = exprInspectsStackOrSutToString(
          expectArg,
          sf,
          sutImportedLocals,
        );
        if (inspectsStackOrToString) {
          sourceTextInspectionSignals.push({ line, evidence });
        }
        if (isCallCountOrOrder) {
          callCountOrOrderSignals.push({ line, evidence });
        }

        const isStrong = STRONG_MATCHERS.has(matcherName);
        const isWeak = WEAK_MATCHERS.has(matcherName);

        assertions.push({
          line,
          matcherName,
          negated,
          isStrong,
          isWeak,
          isTautological,
          isSnapshot,
          isCallCountOrOrder,
          isThreshold,
          isBrittleErrorMessage,
          inspectsStackOrToString,
          evidence,
        });
      }

      // Check Node/Chai assert(...) / assert.<method>(...)
      if (ts.isIdentifier(node.expression) && assertLocals.has(node.expression.text)) {
        const line = getLine(sf, node);
        const arg0 = node.arguments[0];
        const isTautological =
          arg0 !== undefined && isAlwaysTrueLiteralMatcher(arg0, 'toBeTruthy', false);
        assertions.push({
          line,
          matcherName: 'assert',
          negated: false,
          isStrong: false,
          isWeak: true,
          isTautological,
          isSnapshot: false,
          isCallCountOrOrder: false,
          isThreshold: false,
          isBrittleErrorMessage: false,
          inspectsStackOrToString:
            arg0 !== undefined && exprInspectsStackOrSutToString(arg0, sf, sutImportedLocals),
          evidence: truncate(node.getText(sf)),
        });
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        assertLocals.has(node.expression.expression.text)
      ) {
        const method = node.expression.name.text;
        const line = getLine(sf, node);
        const arg0 = node.arguments[0];
        const arg1 = node.arguments[1];
        const isTautological =
          EQUALITY_MATCHERS.has(method) &&
          arg0 !== undefined &&
          arg1 !== undefined &&
          canonicalizeExpression(arg0, sf) === canonicalizeExpression(arg1, sf);
        const inspectsStackOrToString =
          arg0 !== undefined && exprInspectsStackOrSutToString(arg0, sf, sutImportedLocals);
        if (inspectsStackOrToString) {
          sourceTextInspectionSignals.push({ line, evidence: truncate(node.getText(sf)) });
        }
        assertions.push({
          line,
          matcherName: method,
          negated: method.startsWith('not'),
          isStrong: STRONG_MATCHERS.has(method),
          isWeak: WEAK_MATCHERS.has(method),
          isTautological,
          isSnapshot: false,
          isCallCountOrOrder: false,
          isThreshold: false,
          isBrittleErrorMessage: false,
          inspectsStackOrToString,
          evidence: truncate(node.getText(sf)),
        });
      }

      // Check vi.* / jest.* mock, spy, and timer calls
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        (node.expression.expression.text === 'vi' || node.expression.expression.text === 'jest')
      ) {
        const method = node.expression.name.text;
        const line = getLine(sf, node);
        if (method === 'mock' || method === 'doMock') {
          mockCallCount += 1;
          const spec = getStringLiteralValue(node.arguments[0]);
          if (spec) {
            moduleMocks.push({ specifier: spec, line });
          }
        } else if (method === 'fn') {
          mockCallCount += 1;
        } else if (method === 'spyOn') {
          mockCallCount += 1;
          spyOnCount += 1;
          const targetObj = node.arguments[0] ? unwrapParens(node.arguments[0]) : undefined;
          const propName = getStringLiteralValue(node.arguments[1]);
          if (
            targetObj &&
            ts.isIdentifier(targetObj) &&
            ((targetObj.text === 'Date' && propName === 'now') ||
              (targetObj.text === 'Math' && propName === 'random') ||
              (targetObj.text === 'performance' && propName === 'now'))
          ) {
            hasClockOrRandomStub = true;
          }
        } else if (method === 'stubGlobal') {
          mockCallCount += 1;
        } else if (method === 'stubEnv') {
          mockCallCount += 1;
          hasEnvStub = true;
        } else if (method === 'useFakeTimers') {
          hasFakeTimers = true;
        }
      }

      // Check Reflect.get / Object.getOwnPropertyDescriptor
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression)
      ) {
        const obj = node.expression.expression.text;
        const prop = node.expression.name.text;
        const line = getLine(sf, node);
        if (
          (obj === 'Reflect' && prop === 'get') ||
          (obj === 'Object' && prop === 'getOwnPropertyDescriptor')
        ) {
          privateMemberAccesses.push({ line, evidence: truncate(node.getText(sf)) });
        }

        // Wall-clock timers & Math.random()
        if ((obj === 'Date' && prop === 'now') || (obj === 'performance' && prop === 'now')) {
          timerCalls.push({ line, evidence: truncate(node.getText(sf)) });
        } else if (obj === 'process' && prop === 'hrtime') {
          timerCalls.push({ line, evidence: truncate(node.getText(sf)) });
        } else if (obj === 'Math' && prop === 'random') {
          wallClockOrRandomCalls.push({ line, evidence: truncate(node.getText(sf)) });
        }
      }

      // process.hrtime.bigint()
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'bigint' &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        ts.isIdentifier(node.expression.expression.expression) &&
        node.expression.expression.expression.text === 'process' &&
        node.expression.expression.name.text === 'hrtime'
      ) {
        timerCalls.push({ line: getLine(sf, node), evidence: truncate(node.getText(sf)) });
      }

      // fs.readFile / fs.readFileSync / fs.promises.readFile / readFileSync(...)
      const isFsReadDirect =
        ts.isIdentifier(node.expression) && fsReadFnLocals.has(node.expression.text);
      const isFsReadMember =
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === 'readFile' ||
          node.expression.name.text === 'readFileSync') &&
        ((ts.isIdentifier(node.expression.expression) &&
          fsNamespaceLocals.has(node.expression.expression.text)) ||
          (ts.isPropertyAccessExpression(node.expression.expression) &&
            node.expression.expression.name.text === 'promises' &&
            ts.isIdentifier(node.expression.expression.expression) &&
            fsNamespaceLocals.has(node.expression.expression.expression.text)));

      if ((isFsReadDirect || isFsReadMember) && node.arguments[0]) {
        const { literals, usesSourceDirAnchor } = collectStringLiteralsAndAnchors(
          node.arguments[0],
        );
        fsReadSignals.push({
          line: getLine(sf, node),
          evidence: truncate(node.getText(sf)),
          pathLiterals: literals,
          usesSourceDirAnchor,
        });
      }
    }

    ts.forEachChild(node, (child) => {
      visit(child, insideSkippedSuite);
    });
  };

  visit(sf, false);

  const tsDirectiveComments = scanTsDirectiveComments(candidateCode, sf);

  return {
    activeTestCount,
    skippedOrOnlyCount,
    hasExpectAssertionsZero,
    ...(expectAssertionsZeroLine !== undefined ? { expectAssertionsZeroLine } : {}),
    imports,
    sutImportedLocals,
    referencedNames,
    callLines,
    assertions,
    moduleMocks,
    mockCallCount,
    spyOnCount,
    hasFakeTimers,
    hasClockOrRandomStub,
    hasEnvStub,
    typeEscapeHatches,
    nullishUnsafeCasts,
    tsDirectiveComments,
    privateMemberAccesses,
    timerCalls,
    wallClockOrRandomCalls,
    envReads,
    callCountOrOrderSignals,
    sourceTextInspectionSignals,
    fsReadSignals,
  };
}
