import { browser } from 'wxt/browser';
import { autoWorkerCount } from '../performance/resources';
import { PAGE_EVENTS, type PageConfig, parsePageStatus } from '../shared/messages';
import { maxResolutionHeight, profileValues } from '../shared/settings';
import { effectiveSettings, loadCapability } from '../shared/storage';

function randomToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export async function startBridgeIsolated() {
  const token = randomToken();
  let config: PageConfig | null = null;

  const buildConfig = async (): Promise<PageConfig> => {
    const [s, cap] = await Promise.all([effectiveSettings(location.origin), loadCapability()]);
    const pv = profileValues(s);
    return {
      enabled: s.enabled,
      autoDetect: s.autoDetect,
      correctCapabilityChecks: s.correctCapabilityChecks,
      progressiveRescue: s.progressiveRescue,
      backgroundPlayback: pv.backgroundPlayback,
      debug: s.debugLogging,
      experimentalWebRtc: s.experimentalWebRtc,
      prefs: {
        preferHardware: s.preferHardware,
        softwareFallback: s.softwareFallback,
        maxSoftwareDecoders: pv.maxConcurrentDecoders,
        bitrateScale: pv.bitrateScale,
        maxHeight: maxResolutionHeight(pv.maxResolution),
      },
      extensionBase: browser.runtime.getURL('/'),
      engineToken: token,
      bridgeAvailable: cap?.bridgeTest ? cap.bridgeTest.ok : null,
    };
  };

  const send = () => {
    if (config) document.dispatchEvent(new CustomEvent(PAGE_EVENTS.config, { detail: JSON.stringify(config) }));
  };

  document.addEventListener(PAGE_EVENTS.hello, send);
  config = await buildConfig();
  send();

  browser.storage.onChanged.addListener(async (_changes, area) => {
    if (area !== 'local' && area !== 'managed') return;
    config = await buildConfig();
    send();
  });

  // ---- engine frame ----------------------------------------------------------
  // engine-host.html is web-accessible (Protect can live on any origin), so
  // the frame only hands out ports after redeeming a single-use grant that
  // this script registered with the background for this page's origin.
  let frame: HTMLIFrameElement | null = null;
  document.addEventListener(PAGE_EVENTS.needEngine, async () => {
    if (frame?.isConnected) frame.remove(); // re-request: hand out fresh ports
    const grant = randomToken();
    const r = (await browser.runtime.sendMessage({ type: 'engine-grant', grant }).catch(() => null)) as { ok?: boolean } | null;
    if (!r?.ok) return; // MAIN world falls back to the in-page engine after its timeout
    const workers = autoWorkerCount();
    frame = document.createElement('iframe');
    frame.src = `${browser.runtime.getURL('/engine-host.html')}#token=${token}&grant=${grant}&workers=${workers}`;
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText =
      'position:fixed!important;width:0!important;height:0!important;border:0!important;opacity:0!important;pointer-events:none!important;left:-10px!important;top:-10px!important;';
    const hostEl = document.createElement('pvb-engine');
    const shadow = hostEl.attachShadow({ mode: 'closed' });
    shadow.append(frame);
    (document.body ?? document.documentElement).append(hostEl);
  });

  // ---- status relay to the background (popup / diagnostics) ----------------
  let pending: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener(PAGE_EVENTS.status, (e) => {
    pending = (e as CustomEvent).detail as string;
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const status = parsePageStatus(pending);
      pending = null;
      if (status) void browser.runtime.sendMessage({ type: 'page-status', status }).catch(() => {});
    }, 500);
  });
}
