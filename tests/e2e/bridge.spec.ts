import type { Page } from '@playwright/test';
import { ORIGIN, authorize, expect, test } from './fixtures';

const HVC1 = 'video/mp4; codecs="hvc1.1.6.L90.90"';

/** Frames actually presented by the <video> element, and a pixel check. */
async function videoHealth(page: Page, selector = 'video', index = 0) {
  return page.evaluate(
    ({ selector, index }) => {
      const v = document.querySelectorAll<HTMLVideoElement>(selector)[index]!;
      const q = v.getVideoPlaybackQuality();
      const c = document.createElement('canvas');
      c.width = 64;
      c.height = 36;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(v, 0, 0, 64, 36);
      const px = ctx.getImageData(0, 0, 64, 36).data;
      const colors = new Set<number>();
      let lum = 0;
      for (let i = 0; i < px.length; i += 4) {
        lum += px[i]! + px[i + 1]! + px[i + 2]!;
        colors.add(((px[i]! >> 5) << 6) | ((px[i + 1]! >> 5) << 3) | (px[i + 2]! >> 5));
      }
      return {
        frames: q.totalVideoFrames,
        dropped: q.droppedVideoFrames,
        width: v.videoWidth,
        height: v.videoHeight,
        currentTime: v.currentTime,
        duration: v.duration,
        bufferedEnd: v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0,
        meanLum: lum / (px.length / 4) / 3,
        distinctColors: colors.size,
        error: v.error?.code ?? null,
      };
    },
    { selector, index },
  );
}

test('precondition: this Chromium has no native HEVC support', async ({ page }) => {
  await page.goto(`${ORIGIN}/plain/`);
  const r = await page.evaluate((t) => ({ mse: MediaSource.isTypeSupported(t), avc: MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"') }), HVC1);
  expect(r).toEqual({ mse: false, avc: true });
});

test('without the extension the mock Protect player shows the Enhanced Encoding error', async ({ page }) => {
  await page.goto(`${ORIGIN}/protect/live.html`);
  await expect(page.locator('#status')).toContainText("doesn't support Enhanced encoding");
});

test.describe('with the extension', () => {
  test('live HEVC feed plays in the page’s own <video> element', async ({ context, background }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/protect/live.html?pace=4`);
    await expect(page.locator('#status')).toHaveText('');
    await expect.poll(async () => (await videoHealth(page)).frames, { timeout: 20_000 }).toBeGreaterThan(30);
    const h = await videoHealth(page);
    expect(h.error).toBeNull();
    expect([h.width, h.height]).toEqual([640, 360]);
    // testsrc2 is a colourful pattern: a black or frozen-grey frame fails this.
    expect(h.meanLum).toBeGreaterThan(40);
    expect(h.distinctColors).toBeGreaterThan(8);
    // The page still believes it is playing HEVC; the capability check passed.
    expect(await page.evaluate((t) => MediaSource.isTypeSupported(t), HVC1)).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { MockProtect: { errors: string[] } }).MockProtect.errors)).toEqual([]);
    // Original timeline preserved: 4 s of media ends at 4 s.
    await expect.poll(async () => (await videoHealth(page)).bufferedEnd, { timeout: 20_000 }).toBeGreaterThan(3.9);
    expect((await videoHealth(page)).bufferedEnd).toBeLessThan(4.1);
  });

  test('recordings: duration, audio pass-through and seeking', async ({ context, background }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/protect/recording.html`);
    // Duration becomes finite only after endOfStream() (deferred by the bridge
    // until held frames are flushed).
    await expect.poll(async () => (await videoHealth(page)).duration, { timeout: 20_000 }).toBeLessThan(4.1);
    const h0 = await videoHealth(page);
    expect(h0.duration).toBeGreaterThan(3.9);
    // Seek like a timeline scrub and verify playback continues from there.
    await page.evaluate(async () => {
      const v = document.querySelector('video')!;
      v.currentTime = 2.5;
      await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
      await v.play();
    });
    const before = (await videoHealth(page)).frames;
    await expect.poll(async () => (await videoHealth(page)).frames, { timeout: 10_000 }).toBeGreaterThan(before + 5);
    const h1 = await videoHealth(page);
    expect(h1.currentTime).toBeGreaterThan(2.5);
    expect(h1.meanLum).toBeGreaterThan(40);
    // Audio track survived the remux and was decoded by the browser.
    const audioBytes = await page.evaluate(() => (document.querySelector('video') as unknown as { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? -1);
    expect(audioBytes).toBeGreaterThan(0);
  });

  test('progressive HEVC MP4 (export / probe video) is rescued without surfacing an error', async ({ context, background }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/protect/export.html`);
    await expect.poll(async () => (await videoHealth(page, '#v')).frames, { timeout: 20_000 }).toBeGreaterThan(10);
    expect(await page.evaluate(() => (window as unknown as { pageErrors: number }).pageErrors)).toBe(0);
    expect((await videoHealth(page, '#v')).meanLum).toBeGreaterThan(40);
  });

  test('a recording buffered ahead in a hidden element is never suspended or thinned', async ({ context, background }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    const statuses: string[] = [];
    await page.exposeFunction('__pvbStatus', (s: string) => statuses.push(s));
    await page.addInitScript(() => document.addEventListener('pvb:status', (e) => (window as unknown as { __pvbStatus: (s: string) => void }).__pvbStatus((e as CustomEvent).detail)));
    await page.goto(`${ORIGIN}/protect/recording.html?offscreen=1`);
    await expect.poll(async () => (await videoHealth(page)).duration, { timeout: 20_000 }).toBeLessThan(4.1);
    await page.waitForTimeout(3500); // longer than the suspend delay
    const last = JSON.parse(statuses.at(-1)!) as { streams: { suspended: boolean; engine: { framesIn: number; framesDecoded: number; framesDropped: number } }[] };
    expect(last.streams).toHaveLength(1);
    const st = last.streams[0]!;
    expect(st.suspended).toBe(false);
    expect(st.engine.framesDropped).toBe(0);
    expect(st.engine.framesDecoded).toBe(st.engine.framesIn);
  });

  test('multi-camera: visible tiles play, off-screen tile is suspended', async ({ context, background }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    const statuses: string[] = [];
    await page.exposeFunction('__pvbStatus', (s: string) => statuses.push(s));
    await page.addInitScript(() => document.addEventListener('pvb:status', (e) => (window as unknown as { __pvbStatus: (s: string) => void }).__pvbStatus((e as CustomEvent).detail)));
    await page.goto(`${ORIGIN}/protect/live.html?cams=4&offscreen=1&pace=6`);
    for (let i = 0; i < 3; i++) {
      await expect.poll(async () => (await videoHealth(page, 'video', i)).frames, { timeout: 30_000 }).toBeGreaterThan(10);
    }
    await expect
      .poll(
        () => {
          const last = statuses.at(-1);
          if (!last) return null;
          const s = JSON.parse(last) as { streams: { suspended: boolean; engine: { state: string } | null }[] };
          return { total: s.streams.length, suspended: s.streams.filter((x) => x.suspended).length };
        },
        { timeout: 20_000 },
      )
      .toEqual({ total: 4, suspended: 1 });
    // Once suspended (after it has stayed hidden for a while), the off-screen
    // live tile stops receiving decoded frames.
    const f1 = (await videoHealth(page, 'video', 3)).frames;
    await page.waitForTimeout(1500);
    expect((await videoHealth(page, 'video', 3)).frames - f1).toBeLessThanOrEqual(3);
    // Decoding ran in the extension-origin engine frame (granted via the
    // background), not the in-page fallback.
    const last = JSON.parse(statuses.at(-1)!) as { engine: string; log: { msg: string }[] };
    expect(last.engine).toBe('extension-frame');
    // The transport trace records how the page delivered video, and the
    // capability answer the page actually received.
    const msgs = last.log.map((l) => l.msg);
    expect(msgs).toContainEqual(expect.stringMatching(/^page created an MSE SourceBuffer: video\/mp4; codecs="hvc1/));
    expect(msgs).toContainEqual(expect.stringMatching(/^page asked MediaSource\.isTypeSupported\(".*hvc1.*"\) → true$/));
  });

  test('experimental WebRTC setting: page is told H265 is receivable, codec preferences stay valid', async ({ context, background }) => {
    const probe = () =>
      new Promise<{ h265: boolean; prefsOk: boolean }>((resolve) => {
        const h265 = (RTCRtpReceiver.getCapabilities('video')?.codecs ?? []).some((c) => /h265/i.test(c.mimeType));
        const pc = new RTCPeerConnection();
        const t = pc.addTransceiver('video', { direction: 'recvonly' });
        let prefsOk = true;
        try {
          t.setCodecPreferences(RTCRtpReceiver.getCapabilities('video')!.codecs);
        } catch {
          prefsOk = false;
        }
        pc.close();
        resolve({ h265, prefsOk });
      });
    const native = await (async () => {
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/plain/`);
      const r = await page.evaluate(() => (RTCRtpReceiver.getCapabilities('video')?.codecs ?? []).some((c) => /h265/i.test(c.mimeType)));
      await page.close();
      return r;
    })();
    test.skip(native, 'this Chromium already receives H265 over WebRTC');

    await authorize(background, [ORIGIN], { experimentalWebRtc: true });
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/protect/live.html?pace=6`);
    await expect.poll(() => page.evaluate(probe), { timeout: 10_000 }).toEqual({ h265: true, prefsOk: true });

    // Off by default.
    await authorize(background, [ORIGIN]);
    const page2 = await context.newPage();
    await page2.goto(`${ORIGIN}/protect/live.html?pace=6`);
    await page2.waitForTimeout(1500);
    expect(await page2.evaluate(probe)).toEqual({ h265: false, prefsOk: true });
  });

  test('stays inactive on unauthorized origins and non-Protect pages', async ({ context, background }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    // Authorized origin, but not a Protect page (automatic detection on).
    await page.goto(`${ORIGIN}/plain/`);
    expect(await page.evaluate((t) => MediaSource.isTypeSupported(t), HVC1)).toBe(false);
    // Unauthorized origin: no script injected at all.
    await page.goto('http://127.0.0.1:4173/protect/live.html');
    expect(await page.evaluate(() => (window as unknown as { __pvbInstalled?: boolean }).__pvbInstalled ?? false)).toBe(false);
    await expect(page.locator('#status')).toContainText("doesn't support Enhanced encoding");
  });

  test('other sites cannot embed the engine frame to obtain decoder ports', async ({ context, background, extensionId }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:4173/plain/'); // not authorized
    const got = await page.evaluate(async (id) => {
      const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
      let ports = 0;
      window.addEventListener('message', (e) => (ports += e.ports.length));
      const f = document.createElement('iframe');
      f.src = `chrome-extension://${id}/engine-host.html#token=${hex()}&grant=${hex()}&workers=2`;
      document.body.append(f);
      await new Promise((r) => setTimeout(r, 3000));
      return ports;
    }, extensionId);
    expect(got).toBe(0);
  });

  test('disabling the extension restores native behaviour', async ({ context, background }) => {
    await authorize(background, [ORIGIN], { enabled: false }, 0);
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/protect/live.html`);
    await expect(page.locator('#status')).toContainText("doesn't support Enhanced encoding");
  });

  test('diagnostics compatibility test verifies real decoded frames', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/diagnostics.html`);
    await page.getByRole('button', { name: 'Run compatibility test' }).click();
    await expect(page.getByText('Supported', { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(page.getByText(/cannot play HEVC natively, but the bridge works/)).toBeVisible();
    await expect(page.getByText(/✓ \d+ frames shown/)).toBeVisible();
    await expect(page.getByText(/WASM software decoder/)).toBeVisible();
  });

  test('popup and diagnostics report live per-stream metrics from the tab', async ({ context, background, extensionId }) => {
    await authorize(background, [ORIGIN]);
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/protect/live.html?pace=8`);
    await expect.poll(async () => (await videoHealth(page)).frames, { timeout: 20_000 }).toBeGreaterThan(10);
    const tabId = await background.evaluate(async () => (await chrome.tabs.query({ url: 'http://localhost/*' }))[0]!.id!);
    const diag = await context.newPage();
    await diag.goto(`chrome-extension://${extensionId}/diagnostics.html#tab=${tabId}`);
    await expect(diag.getByText('WASM software (hevc.js)').first()).toBeVisible({ timeout: 15_000 });
    await expect(diag.getByText(/^Protect detected/)).toBeVisible();
    await expect(diag.locator('td', { hasText: '640×360' }).first()).toBeVisible();
  });
});
