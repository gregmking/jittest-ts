// Minimal GitHub REST stub for the action smoke test: records every request so the workflow can
// assert that a sticky comment is created on the first run and updated in place on the second.
import fs from 'node:fs';
import http from 'node:http';

const [port, logFile] = [Number(process.argv[2] ?? 8787), process.argv[3] ?? 'stub-log.jsonl'];
const comments = [];

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      fs.appendFileSync(logFile, `${JSON.stringify({ method: req.method, url: req.url })}\n`);
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url === '/user')
        return send(403, { message: 'Resource not accessible by integration' });
      const patch = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(req.url ?? '');
      if (req.method === 'PATCH' && patch) {
        const c = comments.find((x) => x.id === Number(patch[1]));
        if (!c) return send(404, {});
        c.body = JSON.parse(body).body;
        return send(200, c);
      }
      if (/\/issues\/\d+\/comments/.test(req.url ?? '')) {
        if (req.method === 'GET') return send(200, comments);
        if (req.method === 'POST') {
          const c = {
            id: comments.length + 1,
            body: JSON.parse(body).body,
            html_url: 'https://github.test/c',
            user: { login: 'github-actions[bot]', type: 'Bot' },
          };
          comments.push(c);
          return send(201, c);
        }
      }
      send(404, { message: 'not found' });
    });
  })
  .listen(port, '127.0.0.1', () => console.log(`stub GitHub API on 127.0.0.1:${port}`));
