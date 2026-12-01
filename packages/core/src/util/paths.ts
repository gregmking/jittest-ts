/** Matches TypeScript source extensions (`.ts`, `.tsx`, `.mts`, `.cts`). */
export const TS_SOURCE_EXT_RE = /\.[cm]?tsx?$/;
/** Matches TypeScript declaration files (`.d.ts`, `.d.mts`, `.d.cts`). */
export const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/;
/** Matches any JS/TS module extension (`.js`, `.mjs`, `.cts`, `.tsx`, ...). */
export const MODULE_EXT_RE = /\.[cm]?[jt]sx?$/i;

/** Converts Windows separators to POSIX separators. */
export function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

/** Strips a leading `file://` URL scheme and converts to POSIX separators. */
export function normalizeFilePath(p: string): string {
  return toPosix(p.replace(/^file:\/\/\/?/i, ''));
}

/** Removes leading and trailing slashes from a POSIX-ish relative path. */
export function trimSlashes(p: string): string {
  return toPosix(p).replace(/^\/+|\/+$/g, '');
}

/** Removes a trailing JS/TS module extension. */
export function stripModuleExtension(p: string): string {
  return p.replace(/\.[cm]?[jt]sx?$/, '');
}

/** Returns the extensionless basename of a module path (`src/a/foo.test.ts` -> `foo.test`). */
export function moduleStem(p: string): string {
  const norm = toPosix(p);
  return stripModuleExtension(norm.slice(norm.lastIndexOf('/') + 1));
}

/** POSIX dirname that returns `''` (not `'.'`) for top-level paths. */
export function posixDirname(p: string): string {
  const norm = toPosix(p);
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? '' : norm.slice(0, idx);
}

/** Joins a repo-relative POSIX directory (`''` = root) with a child segment. */
export function joinPosix(dir: string, child: string): string {
  return dir === '' ? child : `${dir}/${child}`;
}

/** Parent of a repo-relative POSIX directory; `null` once the root (`''`) is reached. */
export function parentPosixDir(dir: string): string | null {
  if (dir === '') return null;
  return posixDirname(dir);
}

export interface IsWithinOptions {
  /** Compare case-insensitively (Windows / macOS default file systems). */
  caseInsensitive?: boolean;
}

/**
 * True when `child` equals `parent` or lives beneath it, respecting path-segment
 * boundaries (so `/repo` does not contain `/repo-other`).
 */
export function isWithin(parent: string, child: string, options: IsWithinOptions = {}): boolean {
  let p = trimTrailingSlash(normalizeFilePath(parent));
  let c = normalizeFilePath(child);
  if (options.caseInsensitive) {
    p = p.toLowerCase();
    c = c.toLowerCase();
  }
  if (p === '') return true;
  return c === p || c.startsWith(`${p}/`);
}

function trimTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** True when `filePath` equals `suffixPath` or ends with `/<suffixPath>` (case-insensitive). */
export function pathEndsWithSegment(filePath: string, suffixPath: string): boolean {
  const f = normalizeFilePath(filePath).toLowerCase();
  const s = normalizeFilePath(suffixPath).toLowerCase();
  return f === s || f.endsWith(`/${s}`);
}

/** Escapes a literal string for use inside a `RegExp`. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
