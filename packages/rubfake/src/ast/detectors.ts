import ts from 'typescript';
import {
  CALL_COUNT_OR_ORDER_MATCHERS,
  CHAI_CALL_MATCHERS,
  CHAI_LANGUAGE_CHAINS,
  CHAI_PROPERTY_MATCHERS,
  EQUALITY_MATCHERS,
  JEST_MODIFIERS,
  SNAPSHOT_MATCHERS,
  STRONG_MATCHERS,
  THRESHOLD_MATCHERS,
  WEAK_MATCHERS,
} from './matchers.js';
import {
  canonicalizeExpression,
  collectStringLiteralsAndAnchors,
  evidenceOf,
  extractCalleeChain,
  getLine,
  getStringLiteralValue,
  isAlwaysTrueLiteralMatcher,
  isDoubleCastThroughUnknown,
  isErrorMessageAccess,
  isNullishLiteral,
  isUnsafeCastType,
  unwrapCastsAndParens,
  unwrapParens,
} from './syntax.js';
import type { AstAnalysisResult, SutImportBinding } from './types.js';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Mutable analysis state shared by all detectors during a single traversal. */
export interface DetectorContext {
  sf: ts.SourceFile;
  result: Mutable<AstAnalysisResult>;
  sutImportedLocals: ReadonlyMap<string, SutImportBinding>;
  fsNamespaceLocals: ReadonlySet<string>;
  fsReadFnLocals: ReadonlySet<string>;
  assertLocals: ReadonlySet<string>;
  /** Identifiers bound by `catch (x)` clauses (known error values). */
  errorBindings: ReadonlySet<string>;
  consumedInnerCasts: Set<ts.Node>;
}

const ERROR_LIKE_IDENTIFIER_RE = /^(?:e|ex|err|error|exception|caught|thrown)$|(?:Error|Err)$/;

/** True when `expr` is plausibly an Error value (catch binding, `*Error` constructor, err-named). */
function isErrorLikeReceiver(expr: ts.Expression, ctx: DetectorContext): boolean {
  const u = unwrapCastsAndParens(expr);
  if (ts.isIdentifier(u)) {
    return ctx.errorBindings.has(u.text) || ERROR_LIKE_IDENTIFIER_RE.test(u.text);
  }
  if (ts.isNewExpression(u) || ts.isCallExpression(u)) {
    const callee = unwrapParens(u.expression);
    return ts.isIdentifier(callee) && callee.text.endsWith('Error');
  }
  if (ts.isPropertyAccessExpression(u)) {
    return /^(?:error|err|cause|reason)$/i.test(u.name.text);
  }
  return false;
}

/**
 * Detects assertions over volatile error stack traces (`err.stack`) or SUT source text
 * (`fn.toString()`, `Function.prototype.toString.call(fn)`). Domain objects that merely have a
 * `stack` property (e.g. a Stack data structure) are not flagged.
 */
export function inspectsStackOrSutSource(expr: ts.Expression, ctx: DetectorContext): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isPropertyAccessExpression(n) &&
      n.name.text === 'stack' &&
      isErrorLikeReceiver(n.expression, ctx)
    ) {
      found = true;
      return;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const propName = n.expression.name.text;
      if (propName === 'toString') {
        const recv = unwrapParens(n.expression.expression);
        if (
          (ts.isIdentifier(recv) && ctx.sutImportedLocals.has(recv.text)) ||
          (ts.isPropertyAccessExpression(recv) &&
            ts.isIdentifier(recv.expression) &&
            ctx.sutImportedLocals.has(recv.expression.text))
        ) {
          found = true;
          return;
        }
      }
      if (
        propName === 'call' &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === 'toString' &&
        n.expression.expression.getText(ctx.sf).includes('Function.prototype')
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

interface ParsedExpectation {
  expectArg: ts.Expression;
  matcherName: string;
  matcherArgs: readonly ts.Expression[];
  negated: boolean;
}

/** Root `expect(x)`, `expect.soft(x)`, or `expect.poll(fn)` call, else `null`. */
function asExpectRoot(expr: ts.Expression): ts.Expression | null {
  const cur = unwrapParens(expr);
  if (!ts.isCallExpression(cur) || cur.arguments.length < 1) return null;
  const callee = unwrapParens(cur.expression);
  if (ts.isIdentifier(callee) && callee.text === 'expect') return cur.arguments[0]!;
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'expect' &&
    (callee.name.text === 'soft' || callee.name.text === 'poll')
  ) {
    return cur.arguments[0]!;
  }
  return null;
}

/** Collects property names between the `expect(...)` root and `expr` (outermost last). */
function collectExpectChain(
  expr: ts.Expression,
): { expectArg: ts.Expression; chain: string[] } | null {
  const chain: string[] = [];
  let cur: ts.Expression = unwrapParens(expr);
  while (ts.isPropertyAccessExpression(cur)) {
    chain.unshift(cur.name.text);
    const root = asExpectRoot(cur.expression);
    if (root) return { expectArg: root, chain };
    cur = unwrapParens(cur.expression);
  }
  return null;
}

function interpretChain(
  expectArg: ts.Expression,
  chain: readonly string[],
  matcherArgs: readonly ts.Expression[],
  form: 'call' | 'property',
): ParsedExpectation | null {
  const terminal = chain[chain.length - 1];
  if (terminal === undefined) return null;
  const modifiers = chain.slice(0, -1);
  const negated = modifiers.filter((m) => m === 'not').length % 2 === 1;

  // Jest/Vitest style: expect(x)[.not|.resolves|.rejects]*.matcher(...)
  if (
    form === 'call' &&
    modifiers.every((m) => JEST_MODIFIERS.has(m)) &&
    /^to[A-Z]/.test(terminal)
  ) {
    return { expectArg, matcherName: terminal, matcherArgs, negated };
  }

  // Chai style: expect(x).to.(not.)(deep.)be.equal(...) / expect(x).to.be.null;
  if (!modifiers.every((m) => CHAI_LANGUAGE_CHAINS.has(m))) return null;
  const table = form === 'call' ? CHAI_CALL_MATCHERS : CHAI_PROPERTY_MATCHERS;
  let matcherName = table[terminal];
  if (matcherName === undefined) return null;
  if (matcherName === 'toBe' && modifiers.includes('deep')) matcherName = 'toEqual';
  return { expectArg, matcherName, matcherArgs, negated };
}

function parseExpectCall(call: ts.CallExpression): ParsedExpectation | null {
  const parsed = collectExpectChain(call.expression);
  return parsed ? interpretChain(parsed.expectArg, parsed.chain, call.arguments, 'call') : null;
}

function parseExpectPropertyStatement(node: ts.PropertyAccessExpression): ParsedExpectation | null {
  const parsed = collectExpectChain(node);
  return parsed ? interpretChain(parsed.expectArg, parsed.chain, [], 'property') : null;
}

function recordExpectation(node: ts.Node, parsed: ParsedExpectation, ctx: DetectorContext): void {
  const { expectArg, matcherName, matcherArgs, negated } = parsed;
  const line = getLine(ctx.sf, node);
  const evidence = evidenceOf(ctx.sf, node);
  const isCallCountOrOrder = CALL_COUNT_OR_ORDER_MATCHERS.has(matcherName);

  const firstArg = matcherArgs[0];
  const isTautological =
    (!negated &&
      EQUALITY_MATCHERS.has(matcherName) &&
      firstArg !== undefined &&
      canonicalizeExpression(expectArg, ctx.sf) === canonicalizeExpression(firstArg, ctx.sf)) ||
    isAlwaysTrueLiteralMatcher(expectArg, matcherName, negated);

  const firstMatcherStr = getStringLiteralValue(firstArg);
  const longProse = firstMatcherStr !== undefined && firstMatcherStr.trim().length >= 20;
  const isBrittleErrorMessage =
    longProse &&
    (matcherName === 'toThrow' ||
      matcherName === 'toThrowError' ||
      (isErrorMessageAccess(expectArg) &&
        (matcherName === 'toBe' || matcherName === 'toEqual' || matcherName === 'toStrictEqual')));

  const inspectsStackOrToString = inspectsStackOrSutSource(expectArg, ctx);
  if (inspectsStackOrToString) ctx.result.sourceTextInspectionSignals.push({ line, evidence });
  if (isCallCountOrOrder) ctx.result.callCountOrOrderSignals.push({ line, evidence });

  ctx.result.assertions.push({
    line,
    matcherName,
    negated,
    isStrong: STRONG_MATCHERS.has(matcherName),
    isWeak: WEAK_MATCHERS.has(matcherName),
    isTautological,
    isSnapshot: SNAPSHOT_MATCHERS.has(matcherName),
    isCallCountOrOrder,
    isThreshold: THRESHOLD_MATCHERS.has(matcherName),
    isBrittleErrorMessage,
    inspectsStackOrToString,
    evidence,
  });
}

/** Identifier/property references, `process.env` reads, mock-call inspection, private probing. */
export function detectPropertyAccess(node: ts.Node, ctx: DetectorContext): void {
  const { sf, result } = ctx;
  if (ts.isIdentifier(node)) {
    result.referencedNames.add(node.text);
    return;
  }
  if (ts.isPropertyAccessExpression(node)) {
    result.referencedNames.add(node.name.text);

    if (
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process' &&
      node.name.text === 'env'
    ) {
      result.envReads.push({ line: getLine(sf, node), evidence: evidenceOf(sf, node) });
    }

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
        result.callCountOrOrderSignals.push({
          line: getLine(sf, parent),
          evidence: evidenceOf(sf, parent),
        });
      }
    }

    if (node.name.text.startsWith('_')) {
      const recv = unwrapParens(node.expression);
      if (
        (ts.isAsExpression(recv) || ts.isTypeAssertionExpression(recv)) &&
        (isUnsafeCastType(recv.type) || isDoubleCastThroughUnknown(recv))
      ) {
        result.privateMemberAccesses.push({
          line: getLine(sf, node),
          evidence: evidenceOf(sf, node),
        });
      }
    }

    // Chai property-form assertion statement: `expect(x).to.be.null;`
    if (ts.isExpressionStatement(node.parent)) {
      const parsed = parseExpectPropertyStatement(node);
      if (parsed) recordExpectation(node, parsed, ctx);
    }
  }

  if (ts.isElementAccessExpression(node)) {
    const key = getStringLiteralValue(node.argumentExpression);
    if (key?.startsWith('_')) {
      result.privateMemberAccesses.push({
        line: getLine(sf, node),
        evidence: evidenceOf(sf, node),
      });
    }
  }
}

/** `as any`, `as unknown as T`, `<any>x`, and nullish-literal unsafe casts (`null!`, `null as any`). */
export function detectCasts(node: ts.Node, ctx: DetectorContext): void {
  const { sf, result } = ctx;
  if (ts.isNonNullExpression(node) && isNullishLiteral(node.expression)) {
    result.nullishUnsafeCasts.push({ line: getLine(sf, node), evidence: evidenceOf(sf, node) });
  }

  if (!(ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))) return;
  if (ctx.consumedInnerCasts.has(node)) return;

  const site = { line: getLine(sf, node), evidence: evidenceOf(sf, node) };
  if (isDoubleCastThroughUnknown(node)) {
    const inner = unwrapParens(node.expression);
    ctx.consumedInnerCasts.add(inner);
    result.typeEscapeHatches.push(site);
    if (
      (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
      isNullishLiteral(inner.expression)
    ) {
      result.nullishUnsafeCasts.push(site);
    }
  } else if (node.type.kind === ts.SyntaxKind.AnyKeyword) {
    result.typeEscapeHatches.push(site);
    if (isNullishLiteral(node.expression)) result.nullishUnsafeCasts.push(site);
  } else if (node.type.kind === ts.SyntaxKind.NeverKeyword && isNullishLiteral(node.expression)) {
    result.nullishUnsafeCasts.push(site);
  }
}

/** Zero-argument `new Date()` (wall-clock read). */
export function detectNewDate(node: ts.Node, ctx: DetectorContext): void {
  if (
    ts.isNewExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'Date' &&
    (!node.arguments || node.arguments.length === 0)
  ) {
    ctx.result.wallClockOrRandomCalls.push({
      line: getLine(ctx.sf, node),
      evidence: evidenceOf(ctx.sf, node),
    });
  }
}

/**
 * Handles `describe`/`it`/`test` registrations. Returns the skipped-suite flag to use for the
 * node's children, or `undefined` when the node is not a registration.
 */
export function detectTestRegistration(
  node: ts.CallExpression,
  insideSkippedSuite: boolean,
  ctx: DetectorContext,
): boolean | undefined {
  // Avoid double-counting the inner call of it.each([...])(...)
  if (ts.isCallExpression(node.parent) && node.parent.expression === node) return undefined;
  const chain = extractCalleeChain(node.expression);
  if (!chain) return undefined;
  const hasSkipOrTodo = chain.properties.some((p) => p === 'skip' || p === 'todo');
  const hasOnly = chain.properties.includes('only');

  if (chain.rootName === 'describe' || chain.rootName === 'suite') {
    if (hasSkipOrTodo || hasOnly) ctx.result.skippedOrOnlyCount += 1;
    return insideSkippedSuite || hasSkipOrTodo;
  }
  if (chain.rootName === 'it' || chain.rootName === 'test') {
    if (hasSkipOrTodo || insideSkippedSuite) {
      ctx.result.skippedOrOnlyCount += 1;
    } else {
      ctx.result.activeTestCount += 1;
      if (hasOnly) ctx.result.skippedOrOnlyCount += 1;
    }
  }
  return undefined;
}

/** `expect(...)` (Jest/Vitest/chai forms), `expect.assertions(0)`, and node:assert calls. */
export function detectAssertionCalls(node: ts.CallExpression, ctx: DetectorContext): void {
  const { sf, result } = ctx;
  const callee = node.expression;

  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'expect' &&
    callee.name.text === 'assertions'
  ) {
    const arg0 = node.arguments[0] ? unwrapParens(node.arguments[0]) : undefined;
    if (arg0 && ts.isNumericLiteral(arg0) && Number(arg0.text) === 0) {
      result.hasExpectAssertionsZero = true;
      result.expectAssertionsZeroLine = getLine(sf, node);
    }
  }

  const parsed = parseExpectCall(node);
  if (parsed) recordExpectation(node, parsed, ctx);

  if (ts.isIdentifier(callee) && ctx.assertLocals.has(callee.text)) {
    const arg0 = node.arguments[0];
    const inspects = arg0 !== undefined && inspectsStackOrSutSource(arg0, ctx);
    result.assertions.push({
      line: getLine(sf, node),
      matcherName: 'assert',
      negated: false,
      isStrong: false,
      isWeak: true,
      isTautological: arg0 !== undefined && isAlwaysTrueLiteralMatcher(arg0, 'toBeTruthy', false),
      isSnapshot: false,
      isCallCountOrOrder: false,
      isThreshold: false,
      isBrittleErrorMessage: false,
      inspectsStackOrToString: inspects,
      evidence: evidenceOf(sf, node),
    });
  } else if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    ctx.assertLocals.has(callee.expression.text)
  ) {
    const method = callee.name.text;
    const line = getLine(sf, node);
    const [arg0, arg1] = node.arguments;
    const inspects = arg0 !== undefined && inspectsStackOrSutSource(arg0, ctx);
    if (inspects) result.sourceTextInspectionSignals.push({ line, evidence: evidenceOf(sf, node) });
    result.assertions.push({
      line,
      matcherName: method,
      negated: method.startsWith('not'),
      isStrong: STRONG_MATCHERS.has(method),
      isWeak: WEAK_MATCHERS.has(method),
      isTautological:
        EQUALITY_MATCHERS.has(method) &&
        arg0 !== undefined &&
        arg1 !== undefined &&
        canonicalizeExpression(arg0, sf) === canonicalizeExpression(arg1, sf),
      isSnapshot: false,
      isCallCountOrOrder: false,
      isThreshold: false,
      isBrittleErrorMessage: false,
      inspectsStackOrToString: inspects,
      evidence: evidenceOf(sf, node),
    });
  }
}

/** `vi.*` / `jest.*` mocks, spies, stubs, and fake timers. */
export function detectMocking(node: ts.CallExpression, ctx: DetectorContext): void {
  const callee = node.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    (callee.expression.text !== 'vi' && callee.expression.text !== 'jest')
  ) {
    return;
  }
  const { result } = ctx;
  const method = callee.name.text;
  const line = getLine(ctx.sf, node);
  switch (method) {
    case 'mock':
    case 'doMock': {
      result.mockCallCount += 1;
      const firstArg = node.arguments[0] ? unwrapParens(node.arguments[0]) : undefined;
      // Supports both vi.mock('./x') and Vitest 3's vi.mock(import('./x')).
      const spec =
        getStringLiteralValue(firstArg) ??
        (firstArg &&
        ts.isCallExpression(firstArg) &&
        firstArg.expression.kind === ts.SyntaxKind.ImportKeyword
          ? getStringLiteralValue(firstArg.arguments[0])
          : undefined);
      if (spec) result.moduleMocks.push({ specifier: spec, line });
      break;
    }
    case 'fn':
    case 'stubGlobal':
      result.mockCallCount += 1;
      break;
    case 'spyOn': {
      result.mockCallCount += 1;
      result.spyOnCount += 1;
      const targetObj = node.arguments[0] ? unwrapParens(node.arguments[0]) : undefined;
      const propName = getStringLiteralValue(node.arguments[1]);
      if (
        targetObj &&
        ts.isIdentifier(targetObj) &&
        ((targetObj.text === 'Date' && propName === 'now') ||
          (targetObj.text === 'Math' && propName === 'random') ||
          (targetObj.text === 'performance' && propName === 'now'))
      ) {
        result.hasClockOrRandomStub = true;
      }
      break;
    }
    case 'stubEnv':
      result.mockCallCount += 1;
      result.hasEnvStub = true;
      break;
    case 'useFakeTimers':
      result.hasFakeTimers = true;
      break;
    default:
      break;
  }
}

/** Reflection, wall-clock timers, randomness, and `process.hrtime`. */
export function detectReflectionAndClocks(node: ts.CallExpression, ctx: DetectorContext): void {
  const { sf, result } = ctx;
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const obj = callee.expression.text;
    const prop = callee.name.text;
    const site = { line: getLine(sf, node), evidence: evidenceOf(sf, node) };
    if (
      (obj === 'Reflect' && prop === 'get') ||
      (obj === 'Object' && prop === 'getOwnPropertyDescriptor')
    ) {
      result.privateMemberAccesses.push(site);
    }
    if (
      ((obj === 'Date' || obj === 'performance') && prop === 'now') ||
      (obj === 'process' && prop === 'hrtime')
    ) {
      result.timerCalls.push(site);
    } else if (obj === 'Math' && prop === 'random') {
      result.wallClockOrRandomCalls.push(site);
    }
  }

  if (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'bigint' &&
    ts.isPropertyAccessExpression(callee.expression) &&
    ts.isIdentifier(callee.expression.expression) &&
    callee.expression.expression.text === 'process' &&
    callee.expression.name.text === 'hrtime'
  ) {
    result.timerCalls.push({ line: getLine(sf, node), evidence: evidenceOf(sf, node) });
  }
}

/** Dynamic `import('...')` and `require('...')` specifiers. */
export function detectDynamicImports(node: ts.CallExpression, ctx: DetectorContext): void {
  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  if (!isDynamicImport && !isRequire) return;
  const spec = getStringLiteralValue(node.arguments[0]);
  if (spec) {
    ctx.result.imports.push({ specifier: spec, line: getLine(ctx.sf, node), namedImports: [] });
  }
}

/** `fs.readFile*` calls whose path arguments may point at repository source files. */
export function detectFsReads(node: ts.CallExpression, ctx: DetectorContext): void {
  const callee = node.expression;
  const isFsReadDirect = ts.isIdentifier(callee) && ctx.fsReadFnLocals.has(callee.text);
  const isFsReadMember =
    ts.isPropertyAccessExpression(callee) &&
    (callee.name.text === 'readFile' || callee.name.text === 'readFileSync') &&
    ((ts.isIdentifier(callee.expression) && ctx.fsNamespaceLocals.has(callee.expression.text)) ||
      (ts.isPropertyAccessExpression(callee.expression) &&
        callee.expression.name.text === 'promises' &&
        ts.isIdentifier(callee.expression.expression) &&
        ctx.fsNamespaceLocals.has(callee.expression.expression.text)));

  if ((isFsReadDirect || isFsReadMember) && node.arguments[0]) {
    const { literals, usesSourceDirAnchor } = collectStringLiteralsAndAnchors(node.arguments[0]);
    ctx.result.fsReadSignals.push({
      line: getLine(ctx.sf, node),
      evidence: evidenceOf(ctx.sf, node),
      pathLiterals: literals,
      usesSourceDirAnchor,
    });
  }
}
