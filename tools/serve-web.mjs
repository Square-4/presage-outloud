// Serves the app on http://127.0.0.1:5178 for the browser-only simulator (no camera, no SDK).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const ROOT = normalize(join(import.meta.dirname, '..'));
const ALLOWED = /^\/(index\.html|styles\.css|dist\/(renderer\.js|decks\.json))$/;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
const port = Number(process.env.PORT) || 5178;

createServer(async (req, res) => {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (path === '/') path = '/index.html';
  if (!ALLOWED.test(path)) { res.writeHead(404).end('not found'); return; }
  try {
    const body = await readFile(join(ROOT, path));
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  } catch { res.writeHead(404).end('not found'); }
}).listen(port, '127.0.0.1', () => console.log(`Out Loud simulator: http://127.0.0.1:${port}`));
