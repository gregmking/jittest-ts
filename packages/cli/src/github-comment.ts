import fs from 'node:fs/promises';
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
}

export interface UpsertGitHubPrCommentResult {
  action: 'created' | 'updated' | 'skipped';
  commentId?: number;
  htmlUrl?: string;
}

interface GitHubIssueComment {
  id: number;
  body?: string;
  html_url?: string;
}

function normalizeBodyForSticky(body: string): string {
  return body.includes(STICKY_COMMENT_MARKER) ? body : `${STICKY_COMMENT_MARKER}\n\n${body}`;
}

/**
 * Posts or updates a sticky pull-request comment using zero-dependency native `fetch` (ADR-011).
 */
export async function upsertGitHubPrComment(
  input: UpsertGitHubPrCommentInput,
): Promise<UpsertGitHubPrCommentResult> {
  const mode: CommentMode = input.mode ?? 'sticky';
  if (mode === 'none') return { action: 'skipped' };

  const [owner, repo] = input.repository.split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid GitHub repository "${input.repository}". Expected "owner/repo".`);
  }

  const fetchFn = input.fetchImpl ?? fetch;
  const apiBase = (input.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${input.token}`,
    'content-type': 'application/json',
    'user-agent': 'jittest-ts',
    'x-github-api-version': '2022-11-28',
  };

  const commentsUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${input.prNumber}/comments`;
  const finalBody = mode === 'sticky' ? normalizeBodyForSticky(input.body) : input.body;

  if (mode === 'sticky') {
    const listRes = await fetchFn(`${commentsUrl}?per_page=100`, { method: 'GET', headers });
    if (!listRes.ok) {
      throw new Error(
        `GitHub API list comments failed (${listRes.status}): ${(await listRes.text()).slice(0, 300)}`,
      );
    }
    const comments = (await listRes.json()) as GitHubIssueComment[];
    const existing = comments.find(
      (c) => typeof c.body === 'string' && c.body.includes(STICKY_COMMENT_MARKER),
    );
    if (existing) {
      const patchUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${existing.id}`;
      const patchRes = await fetchFn(patchUrl, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ body: finalBody }),
      });
      if (!patchRes.ok) {
        throw new Error(
          `GitHub API update comment failed (${patchRes.status}): ${(await patchRes.text()).slice(0, 300)}`,
        );
      }
      const updated = (await patchRes.json()) as GitHubIssueComment;
      return {
        action: 'updated',
        commentId: updated.id,
        ...(updated.html_url !== undefined ? { htmlUrl: updated.html_url } : {}),
      };
    }
  }

  const createRes = await fetchFn(commentsUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: finalBody }),
  });
  if (!createRes.ok) {
    throw new Error(
      `GitHub API create comment failed (${createRes.status}): ${(await createRes.text()).slice(0, 300)}`,
    );
  }
  const created = (await createRes.json()) as GitHubIssueComment;
  return {
    action: 'created',
    commentId: created.id,
    ...(created.html_url !== undefined ? { htmlUrl: created.html_url } : {}),
  };
}

/** Appends rendered Markdown to `$GITHUB_STEP_SUMMARY` when running inside GitHub Actions. */
export async function appendGitHubStepSummary(
  summaryFilePath: string,
  markdown: string,
): Promise<void> {
  await fs.appendFile(summaryFilePath, `${markdown.trimEnd()}\n\n`, 'utf8');
}
