// Progressive (non-MSE) HEVC playback rescue.
//
// When a <video> element fails with MEDIA_ERR_SRC_NOT_SUPPORTED on a
// same-origin (or blob:) MP4 that turns out to be HEVC, we fetch it with the
// page's own session, transcode it through the engine and re-attach it via
// MediaSource. This covers Protect's hidden "can this browser play H.265?"
// probe video (reported in community analysis) and exported clips opened in
// the browser.

import { avcCandidates, formatMime } from '../../codecs/detection/codec-strings';
import { Mp4ParseError, findBox } from '../../media/demuxing/mp4-boxes';
import { demuxProgressive } from '../../media/demuxing/mp4-demuxer';
import { buildPassthroughInit, progressiveFragments } from '../../media/muxing/remux-progressive';
import type { BridgeHost } from './mse-bridge';
import { getNatives, isKnownMediaSourceUrl } from './mse-bridge';

export interface RescueOptions {
  maxBytes: number;
}

const attempted = new WeakMap<HTMLMediaElement, string>();

// Any URL the page itself could fetch: the fetch runs in the page's context,
// so cross-origin files only work where the server allows CORS (Protect's UI
// assets on unifi.ui.com may come from another host).
function fetchableUrl(url: string): boolean {
  try {
    const u = new URL(url, location.href);
    return ['blob:', 'data:', 'https:', 'http:'].includes(u.protocol);
  } catch {
    return false;
  }
}

async function fetchLimited(url: string, maxBytes: number): Promise<Uint8Array> {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > maxBytes) throw new Error(`file too large (${len} bytes)`);
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(await res.arrayBuffer());
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error('file exceeds size limit');
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function installProgressiveRescue(host: BridgeHost, opts: () => RescueOptions): void {
  const N = getNatives();
  window.addEventListener(
    'error',
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLVideoElement)) return;
      const cfg = host.config();
      if (!cfg.enabled || host.bridgeKnownUnavailable()) return;
      if (el.error?.code !== MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) return;
      const src = el.currentSrc || el.src;
      if (!src || isKnownMediaSourceUrl(src)) return;
      if (!fetchableUrl(src) || attempted.get(el) === src) return;
      if (typeof VideoEncoder === 'undefined') return;
      attempted.set(el, src);
      // Hold the error back while we find out whether we can play it.
      e.stopImmediatePropagation();
      void rescue(el, src).catch((err) => {
        host.log('info', `progressive rescue not applicable: ${(err as Error).message}`);
        el.dispatchEvent(new Event('error'));
      });
    },
    true,
  );

  async function rescue(el: HTMLVideoElement, src: string) {
    const bytes = await fetchLimited(src, opts().maxBytes);
    const moov = findBox(bytes, 0, bytes.length, 'moov');
    if (!moov) throw new Mp4ParseError('not an MP4 file');
    const file = demuxProgressive(bytes);
    const video = file.info.tracks.find((t) => t.kind === 'video' && t.hevc);
    if (!video) throw new Error('no HEVC video track');
    const audio = file.info.tracks.filter((t) => t.kind === 'audio' && t.codec);
    const mime = formatMime({ container: 'video/mp4', codecs: [video.codec, ...audio.map((a) => a.codec)] });
    let outMime: string | null = null;
    for (const avc of avcCandidates(video.width, video.height, 30)) {
      const m = formatMime({ container: 'video/mp4', codecs: [avc, ...audio.map((a) => a.codec)] });
      if (N.isTypeSupported(m)) {
        outMime = m;
        break;
      }
    }
    if (!outMime) throw new Error('no H.264 MSE support for output');
    host.log('info', `rescuing progressive HEVC ${src.slice(0, 80)} (${video.width}x${video.height})`);

    const client = await host.engine();
    const stream = await client.open(mime, host.config().prefs);
    const ms = new MediaSource();
    const wasPaused = el.paused;
    const autoplay = el.autoplay;
    const url = N.createObjectURL(ms);
    await new Promise<void>((resolve) => {
      ms.addEventListener('sourceopen', () => resolve(), { once: true });
      el.src = url;
    });
    const sb = N.addSourceBuffer.call(ms, outMime);
    const appendReal = (buf: ArrayBuffer) =>
      new Promise<void>((resolve, reject) => {
        const ok = () => {
          sb.removeEventListener('error', bad);
          resolve();
        };
        const bad = () => {
          sb.removeEventListener('updateend', ok);
          reject(new Error('append failed'));
        };
        sb.addEventListener('updateend', ok, { once: true });
        sb.addEventListener('error', bad, { once: true });
        sb.appendBuffer(buf);
      });
    try {
      const init = buildPassthroughInit(file);
      for (const b of await stream.append(init.slice().buffer as ArrayBuffer)) await appendReal(b);
      for (const frag of progressiveFragments(file)) {
        if (ms.readyState !== 'open') return;
        for (const b of await stream.append(frag.slice().buffer as ArrayBuffer)) await appendReal(b);
      }
      for (const b of await stream.flush()) await appendReal(b);
      if (ms.readyState === 'open') N.endOfStream.call(ms);
      if (autoplay || !wasPaused) void el.play().catch(() => {});
    } finally {
      stream.close();
    }
  }
}

