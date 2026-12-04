import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { browser } from 'wxt/browser';
import '../../shared/ui/theme.css';
import type { CapabilityReport } from '../../codecs/detection/capabilities';
import { HEVC_TEST_TYPES, withWindowMse } from '../../codecs/detection/capabilities';
import type { DecoderKind } from '../../codecs/transcoding/types';
import { buildReport } from '../../diagnostics/report';
import { EngineClient } from '../../protect/player-integration/engine-client';
import { Disclaimer, decoderLabel, fmt, stateClass, useSettingsState } from '../../shared/ui/common';
import type { PageStatus, TabStatusResponse } from '../../shared/messages';
import { resolveSettings } from '../../shared/settings';
import { loadCapability, saveCapability } from '../../shared/storage';

const SAMPLE = '/samples/compat-hevc-320x180.mp4';

function environment() {
  const ua = navigator.userAgent;
  const uad = (navigator as unknown as { userAgentData?: { brands?: { brand: string; version: string }[]; platform?: string } }).userAgentData;
  const firefox = /Firefox\/([\d.]+)/.exec(ua);
  const edge = /Edg\/([\d.]+)/.exec(ua);
  const chrome = /Chrome\/([\d.]+)/.exec(ua);
  const browserName = firefox ? `Firefox ${firefox[1]}` : edge ? `Edge ${edge[1]}` : chrome ? `Chrome/Chromium ${chrome[1]}` : 'unknown';
  const os = uad?.platform || (/Windows NT 10/.test(ua) ? 'Windows 10/11' : /Mac OS X/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'unknown');
  return {
    browser: browserName,
    os,
    userAgent: ua,
    logicalCores: navigator.hardwareConcurrency,
    deviceMemoryGB: (navigator as unknown as { deviceMemory?: number }).deviceMemory ?? null,
    webCodecs: typeof VideoDecoder !== 'undefined',
    mediaSource: typeof MediaSource !== 'undefined',
  };
}

interface PlaybackResult {
  ok: boolean;
  framesShown: number;
  dropped: number;
  nonBlackPixel: boolean;
  error: string | null;
  mode: 'native' | 'bridge';
}

function newEngine() {
  const worker = new Worker(browser.runtime.getURL('/engine-worker.js'));
  const ch = new MessageChannel();
  worker.postMessage({ t: 'connect' }, [ch.port1]);
  return { client: new EngineClient([ch.port2]), worker };
}

/** Play fMP4 bytes in a <video> via MSE and confirm frames were really shown. */
async function playInVideo(video: HTMLVideoElement, mime: string, chunks: ArrayBuffer[], mode: PlaybackResult['mode']): Promise<PlaybackResult> {
  const result: PlaybackResult = { ok: false, framesShown: 0, dropped: 0, nonBlackPixel: false, error: null, mode };
  try {
    if (!MediaSource.isTypeSupported(mime)) throw new Error(`MSE does not support ${mime}`);
    const ms = new MediaSource();
    video.src = URL.createObjectURL(ms);
    await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
    const sb = ms.addSourceBuffer(mime);
    for (const c of chunks) {
      await new Promise<void>((resolve, reject) => {
        sb.addEventListener('updateend', () => resolve(), { once: true });
        sb.addEventListener('error', () => reject(new Error('append error')), { once: true });
        sb.appendBuffer(c);
      });
    }
    ms.endOfStream();
    video.muted = true;
    await video.play();
    await new Promise((r) => setTimeout(r, 1200));
    const q = video.getVideoPlaybackQuality();
    result.framesShown = q.totalVideoFrames;
    result.dropped = q.droppedVideoFrames;
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 18;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(video, 0, 0, 32, 18);
    const px = ctx.getImageData(0, 0, 32, 18).data;
    for (let i = 0; i < px.length; i += 4) if (px[i]! + px[i + 1]! + px[i + 2]! > 60) result.nonBlackPixel = true;
    result.ok = result.framesShown > 0 && result.nonBlackPixel;
    if (!result.ok) result.error = 'no decoded frames were displayed';
  } catch (e) {
    result.error = (e as Error).message;
  }
  return result;
}

const LATEST_TAB = -1;

function useTabStatus(tabId: number | null) {
  const [status, setStatus] = useState<PageStatus | null>(null);
  useEffect(() => {
    if (tabId === null) return;
    const poll = () =>
      void browser.runtime
        .sendMessage({ type: 'get-tab-status', tabId })
        .then((r: TabStatusResponse) => setStatus(r?.status ?? null))
        .catch(() => {});
    poll();
    const t = setInterval(poll, 1000);
    return () => clearInterval(t);
  }, [tabId]);
  return status;
}

function Check({ label, value, ok }: { label: string; value: string; ok: boolean | null }) {
  return (
    <tr>
      <td>{label}</td>
      <td>
        <span className={`pill ${ok === null ? '' : ok ? 'ok' : 'bad'}`}>{value}</span>
      </td>
    </tr>
  );
}

function App() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const firstRun = location.hash.includes('first-run');
  // Opened from the popup: that tab. Otherwise: the most recently active
  // Protect tab (LATEST_TAB), so a report always includes the page's streams.
  const tabId = hash.get('tab') ? Number(hash.get('tab')) : LATEST_TAB;
  const env = environment();
  const { state, policy } = useSettingsState();
  const [cap, setCap] = useState<CapabilityReport | null>(null);
  const [running, setRunning] = useState(false);
  const [native, setNative] = useState<PlaybackResult | null>(null);
  const [bridged, setBridged] = useState<PlaybackResult | null>(null);
  const [keepAddresses, setKeepAddresses] = useState(false);
  const nativeRef = useRef<HTMLVideoElement>(null);
  const bridgeRef = useRef<HTMLVideoElement>(null);
  const page = useTabStatus(tabId);

  useEffect(() => {
    void loadCapability().then(setCap);
  }, []);

  const run = useCallback(async () => {
    setRunning(true);
    setNative(null);
    setBridged(null);
    const { client, worker } = newEngine();
    try {
      const sampleUrl = browser.runtime.getURL(SAMPLE);
      const report = withWindowMse(await client.probe(sampleUrl));
      setCap(report);
      await saveCapability(report);
      const bytes = await (await fetch(sampleUrl)).arrayBuffer();

      // 1. Native playback of the same footage.
      setNative(await playInVideo(nativeRef.current!, 'video/mp4; codecs="hvc1.1.6.L60.90"', [bytes.slice(0)], 'native'));

      // 2. Bridged playback: transcode through the engine, play the result.
      const stream = await client.open('video/mp4; codecs="hvc1.1.6.L60.90"', {
        preferHardware: true,
        softwareFallback: true,
        maxSoftwareDecoders: 0,
        bitrateScale: 1,
        maxHeight: 0,
      });
      const out = [...(await stream.append(bytes.slice(0))), ...(await stream.flush())];
      stream.close();
      setBridged(await playInVideo(bridgeRef.current!, 'video/mp4; codecs="avc1.64001E"', out, 'bridge'));
    } catch (e) {
      setBridged({ ok: false, framesShown: 0, dropped: 0, nonBlackPixel: false, error: (e as Error).message, mode: 'bridge' });
    } finally {
      worker.terminate();
      setRunning(false);
    }
  }, []);

  useEffect(() => {
    if (firstRun) void run();
  }, [firstRun, run]);

  const exportReport = () => {
    if (!state) return;
    const report = buildReport({
      extensionVersion: browser.runtime.getManifest().version,
      environment: { ...env, userAgent: env.userAgent },
      settings: resolveSettings(state, policy, null),
      siteCount: Object.values(state.sites).filter((s) => s.authorized).length,
      capability: cap,
      compatibilityTest: { native, bridged },
      page,
      keepAddresses,
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    a.download = `protect-video-bridge-diagnostics-${Date.now()}.json`;
    a.click();
  };

  const verdict = (() => {
    if (!cap?.bridgeTest && !bridged) return null;
    const nativeOk = native?.ok;
    const bridgeOk = bridged?.ok ?? cap?.bridgeTest?.ok;
    if (nativeOk) return { cls: 'ok', text: 'This browser plays HEVC natively. The bridge stays out of the way; if Protect still refuses Enhanced Encoding, the capability correction handles it.' };
    if (bridgeOk)
      return {
        cls: 'ok',
        text: `This browser cannot play HEVC natively, but the bridge works here using ${decoderLabel({ decoder: (cap?.bridgeTest?.decoder as DecoderKind | undefined) ?? 'hevcjs', decoderHardware: 'unknown' })}.`,
      };
    if (!cap?.h264Encoder) return { cls: 'bad', text: 'No H.264 encoder is available through WebCodecs in this browser, so bridged playback is not possible. Update the browser or try Chrome/Edge.' };
    return { cls: 'bad', text: 'The bridge could not decode the sample footage on this browser. Export a report and file an issue.' };
  })();

  return (
    <div className="page">
      <h1>Diagnostics</h1>
      <p className="muted">Protect Video Bridge {browser.runtime.getManifest().version}</p>

      <h2>Compatibility test</h2>
      <p className="small muted">
        Plays one second of bundled, self-generated HEVC test footage natively and through the bridge, to separate browser, extension and Protect issues.
      </p>
      <div className="row">
        <button className="primary" onClick={() => void run()} disabled={running}>
          {running ? 'Testing…' : 'Run compatibility test'}
        </button>
        {verdict && <span className={`pill ${verdict.cls}`}>{verdict.cls === 'ok' ? 'Supported' : 'Not supported'}</span>}
      </div>
      {verdict && <p>{verdict.text}</p>}
      <div className="grid2" style={{ marginTop: 8 }}>
        <div className="card">
          <h3>Native playback</h3>
          <video ref={nativeRef} width={320} height={180} muted playsInline style={{ background: '#000', width: '100%' }} />
          {native && <p className="small">{native.ok ? `✓ ${native.framesShown} frames shown` : `✗ ${native.error}`}</p>}
        </div>
        <div className="card">
          <h3>Bridged playback</h3>
          <video ref={bridgeRef} width={320} height={180} muted playsInline style={{ background: '#000', width: '100%' }} />
          {bridged && <p className="small">{bridged.ok ? `✓ ${bridged.framesShown} frames shown (${bridged.dropped} dropped)` : `✗ ${bridged.error}`}</p>}
        </div>
      </div>

      <h2>Environment</h2>
      <div className="card">
        <table>
          <tbody>
            <tr><td>Browser</td><td>{env.browser}</td></tr>
            <tr><td>Operating system</td><td>{env.os}</td></tr>
            <tr><td>Logical cores</td><td>{env.logicalCores}</td></tr>
            <tr><td>Extension version</td><td>{browser.runtime.getManifest().version}</td></tr>
          </tbody>
        </table>
      </div>

      <h2>Decoders</h2>
      <div className="card">
        {!cap ? (
          <p className="muted">Run the compatibility test to populate this section.</p>
        ) : (
          <table>
            <tbody>
              {Object.keys(HEVC_TEST_TYPES).map((k) => (
                <Check key={k} label={`MSE: ${k}`} value={cap.mse[k] === null ? 'n/a' : cap.mse[k] ? 'supported' : 'unsupported'} ok={cap.mse[k] ?? null} />
              ))}
              <Check label="WebCodecs HEVC (reported, hardware)" value={String(cap.webCodecsHevc.hardware ?? 'n/a')} ok={cap.webCodecsHevc.hardware} />
              <Check label="WebCodecs HEVC (reported, any)" value={String(cap.webCodecsHevc.any ?? 'n/a')} ok={cap.webCodecsHevc.any} />
              <Check
                label="WebCodecs HEVC (verified by decoding)"
                value={cap.webCodecsHevcVerified === null ? 'not tested' : cap.webCodecsHevcVerified ? 'works' : 'does not work'}
                ok={cap.webCodecsHevcVerified}
              />
              <Check label="H.264 encoder (WebCodecs)" value={cap.h264Encoder ? `${cap.h264Encoder.codec}${cap.h264Encoder.hardware ? ' (hardware)' : ''}` : 'unavailable'} ok={!!cap.h264Encoder} />
              <Check label="WASM software decoder" value={cap.wasm.available ? (cap.wasm.simd ? 'available (SIMD)' : 'available') : 'unavailable'} ok={cap.wasm.available} />
              {cap.bridgeTest && (
                <Check
                  label="Bridge decode test"
                  value={
                    cap.bridgeTest.ok
                      ? `${cap.bridgeTest.framesDecoded} frames via ${cap.bridgeTest.decoder} in ${cap.bridgeTest.ms} ms`
                      : `failed: ${cap.bridgeTest.error}`
                  }
                  ok={cap.bridgeTest.ok}
                />
              )}
            </tbody>
          </table>
        )}
      </div>

      {tabId !== null && (
        <>
          <h2>{tabId === LATEST_TAB ? 'Most recent Protect tab' : 'Active Protect tab'}</h2>
          <div className="card stack">
            {!page ? (
              <p className="muted">
                {tabId === LATEST_TAB
                  ? 'No Protect tab is reporting. Open Protect on an enabled site (reload it after enabling), then come back here.'
                  : 'No status from that tab yet. Make sure the site is authorized and the page has been reloaded.'}
              </p>
            ) : (
              <>
                <p>
                  Protect {page.detection.isProtect ? 'detected' : 'not detected'} ({page.detection.signals.join(', ') || 'no signals'}; access:{' '}
                  {page.detection.access}) · version: {page.detection.version ?? 'not observable'} · engine: {page.engine}
                </p>
                {page.protectErrorSeen && <p style={{ color: 'var(--warn)' }}>Protect showed: “{page.protectErrorSeen}”</p>}
                <table>
                  <thead>
                    <tr>
                      <th>State</th>
                      <th>Codec</th>
                      <th>Decoder</th>
                      <th>Resolution</th>
                      <th>FPS</th>
                      <th>Frames in/dec/enc</th>
                      <th>Dropped</th>
                      <th>Buffer</th>
                      <th>Init</th>
                      <th>Segment</th>
                      <th>H.264 encoder</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.streams.map((s) => (
                      <tr key={s.key}>
                        <td>
                          <span className={`pill ${stateClass(s.failed ? 'failed' : s.engine?.state)}`}>{s.failed ? 'failed' : s.engine?.state ?? 'starting'}</span>
                        </td>
                        <td className="small">
                          {s.engine?.inputCodec || s.mime}
                          <br />→ {s.engine?.outputCodec || s.outputMime}
                        </td>
                        <td className="small">{decoderLabel(s.engine)}</td>
                        <td>{s.engine ? `${s.engine.width}×${s.engine.height}` : '—'}</td>
                        <td>{fmt(s.engine?.fps, 1)}</td>
                        <td>
                          {s.engine?.framesIn ?? 0}/{s.engine?.framesDecoded ?? 0}/{s.engine?.framesEncoded ?? 0}
                        </td>
                        <td>
                          {s.video?.droppedFrames ?? 0} player / {s.engine?.framesDropped ?? 0} bridge
                        </td>
                        <td>{s.video ? `${s.video.bufferedAheadSec}s` : '—'}</td>
                        <td>{s.engine?.decoderInitMs != null ? `${s.engine.decoderInitMs} ms` : '—'}</td>
                        <td>{fmt(s.engine?.avgSegmentMs, 1)} ms</td>
                        <td className="small">
                          {s.engine?.encoder
                            ? `${s.engine.encoder.profile}, ${fmt(s.engine.encoder.latencyMs, 0)} ms, ${s.engine.encoder.heldFrames} held, flush ${s.engine.encoder.flushPolicy}`
                            : '—'}
                          {s.engine?.encoderNote && (
                            <>
                              <br />
                              {s.engine.encoderNote}
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {page.errors.length > 0 && <pre>{page.errors.join('\n')}</pre>}
                <h3>Log</h3>
                <pre>{page.log.map((l) => `${new Date(l.t).toLocaleTimeString()} ${l.level.toUpperCase()} ${l.msg}`).join('\n') || '(empty)'}</pre>
              </>
            )}
          </div>
        </>
      )}

      <h2>Report</h2>
      {policy.disableDiagnosticsExport ? (
        <p className="muted">Diagnostic export is disabled by your administrator.</p>
      ) : (
        <div className="stack">
          <p className="small muted">
            The report contains browser, decoder and stream statistics. It never contains video, credentials, cookies or tokens. Site addresses, IPs and
            URLs are removed unless you include them.
          </p>
          <label className="row small">
            <input type="checkbox" checked={keepAddresses} onChange={(e) => setKeepAddresses(e.target.checked)} /> Include site addresses
          </label>
          <div>
            <button onClick={exportReport}>Export sanitized report</button>
          </div>
        </div>
      )}
      <Disclaimer />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
