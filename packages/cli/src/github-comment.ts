import fs from 'node:fs/promises';
import { fetchWithRetry } from '@jittest-ts/platform';
import { STICKY_COMMENT_MARKER } from '@jittest-ts/report';

export type CommentMode = 'sticky' | 'new' | 'none';

export interface UpsertGitHubPrCommentInput {
  /** GitHub repository in `owner/repo` format. */
  repository: string;
  /** Pull request / issue number. */
  prNumber: number;
  /** Markdown comment body. */
  body: string;
  /** GitHub token with `pull-requests: write` permission. */
  token: string;
  /** `sticky` updates existing marked comment in place; `new` always creates; `none` skips. */
  mode?: CommentMode;
  /** GitHub REST API base URL (default `https://api.github.com`). */
  apiBaseUrl?: string;
  /** Injectable fetch implementation for unit tests. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in ms (default 15_000). */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface UpsertGitHubPrCommentResult {
  action: 'created' | 'updated' | 'skipped';
  commentId?: number;
  htmlUrl?: string;
}

interface GitHubUser {
  login?: string;
  type?: string;
}

interface GitHubIssueComment {
  id: number;
  body?: string;
  html_url?: string;
  user?: GitHubUser | null;
  performed_via_github_app?: { slug?: string } | null;
}

/** The login `GITHUB_TOKEN` comments under in Actions (`GET /user` is unavailable to it). */
export const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';
const MAX_COMMENT_PAGES = 30;

function normalizeBodyForSticky(body: string): string {
  return body.includes(STICKY_COMMENT_MARKER) ? body : `${STICKY_COMMENT_MARKER}\n\n${body}`;
}

/** Extracts the `rel="next"` URL from a GitHub `Link` header. */
export function nextPageUrl(linkHeader: string | null): string | undefined {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * True when `comment` was authored by the identity posting now: the authenticated user for PATs
 * and app tokens, or `github-actions[bot]` for `GITHUB_TOKEN`. Comments by anyone else are never
 * treated as the sticky comment, even if they contain the marker (B25).
 */
export function isOwnStickyComment(
  comment: GitHubIssueComment,
  selfLogin: string | undefined,
): boolean {
  if (typeof comment.body !== 'string' || !comment.body.includes(STICKY_COMMENT_MARKER)) {
    return false;
  }
  const login = comment.user?.login;
  if (selfLogin !== undefined) return login === selfLogin;
  // Identity unknown (GITHUB_TOKEN and GitHub App tokens cannot call GET /user): only bot
  // accounts qualify, which humans cannot impersonate. If it belongs to a different bot, the
  // PATCH fails with 403 and a new comment is created instead.
  return login === GITHUB_ACTIONS_BOT_LOGIN || comment.user?.type === 'Bot';
}

/**
 * Posts or updates a sticky pull-request comment using zero-dependency native `fetch` (ADR-011).
 * Sticky lookup follows pagination and only matches the poster's own comments; if updating
 * fails with 403/404 (e.g. the comment's author changed), a fresh comment is created instead.
 */
export async function upsertGitHubPrComment(
  input: UpsertGitHubPrCommentInput,
): Promise<UpsertGitHubPrCommentResult> {
  const mode: CommentMode = input.mode ?? 'sticky';
  if (mode === 'none') return { action: 'skipped' };

  const [owner, repo, ...rest] = input.repository.split('/');
  if (!owner || !repo || rest.length > 0) {
    throw new Error(`Invalid GitHub repository "${input.repository}". Expected "owner/repo".`);
  }

  const apiBase = (input.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${input.token}`,
    'content-type': 'application/json',
    'user-agent': 'jittest-ts',
    'x-github-api-version': '2022-11-28',
  };
  const request = (url: string, init: RequestInit): Promise<Response> =>
    fetchWithRetry(
      url,
      { ...init, headers },
      {
        timeoutMs: input.timeoutMs ?? 15_000,
        retry: { maxRetries: 2 },
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
    );
  const fail = async (what: string, res: Response): Promise<never> => {
    throw new Error(
      `GitHub API ${what} failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 300)}`,
    );
  };

  const repoPath = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const commentsUrl = `${repoPath}/issues/${input.prNumber}/comments`;
  const finalBody = mode === 'sticky' ? normalizeBodyForSticky(input.body) : input.body;

  const create = async (): Promise<UpsertGitHubPrCommentResult> => {
    const res = await request(commentsUrl, {
      method: 'POST',
      body: JSON.stringify({ body: finalBody }),
    });
    if (!res.ok) await fail('create comment', res);
    const created = (await res.json()) as GitHubIssueComment;
    return {
      action: 'created',
      commentId: created.id,
      ...(created.html_url !== undefined ? { htmlUrl: created.html_url } : {}),
    };
  };

  if (mode !== 'sticky') return create();

  // Identify ourselves: works for PATs and app installation tokens; GITHUB_TOKEN gets 403.
  let selfLogin: string | undefined;
  const me = await request(`${apiBase}/user`, { method: 'GET' }).catch(() => undefined);
  if (me?.ok) {
    selfLogin = ((await me.json()) as GitHubUser).login;
  } else {
    await me?.body?.cancel().catch(() => undefined);
  }

  // Collect every eligible marked comment, most trustworthy first: the exact identity (or
  // github-actions[bot] when the identity is unknown), then other bots in thread order.
  const exact: GitHubIssueComment[] = [];
  const otherBots: GitHubIssueComment[] = [];
  let url: string | undefined = `${commentsUrl}?per_page=100`;
  for (let page = 0; url && page < MAX_COMMENT_PAGES; page++) {
    const res = await request(url, { method: 'GET' });
    if (!res.ok) await fail('list comments', res);
    const comments = (await res.json()) as GitHubIssueComment[];
    for (const c of comments) {
      if (!isOwnStickyComment(c, selfLogin)) continue;
      const preferred = c.user?.login === (selfLogin ?? GITHUB_ACTIONS_BOT_LOGIN);
      (preferred ? exact : otherBots).push(c);
    }
    if (exact.length > 0) break; // Our own comment wins; no need to read further pages.
    url = nextPageUrl(res.headers.get('link'));
  }

  // A comment we cannot edit (another bot's) answers 403/404: try the next one, then create.
  let patch: Response | undefined;
  for (const candidate of [...exact, ...otherBots]) {
    const res = await request(`${repoPath}/issues/comments/${candidate.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ body: finalBody }),
    });
    if (res.status === 403 || res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      continue;
    }
    patch = res;
    break;
  }
  if (!patch) return create();
  if (!patch.ok) await fail('update comment', patch);
  const updated = (await patch.json()) as GitHubIssueComment;
  return {
    action: 'updated',
    commentId: updated.id,
    ...(updated.html_url !== undefined ? { htmlUrl: updated.html_url } : {}),
  };
}

/** Appends rendered Markdown to `$GITHUB_STEP_SUMMARY` when running inside GitHub Actions. */
export async function appendGitHubStepSummary(
  summaryFilePath: string,
  markdown: string,
): Promise<void> {
  await fs.appendFile(summaryFilePath, `${markdown.trimEnd()}\n\n`, 'utf8');
}
