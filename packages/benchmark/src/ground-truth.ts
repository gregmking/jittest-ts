import path from 'node:path';

/**
 * Matches relative module specifiers in static/dynamic imports, re-exports, `require`, and Vitest
 * module helpers (`vi.mock`, `vi.importActual`, ...). Group 1 = prefix, 2 = quote, 3 = specifier.
 */
const RELATIVE_SPECIFIER_RE =
  /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bvi\.(?:mock|doMock|unmock|doUnmock|importActual|importMock)\s*\(\s*)(['"])(\.\.?(?:\/[^'"\n]*)?)\2/g;

/**
 * Rewrites the relative specifiers of a test written at `originalPath` so they resolve to the
 * same files when the code runs from `targetDir` (both repo-relative POSIX paths). Ground-truth
 * tests run from the package's ephemeral test folder, not their original location.
 */
export function rebaseRelativeImports(
  code: string,
  originalPath: string,
  targetDir: string,
): string {
  const fromDir = path.posix.dirname(originalPath);
  return code.replace(
    RELATIVE_SPECIFIER_RE,
    (_match, prefix: string, quote: string, spec: string) => {
      const resolved = path.posix.join(fromDir, spec);
      let rebased = path.posix.relative(targetDir, resolved) || '.';
      if (!rebased.startsWith('.')) rebased = `./${rebased}`;
      // Keep a trailing slash (directory import) if the original had one.
      if (spec.endsWith('/') && !rebased.endsWith('/')) rebased += '/';
      return `${prefix}${quote}${rebased}${quote}`;
    },
  );
}
