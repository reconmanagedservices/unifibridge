// Test server: serves fixtures (optionally paced like a live stream) and mock
// pages that use MSE the way UniFi Protect's web player is understood to.
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const PORT = Number(process.env.PORT || 4173);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mp4': 'video/mp4', '.css': 'text/css' };

function safeJoin(base, p) {
  const full = normalize(join(base, p));
  if (!full.startsWith(base)) throw new Error('bad path');
  return full;
}

createServer((req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    let file;
    if (url.pathname.startsWith('/fixtures/')) file = safeJoin(join(ROOT, 'fixtures'), url.pathname.slice(10));
    // Benchmark clips (npm run bench:clips); not committed.
    else if (url.pathname.startsWith('/bench/')) file = safeJoin(join(ROOT, '.cache/bench'), url.pathname.slice(7));
    else if (url.pathname.startsWith('/site/')) file = safeJoin(join(HERE, 'site'), url.pathname.slice(6));
    else if (url.pathname.startsWith('/protect/') || url.pathname.startsWith('/plain/'))
      file = safeJoin(join(HERE, 'site'), url.pathname.endsWith('/') ? url.pathname + 'index.html' : url.pathname);
    else {
      res.writeHead(404).end();
      return;
    }
    const size = statSync(file).size;
    res.setHeader('content-type', TYPES[extname(file)] || 'application/octet-stream');
    res.setHeader('cache-control', 'no-store');
    // Only media is paced; pages that carry ?pace= pass it on to their fetches.
    const pace = extname(file) === '.mp4' ? Number(url.searchParams.get('pace') || 0) : 0;
    if (!pace) {
      res.setHeader('content-length', size);
      createReadStream(file).pipe(res);
      return;
    }
    // Live emulation: deliver the file over `pace` seconds in 50 ms ticks.
    const buf = readFileSync(file);
    const ticks = Math.max(1, Math.round((pace * 1000) / 50));
    const per = Math.ceil(buf.length / ticks);
    let o = 0;
    const t = setInterval(() => {
      if (o >= buf.length || res.destroyed) {
        clearInterval(t);
        res.end();
        return;
      }
      res.write(buf.subarray(o, o + per));
      o += per;
    }, 50);
  } catch {
    res.writeHead(404).end();
  }
}).listen(PORT, () => console.log(`e2e server on http://localhost:${PORT}`));
