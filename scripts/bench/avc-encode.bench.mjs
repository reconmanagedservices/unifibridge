// WebCodecs H.264 encode throughput in the bundled Chromium (the re-encode
// half of the pipeline). Usage: node scripts/bench/avc-encode.bench.mjs
import { createServer } from 'node:http';
import { chromium } from 'playwright';

// WebCodecs needs a secure context; localhost qualifies.
const server = createServer((_, res) => res.end('<!doctype html>')).listen(0);
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(`http://localhost:${port}/`);
const rows = await page.evaluate(async () => {
  const out = [];
  for (const [w, h, codec] of [[1920, 1080, 'avc1.640028'], [1280, 720, 'avc1.64001f'], [3840, 2160, 'avc1.640033']]) {
    const config = { codec, width: w, height: h, bitrate: Math.round(w * h * 30 * 0.12), framerate: 30, latencyMode: 'realtime', avc: { format: 'avc' } };
    const support = await VideoEncoder.isConfigSupported(config);
    if (!support.supported) { out.push({ size: `${w}x${h}`, supported: false }); continue; }
    let n = 0;
    const enc = new VideoEncoder({ output: () => n++, error: (e) => { throw e; } });
    enc.configure(config);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    const frames = 60;
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) {
      ctx.fillStyle = `hsl(${i * 6},70%,50%)`; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#fff'; ctx.fillRect((i * 37) % w, (i * 23) % h, w / 4, h / 4);
      const f = new VideoFrame(canvas, { timestamp: i * 33333 });
      enc.encode(f, { keyFrame: i % 30 === 0 }); f.close();
      while (enc.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 0));
    }
    await enc.flush();
    const ms = performance.now() - t0;
    out.push({ size: `${w}x${h}`, supported: true, frames: n, fps: +(n / (ms / 1000)).toFixed(1), msPerFrame: +(ms / n).toFixed(1) });
    enc.close();
  }
  return out;
});
console.log(`Chromium ${browser.version()}`);
console.table(rows);
await browser.close();
server.close();
