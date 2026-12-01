import ts from 'typescript';
import { compactExcerpt } from '@jittest-ts/core';

export function getLine(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export function getLineFromPos(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

/** Single-line, length-bounded evidence excerpt for a node. */
export function evidenceOf(sf: ts.SourceFile, node: ts.Node): string {
  return compactExcerpt(node.getText(sf));
}

export function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

/** Unwraps parentheses, `as` casts, `<T>` assertions, `satisfies`, and `!` non-null assertions. */
export function unwrapCastsAndParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur)) {
      cur = cur.expression;
    } else if (
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

export function getStringLiteralValue(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  const unwrapped = ts.isExpression(node) ? unwrapParens(node) : node;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
}

export function isNullishLiteral(expr: ts.Expression): boolean {
  const u = unwrapParens(expr);
  if (u.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(u) && u.text === 'undefined') return true;
  return ts.isVoidExpression(u);
}

export function canonicalizeExpression(expr: ts.Expression, sf: ts.SourceFile): string {
  const u = unwrapParens(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return JSON.stringify(u.text);
  if (ts.isNumericLiteral(u)) return String(Number(u.text));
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
      if (ts.isShorthandPropertyAssignment(p)) return `${p.name.text}:${p.name.text}`;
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

function isStringLike(u: ts.Expression): u is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u);
}

export function isAlwaysTrueLiteralMatcher(
  expectArg: ts.Expression,
  matcherName: string,
  negated: boolean,
): boolean {
  if (negated) return false;
  const u = unwrapParens(expectArg);
  switch (matcherName) {
    case 'toBeTruthy':
      return (
        u.kind === ts.SyntaxKind.TrueKeyword ||
        (ts.isNumericLiteral(u) && Number(u.text) !== 0) ||
        (isStringLike(u) && u.text.length > 0)
      );
    case 'toBeFalsy':
      return (
        u.kind === ts.SyntaxKind.FalseKeyword ||
        u.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(u) && u.text === 'undefined') ||
        (ts.isNumericLiteral(u) && Number(u.text) === 0) ||
        (isStringLike(u) && u.text.length === 0)
      );
    case 'toBeNull':
      return u.kind === ts.SyntaxKind.NullKeyword;
    case 'toBeUndefined':
      return ts.isIdentifier(u) && u.text === 'undefined';
    case 'toBeDefined':
      return (
        u.kind === ts.SyntaxKind.TrueKeyword ||
        u.kind === ts.SyntaxKind.FalseKeyword ||
        ts.isNumericLiteral(u) ||
        isStringLike(u) ||
        ts.isObjectLiteralExpression(u) ||
        ts.isArrayLiteralExpression(u)
      );
    default:
      return false;
  }
}

/** Resolves `it.skip.each([...])('name', fn)`-style callees to their root identifier and properties. */
export function extractCalleeChain(
  expr: ts.Expression,
): { rootName: string; properties: string[] } | null {
  const props: string[] = [];
  let cur: ts.Expression = unwrapParens(expr);
  for (;;) {
    if (ts.isPropertyAccessExpression(cur)) {
      props.unshift(cur.name.text);
      cur = unwrapParens(cur.expression);
      continue;
    }
    if (ts.isCallExpression(cur)) {
      cur = unwrapParens(cur.expression);
      continue;
    }
    if (ts.isIdentifier(cur)) return { rootName: cur.text, properties: props };
    return null;
  }
}

export function collectStringLiteralsAndAnchors(node: ts.Node): {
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

export function isUnsafeCastType(typeNode: ts.TypeNode): boolean {
  return typeNode.kind === ts.SyntaxKind.AnyKeyword || typeNode.kind === ts.SyntaxKind.NeverKeyword;
}

export function isDoubleCastThroughUnknown(node: ts.AsExpression | ts.TypeAssertion): boolean {
  const inner = unwrapParens(node.expression);
  if (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) {
    return inner.type.kind === ts.SyntaxKind.UnknownKeyword;
  }
  return false;
}

export function isErrorMessageAccess(expr: ts.Expression): boolean {
  const u = unwrapCastsAndParens(expr);
  return ts.isPropertyAccessExpression(u) && u.name.text === 'message';
}
