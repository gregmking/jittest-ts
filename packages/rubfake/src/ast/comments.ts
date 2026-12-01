import ts from 'typescript';
import { getLineFromPos } from './syntax.js';
import type { TsDirectiveComment } from './types.js';

const DIRECTIVE_RE = /@(ts-ignore|ts-expect-error|ts-nocheck)\b/;

/**
 * Finds `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck` directives using the parser's own
 * comment ranges (so comment-like text inside strings, templates, or regex literals is ignored).
 */
export function scanTsDirectiveComments(sf: ts.SourceFile): TsDirectiveComment[] {
  const text = sf.getFullText();
  const seen = new Set<number>();
  const results: TsDirectiveComment[] = [];

  const record = (ranges: readonly ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      const match = DIRECTIVE_RE.exec(text.slice(range.pos, range.end));
      if (match?.[1]) {
        results.push({
          directive: `@${match[1]}`,
          line: getLineFromPos(sf, range.pos),
          isNocheck: match[1] === 'ts-nocheck',
        });
      }
    }
  };

  const visit = (node: ts.Node): void => {
    record(ts.getLeadingCommentRanges(text, node.getFullStart()));
    record(ts.getTrailingCommentRanges(text, node.getEnd()));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  record(ts.getLeadingCommentRanges(text, sf.endOfFileToken.getFullStart()));

  return results.sort((a, b) => a.line - b.line);
}
