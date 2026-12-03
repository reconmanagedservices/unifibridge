// Continuous-playback soak test: looping live feeds through the extension,
// sampling memory of every browser process to catch progressive leaks.
// Skipped unless PVB_SOAK_MIN is set (minutes), e.g.
//   PVB_SOAK_MIN=30 npx playwright test soak --trace off
// PVB_SOAK_SRC=/bench/live-720p30.mp4 and PVB_SOAK_CAMS=4 change the load.
import { readFileSync } from 'node:fs';
import { ORIGIN, authorize, expect, test } from './fixtures';

const MINUTES = Number(process.env.PVB_SOAK_MIN || 0);
const SRC = process.env.PVB_SOAK_SRC || '/fixtures/live-hvc1-640x360.mp4';
const CAMS = Number(process.env.PVB_SOAK_CAMS || 4);
// Seconds of media in SRC, so the feed is delivered at real-time rate.
const CLIP_SECONDS = SRC.includes('/bench/') ? 12 : 4;

test.skip(!MINUTES, 'set PVB_SOAK_MIN to run');
test.setTimeout((MINUTES + 3) * 60_000);

function rssMb(pid: number): number {
  try {
    const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
    return m ? Number(m[1]) / 1024 : 0;
  } catch {
    return 0;
  }
}

test(`soak: ${CAMS} looping live feed(s) for ${MINUTES} min`, async ({ context, background }) => {
  await authorize(background, [ORIGIN]);
  const browserCdp = await context.browser()!.newBrowserCDPSession();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const statuses: string[] = [];
  await page.exposeFunction('__pvbStatus', (s: string) => statuses.push(s) > 5 && statuses.shift());
  await page.addInitScript(() =>
    document.addEventListener('pvb:status', (e) => (window as unknown as { __pvbStatus: (s: string) => void }).__pvbStatus((e as CustomEvent).detail)),
  );
  await page.goto(`${ORIGIN}/protect/live.html?src=${SRC}&cams=${CAMS}&pace=${CLIP_SECONDS}&loop`);

  const sample = async () => {
    const { processInfo } = (await browserCdp.send('SystemInfo.getProcessInfo' as never)) as { processInfo: { id: number; type: string }[] };
    const { metrics } = await cdp.send('Performance.getMetrics');
    const heap = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
    const tiles = await page.evaluate(() =>
      [...document.querySelectorAll('video')].map((v) => {
        const q = v.getVideoPlaybackQuality();
        return { frames: q.totalVideoFrames, dropped: q.droppedVideoFrames, t: +v.currentTime.toFixed(1), ranges: v.buffered.length, error: v.error?.code ?? null };
      }),
    );
    const st = JSON.parse(statuses.at(-1) ?? '{"streams":[]}') as { streams: { failed: string | null; engine: { errors: number } | null }[] };
    return {
      min: 0,
      rssMb: Math.round(processInfo.reduce((n, p) => n + rssMb(p.id), 0)),
      pageHeapMb: +(heap / 2 ** 20).toFixed(1),
      tiles,
      engineErrors: st.streams.reduce((n, s) => n + (s.engine?.errors ?? 0) + (s.failed ? 1 : 0), 0),
    };
  };

  const t0 = Date.now();
  const series: Awaited<ReturnType<typeof sample>>[] = [];
  // Warm-up before the first sample so start-up allocation is not counted.
  await page.waitForTimeout(60_000);
  while (Date.now() - t0 < MINUTES * 60_000) {
    const s = await sample();
    s.min = +((Date.now() - t0) / 60_000).toFixed(1);
    series.push(s);
    console.log(JSON.stringify({ min: s.min, rssMb: s.rssMb, pageHeapMb: s.pageHeapMb, frames: s.tiles.map((t) => t.frames), dropped: s.tiles.map((t) => t.dropped), errors: s.engineErrors }));
    if (series.length > 1) {
      const prev = series.at(-2)!;
      // Every tile keeps presenting new frames: no stall, no silent failure.
      s.tiles.forEach((t, i) => expect(t.frames, `tile ${i} stalled at ${s.min} min`).toBeGreaterThan(prev.tiles[i]!.frames));
    }
    expect(s.engineErrors).toBe(0);
    expect(s.tiles.every((t) => t.error === null)).toBe(true);
    await page.waitForTimeout(30_000);
  }

  // Bounded memory: the second half must not keep growing. Allow noise from
  // GC timing and media caches (10 % or 64 MB, whichever is larger).
  const half = series.slice(Math.floor(series.length / 2));
  const first = half[0]!.rssMb;
  const peak = Math.max(...half.map((s) => s.rssMb));
  test.info().annotations.push({ type: 'memory', description: `RSS second half: start ${first} MB, peak ${peak} MB, end ${half.at(-1)!.rssMb} MB` });
  expect(peak - first).toBeLessThan(Math.max(64, first * 0.1));
});
