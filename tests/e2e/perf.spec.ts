// In-browser playback benchmark through the real extension (decode + H.264
// re-encode + MSE). Skipped unless PVB_BENCH=1; needs `npm run bench` clips.
//   PVB_BENCH=1 npx playwright test perf --trace off
import { existsSync } from 'node:fs';
import { ORIGIN, authorize, expect, test } from './fixtures';

test.skip(!process.env.PVB_BENCH || !existsSync('.cache/bench/live-1080p30.mp4'), 'set PVB_BENCH=1 and run npm run bench first');
test.setTimeout(180_000);

const SCENARIOS = [
  { name: '1 × 1080p30', src: '/bench/live-1080p30.mp4', cams: 1 },
  { name: '1 × 720p30', src: '/bench/live-720p30.mp4', cams: 1 },
  { name: '4 × 720p30', src: '/bench/live-720p30.mp4', cams: 4 },
];

for (const sc of SCENARIOS) {
  test(`live playback ${sc.name}`, async ({ context, background }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    const statuses: string[] = [];
    await page.exposeFunction('__pvbStatus', (s: string) => statuses.push(s));
    await page.addInitScript(() =>
      document.addEventListener('pvb:status', (e) => (window as unknown as { __pvbStatus: (s: string) => void }).__pvbStatus((e as CustomEvent).detail)),
    );
    // pace=12: the 12 s clips arrive at real-time rate, like a live feed.
    await page.goto(`${ORIGIN}/protect/live.html?src=${sc.src}&cams=${sc.cams}&pace=12`);
    const frames = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('video')].map((v) => {
          const q = v.getVideoPlaybackQuality();
          return { totalVideoFrames: q.totalVideoFrames, droppedVideoFrames: q.droppedVideoFrames };
        }),
      );
    // Time from navigation start until every tile has presented a frame
    // (requestVideoFrameCallback reports presentation time on the page clock).
    const firstFrameMs = await page.evaluate(() =>
      Promise.all(
        [...document.querySelectorAll('video')].map(
          (v) => new Promise<number>((r) => v.requestVideoFrameCallback((now) => r(now))),
        ),
      ).then((t) => Math.round(Math.max(...t))),
    );

    // Measure steady state over a fixed window.
    const a = await frames();
    const ta = Date.now();
    await page.waitForTimeout(6000);
    const b = await frames();
    const secs = (Date.now() - ta) / 1000;
    const perTile = b.map((q, i) => ({
      presentedFps: +((q.totalVideoFrames - a[i]!.totalVideoFrames) / secs).toFixed(1),
      dropped: q.droppedVideoFrames - a[i]!.droppedVideoFrames,
    }));
    const behind = await page.evaluate(() =>
      [...document.querySelectorAll('video')].map((v) => +((v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0) - v.currentTime).toFixed(2)),
    );
    const last = JSON.parse(statuses.at(-1) ?? '{"streams":[]}') as {
      streams: { engine: { decoder: string; avgSegmentMs: number; framesDropped: number; width: number; height: number } | null }[];
    };
    const result = {
      scenario: sc.name,
      firstFrameMs,
      tiles: perTile,
      bufferAheadSec: behind,
      engine: last.streams.map((s) => s.engine && { decoder: s.engine.decoder, size: `${s.engine.width}x${s.engine.height}`, avgSegmentMs: Math.round(s.engine.avgSegmentMs), droppedByEngine: s.engine.framesDropped }),
    };
    console.log(JSON.stringify(result));
    test.info().annotations.push({ type: 'result', description: JSON.stringify(result) });
  });
}
