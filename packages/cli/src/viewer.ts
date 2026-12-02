import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { BenchmarkRunSummarySchema, type BenchmarkRunSummary } from '@jittest-ts/benchmark';
import { PrVerificationReportSchema, type PrVerificationReport } from '@jittest-ts/core';
import {
  renderBenchmarkViewerHtml,
  renderReportHtml,
  type BenchmarkViewerIndex,
} from '@jittest-ts/report';

export const VIEWER_CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'none'; connect-src 'self'";

export interface StartReceiptViewerOptions {
  /** Path to a single `PrVerificationReport` JSON file or a benchmark run directory. */
  targetPath: string;
  /** Loopback port (default `0` for ephemeral OS-assigned port). */
  port?: number;
}

export interface RunningReceiptViewer {
  readonly mode: 'report' | 'benchmark';
  readonly host: '127.0.0.1';
  readonly port: number;
  /** Capability URL including the per-session secret path token. */
  readonly url: string;
  close(): Promise<void>;
}

type LoadedTarget =
  | { mode: 'report'; report: PrVerificationReport }
  | {
      mode: 'benchmark';
      summary: BenchmarkRunSummary;
      casesDir: string;
      casePathById: ReadonlyMap<string, string>;
    };

function safeCaseFileStem(caseId: string): string {
  return caseId.replace(/[^A-Za-z0-9._-]/g, '_');
}

async function loadViewerTarget(targetPath: string): Promise<LoadedTarget> {
  const abs = path.resolve(targetPath);
  const stat = await fs.stat(abs);

  if (stat.isDirectory()) {
    const summaryPath = path.join(abs, 'summary.json');
    const summaryRaw = await fs.readFile(summaryPath, 'utf8');
    const summary = BenchmarkRunSummarySchema.parse(JSON.parse(summaryRaw));
    const casesDir = path.join(abs, 'cases');
    const casePathById = new Map<string, string>();
    for (const entry of summary.entries) {
      if (entry.status === 'error') continue;
      const candidatePath = path.join(casesDir, `${safeCaseFileStem(entry.caseId)}.report.json`);
      casePathById.set(entry.caseId, candidatePath);
    }
    return { mode: 'benchmark', summary, casesDir, casePathById };
  }

  const raw = await fs.readFile(abs, 'utf8');
  const report = PrVerificationReportSchema.parse(JSON.parse(raw));
  return { mode: 'report', report };
}

const NOT_FOUND = 'Not Found\n';
const MISDIRECTED = 'Misdirected Request\n';

function sendResponse(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
): void {
  res.writeHead(status, {
    'content-type': contentType,
    'content-security-policy': VIEWER_CSP_HEADER,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'cache-control': 'no-store',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

/** True when the `Host` header names this loopback server (DNS-rebinding defense). */
export function isAllowedViewerHost(hostHeader: string | undefined, port: number): boolean {
  return hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`;
}

/**
 * Starts a loopback-only (`127.0.0.1`) zero-dependency HTTP server serving self-contained
 * execution receipt HTML and JSON endpoints (ADR-011). Every route lives under a random
 * per-session path token, and requests whose `Host` is not this loopback origin are rejected,
 * so a web page cannot read private receipts through DNS rebinding (S9).
 */
export async function startReceiptViewerServer(
  options: StartReceiptViewerOptions,
): Promise<RunningReceiptViewer> {
  const loaded = await loadViewerTarget(options.targetPath);
  const port = options.port ?? 0;
  const token = crypto.randomBytes(16).toString('base64url');
  const prefix = `/${token}`;
  let boundPort = port;

  const server = http.createServer((req, res) => {
    void (async () => {
      if (!isAllowedViewerHost(req.headers.host, boundPort)) {
        sendResponse(res, 421, 'text/plain; charset=utf-8', MISDIRECTED);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendResponse(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed\n');
        return;
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== prefix && !reqUrl.pathname.startsWith(`${prefix}/`)) {
        sendResponse(res, 404, 'text/plain; charset=utf-8', NOT_FOUND);
        return;
      }
      if (reqUrl.pathname === prefix) {
        // Relative case links only keep the token when the index URL ends in a slash.
        res.writeHead(308, { location: `${prefix}/`, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      const pathname = reqUrl.pathname.slice(prefix.length);

      if (loaded.mode === 'report') {
        if (pathname === '/' || pathname === '/index.html') {
          sendResponse(res, 200, 'text/html; charset=utf-8', renderReportHtml(loaded.report));
          return;
        }
        if (pathname === '/api/report.json') {
          sendResponse(
            res,
            200,
            'application/json; charset=utf-8',
            `${JSON.stringify(loaded.report, null, 2)}\n`,
          );
          return;
        }
        sendResponse(res, 404, 'text/plain; charset=utf-8', 'Not Found\n');
        return;
      }

      // Benchmark directory mode
      if (pathname === '/' || pathname === '/index.html') {
        const index: BenchmarkViewerIndex = {
          manifestName: loaded.summary.manifestName,
          startedAt: loaded.summary.startedAt,
          completedAt: loaded.summary.completedAt,
          replayMode: loaded.summary.replayMode,
          totalSelected: loaded.summary.totalSelected,
          succeeded: loaded.summary.succeeded,
          resumed: loaded.summary.resumed,
          failed: loaded.summary.failed,
          entries: loaded.summary.entries.map((e) => ({
            caseId: e.caseId,
            repoId: e.repoId,
            label: e.label,
            split: e.split,
            status: e.status,
            durationMs: e.durationMs,
            surfacedCount: e.surfacedCount,
            error: e.error,
            href: `cases/${encodeURIComponent(e.caseId)}`,
          })),
        };
        sendResponse(res, 200, 'text/html; charset=utf-8', renderBenchmarkViewerHtml(index));
        return;
      }

      if (pathname === '/api/summary.json') {
        sendResponse(
          res,
          200,
          'application/json; charset=utf-8',
          `${JSON.stringify(loaded.summary, null, 2)}\n`,
        );
        return;
      }

      const caseHtmlMatch = /^\/cases\/([^/]+)$/.exec(pathname);
      if (caseHtmlMatch) {
        const caseId = decodeURIComponent(caseHtmlMatch[1]!);
        const filePath = loaded.casePathById.get(caseId);
        if (!filePath) {
          sendResponse(res, 404, 'text/plain; charset=utf-8', 'Case Not Found\n');
          return;
        }
        const report = PrVerificationReportSchema.parse(
          JSON.parse(await fs.readFile(filePath, 'utf8')),
        );
        sendResponse(
          res,
          200,
          'text/html; charset=utf-8',
          renderReportHtml(report, { title: `jittest-ts · ${caseId}`, backHref: '../' }),
        );
        return;
      }

      const caseJsonMatch = /^\/api\/cases\/([^/]+)\.json$/.exec(pathname);
      if (caseJsonMatch) {
        const caseId = decodeURIComponent(caseJsonMatch[1]!);
        const filePath = loaded.casePathById.get(caseId);
        if (!filePath) {
          sendResponse(res, 404, 'text/plain; charset=utf-8', 'Case Not Found\n');
          return;
        }
        const raw = await fs.readFile(filePath, 'utf8');
        sendResponse(res, 200, 'application/json; charset=utf-8', raw);
        return;
      }

      sendResponse(res, 404, 'text/plain; charset=utf-8', 'Not Found\n');
    })().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      sendResponse(res, 500, 'text/plain; charset=utf-8', `Internal Error: ${msg}\n`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind loopback HTTP server.');
  }
  boundPort = addr.port;

  return {
    mode: loaded.mode,
    host: '127.0.0.1',
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}${prefix}/`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

/** Best-effort helper to launch a local URL in the OS default browser. */
export function openUrlInBrowser(url: string): void {
  try {
    const cmd =
      process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch {
    // Best-effort only; URL is always printed to stdout.
  }
}
