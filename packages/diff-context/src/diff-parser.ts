import type { ChangedFile, DiffHunk, FileCategory, FileChangeStatus } from '@jittest-ts/core';

const LOCKFILE_NAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'npm-shrinkwrap.json',
]);

const CONFIG_PATTERNS: readonly RegExp[] = [
  /(^|\/)package\.json$/,
  /(^|\/)pnpm-workspace\.yaml$/,
  /(^|\/)tsconfig(\.[^/]+)?\.json$/,
  /(^|\/)vitest\.config\.[cm]?[jt]s$/,
  /(^|\/)vite\.config\.[cm]?[jt]s$/,
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|npm-shrinkwrap\.json)$/,
];

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)__tests__\/.*\.[cm]?[jt]sx?$/,
  /(^|\/)tests?\/.*\.[cm]?[jt]sx?$/,
];

const TS_SOURCE_PATTERN = /\.[cm]?tsx?$/;
const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/;

export function isLockfilePath(posixPath: string): boolean {
  const normalized = posixPath.replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return LOCKFILE_NAMES.has(base);
}

export function classifyFileCategory(posixPath: string): FileCategory {
  const normalized = posixPath.replaceAll('\\', '/');

  for (const pattern of CONFIG_PATTERNS) {
    if (pattern.test(normalized)) {
      return 'config';
    }
  }

  for (const pattern of TEST_FILE_PATTERNS) {
    if (pattern.test(normalized)) {
      return 'test';
    }
  }

  if (TS_SOURCE_PATTERN.test(normalized) && !DECLARATION_FILE_PATTERN.test(normalized)) {
    return 'source';
  }

  return 'other';
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll('\\\\', '\\');
  }
  return trimmed;
}

function stripDiffPrefix(rawPath: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(rawPath);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses `git diff --unified=0 --find-renames --no-color` output into structured ChangedFile records.
 */
export function parseUnifiedDiff(diffText: string): ChangedFile[] {
  const lines = diffText.split(/\r?\n/);
  const files: ChangedFile[] = [];

  let current: {
    oldPath: string;
    newPath: string;
    status: FileChangeStatus;
    hunks: DiffHunk[];
  } | null = null;
  let currentHunk: DiffHunk | null = null;

  const flushCurrent = (): void => {
    if (!current) return;
    if (currentHunk) {
      current.hunks.push(currentHunk);
      currentHunk = null;
    }

    const finalPath = current.status === 'deleted' ? current.oldPath : current.newPath;
    const record: ChangedFile = {
      path: finalPath,
      status: current.status,
      category: classifyFileCategory(finalPath),
      hunks: current.hunks,
      ...(current.status === 'renamed' ? { previousPath: current.oldPath } : {}),
    };
    files.push(record);
    current = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushCurrent();

      // Match both unquoted and quoted paths in `diff --git a/... b/...`
      const match = /^diff --git ("[^"]+"|\S+) ("[^"]+"|\S+)$/.exec(line);
      if (!match || !match[1] || !match[2]) {
        continue;
      }
      current = {
        oldPath: stripDiffPrefix(match[1], 'a/'),
        newPath: stripDiffPrefix(match[2], 'b/'),
        status: 'modified',
        hunks: [],
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith('new file mode ')) {
      current.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      current.status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ')) {
      current.status = 'renamed';
      current.oldPath = unquoteGitPath(line.slice('rename from '.length));
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.status = 'renamed';
      current.newPath = unquoteGitPath(line.slice('rename to '.length));
      continue;
    }

    if (line.startsWith('@@ ')) {
      const hunkMatch = HUNK_HEADER_RE.exec(line);
      if (hunkMatch) {
        if (currentHunk) {
          current.hunks.push(currentHunk);
        }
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

  flushCurrent();
  return files;
}
