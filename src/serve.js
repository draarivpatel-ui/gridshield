import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const envPort = Number(process.env.PORT);
const PORT = Number.isInteger(envPort) && envPort >= 0 && envPort < 65536 ? envPort : 4178;
const HOST = '127.0.0.1';

const HTML = 'text/html; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
const SVG = 'image/svg+xml';

// Allowlist of exact routes; nothing user-controlled ever reaches the filesystem path.
const ROUTES = new Map([
  ['/', { file: 'index.html', type: HTML }],
  ['/index.html', { file: 'index.html', type: HTML }],
  ['/styles.css', { file: 'styles.css', type: CSS }],
  ['/favicon.svg', { file: 'favicon.svg', type: SVG }],
  ['/src/app.js', { file: 'src/app.js', type: JS }],
  ['/src/dispatch.js', { file: 'src/dispatch.js', type: JS }],
  ['/src/powerflow.js', { file: 'src/powerflow.js', type: JS }],
  ['/src/contingency.js', { file: 'src/contingency.js', type: JS }],
  ['/src/exports.js', { file: 'src/exports.js', type: JS }],
  ['/src/sha256.js', { file: 'src/sha256.js', type: JS }],
  ['/src/resilience.js', { file: 'src/resilience.js', type: JS }],
  ['/src/state.js', { file: 'src/state.js', type: JS }],
  ['/src/selftest.js', { file: 'src/selftest.js', type: JS }]
]);

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const server = createServer((req, res) => {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Method not allowed');
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }

  const route = ROUTES.get(pathname);
  if (!route) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  readFile(join(ROOT, route.file))
    .then(body => {
      res.writeHead(200, {
        'Content-Type': route.type,
        'Content-Length': body.length
      });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
    })
    .catch(() => {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    });
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : PORT;
  console.log(`GridShield dev server: http://${HOST}:${boundPort}/`);
});
