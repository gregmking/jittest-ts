import {
  DECLARATION_FILE_RE,
  TS_SOURCE_EXT_RE,
  isLockfilePath as isLockfilePathShared,
  type ChangedFile,
  type DiffHunk,
  type FileCategory,
  type FileChangeStatus,
} from '@jittest-ts/core';

const CONFIG_PATTERNS: readonly RegExp[] = [
  /(^|\/)package\.json$/,
  /(^|\/)pnpm-workspace\.yaml$/,
  /(^|\/)tsconfig(\.[^/]+)?\.json$/,
  /(^|\/)vite(st)?\.config\.[cm]?[jt]s$/,
  /(^|\/)vitest\.workspace\.[cm]?[jt]s$/,
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|npm-shrinkwrap\.json)$/,
];

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)__tests__\/.*\.[cm]?[jt]sx?$/,
  /(^|\/)tests?\/.*\.[cm]?[jt]sx?$/,
];

export function isLockfilePath(posixPath: string): boolean {
  return isLockfilePathShared(posixPath);
}

export function classifyFileCategory(posixPath: string): FileCategory {
  const normalized = posixPath.replaceAll('\\', '/');
  if (CONFIG_PATTERNS.some((p) => p.test(normalized))) return 'config';
  if (TEST_FILE_PATTERNS.some((p) => p.test(normalized))) return 'test';
  if (TS_SOURCE_EXT_RE.test(normalized) && !DECLARATION_FILE_RE.test(normalized)) return 'source';
  return 'other';
}

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  '\\': 0x5c,
};

/**
 * Decodes a git C-style quoted path (`"caf\303\251 \"x\".ts"`) into UTF-8 text.
 * Unquoted input is returned unchanged.
 */
export function unquoteGitPath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      const ch = String.fromCodePoint(body.codePointAt(i)!);
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += ch.length - 1;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      continue;
    }
    if (/[0-7]/.test(next)) {
      const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1))![0];
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      i += octal.length;
      continue;
    }
    const mapped = C_ESCAPES[next];
    bytes.push(mapped ?? next.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parses a `---`/`+++` header path. Unquoted paths containing spaces are terminated by a TAB
 * (git appends one), and `/dev/null` marks an added/deleted side.
 */
function parseHeaderPath(raw: string, prefix: 'a/' | 'b/'): string | null {
  let value = raw;
  if (!value.startsWith('"')) {
    const tab = value.indexOf('\t');
    if (tab !== -1) value = value.slice(0, tab);
  } else {
    value = value.trimEnd();
  }
  if (value === '/dev/null') return null;
  const decoded = unquoteGitPath(value);
  return decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
}

/**
 * Fallback for blocks without `---`/`+++` lines (mode-only or binary changes): splits the
 * `diff --git a/<p> b/<p>` header, which is unambiguous when both sides are identical.
 */
function parseGitHeaderPaths(rest: string): { oldPath: string; newPath: string } | null {
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
  if (quoted?.[1]?.startsWith('"') || quoted?.[2]?.startsWith('"')) {
    const oldRaw = unquoteGitPath(quoted[1]!);
    const newRaw = unquoteGitPath(quoted[2]!);
    return {
      oldPath: oldRaw.replace(/^a\//, ''),
      newPath: newRaw.replace(/^b\//, ''),
    };
  }
  // Unquoted: "a/<p> b/<p>" has length 2*len(p) + 5 when old and new paths match.
  if ((rest.length - 5) % 2 === 0) {
    const len = (rest.length - 5) / 2;
    const candidate = rest.slice(2, 2 + len);
    if (rest === `a/${candidate} b/${candidate}`) {
      return { oldPath: candidate, newPath: candidate };
    }
  }
  if (quoted?.[1] && quoted[2]) {
    return { oldPath: quoted[1].replace(/^a\//, ''), newPath: quoted[2].replace(/^b\//, '') };
  }
  return null;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface FileBlock {
  headerRest: string;
  oldPath?: string;
  newPath?: string;
  status: FileChangeStatus;
  hunks: DiffHunk[];
  sawHunk: boolean;
}

/**
 * Parses `git diff --unified=0 --find-renames --src-prefix=a/ --dst-prefix=b/` output into
 * structured ChangedFile records. Paths come from the unambiguous `---`/`+++` and
 * `rename from/to` lines, falling back to the `diff --git` header only for blocks without them.
 */
export function parseUnifiedDiff(diffText: string): ChangedFile[] {
  const lines = diffText.split(/\r?\n/);
  const files: ChangedFile[] = [];
  let block: FileBlock | null = null;
  let currentHunk: DiffHunk | null = null;

  const flush = (): void => {
    if (!block) return;
    if (currentHunk) {
      block.hunks.push(currentHunk);
      currentHunk = null;
    }
    let { oldPath, newPath } = block;
    if (oldPath === undefined || newPath === undefined) {
      const fromHeader = parseGitHeaderPaths(block.headerRest);
      oldPath ??= fromHeader?.oldPath;
      newPath ??= fromHeader?.newPath;
    }
    const finalPath = block.status === 'deleted' ? (oldPath ?? newPath) : (newPath ?? oldPath);
    if (finalPath) {
      files.push({
        path: finalPath,
        status: block.status,
        category: classifyFileCategory(finalPath),
        hunks: block.hunks,
        ...(block.status === 'renamed' && oldPath ? { previousPath: oldPath } : {}),
      });
    }
    block = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      block = {
        headerRest: line.slice('diff --git '.length),
        status: 'modified',
        hunks: [],
        sawHunk: false,
      };
      continue;
    }

    if (!block) continue;

    if (!block.sawHunk) {
      if (line.startsWith('new file mode ')) {
        block.status = 'added';
      } else if (line.startsWith('deleted file mode ')) {
        block.status = 'deleted';
      } else if (line.startsWith('rename from ')) {
        block.status = 'renamed';
        block.oldPath = unquoteGitPath(line.slice('rename from '.length));
      } else if (line.startsWith('rename to ')) {
        block.status = 'renamed';
        block.newPath = unquoteGitPath(line.slice('rename to '.length));
      } else if (line.startsWith('--- ')) {
        const p = parseHeaderPath(line.slice(4), 'a/');
        if (p !== null) block.oldPath ??= p;
      } else if (line.startsWith('+++ ')) {
        const p = parseHeaderPath(line.slice(4), 'b/');
        if (p !== null) block.newPath ??= p;
      }
    }

    if (line.startsWith('@@ ')) {
      const hunkMatch = HUNK_HEADER_RE.exec(line);
      if (hunkMatch) {
        block.sawHunk = true;
        if (currentHunk) block.hunks.push(currentHunk);
        currentHunk = {
          oldStart: Number.parseInt(hunkMatch[1]!, 10),
          oldCount: hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1,
          newStart: Number.parseInt(hunkMatch[3]!, 10),
          newCount: hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1,
          addedLines: [],
          removedLines: [],
        };
      }
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith('+')) {
      currentHunk.addedLines.push(line.slice(1));
    } else if (line.startsWith('-')) {
      currentHunk.removedLines.push(line.slice(1));
    }
    // Ignore context lines (' ') and '\ No newline at end of file'
  }

  flush();
  return files;
}
