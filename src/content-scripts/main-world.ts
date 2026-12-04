// MAIN-world bootstrap: installed at document_start on authorized origins,
// before Protect's own scripts run.

import { EngineClient } from '../protect/player-integration/engine-client';
import { type BridgeConfig, type BridgeHost, getNatives, installMseBridge } from '../protect/player-integration/mse-bridge';
import { installProgressiveRescue } from '../protect/player-integration/progressive-rescue';
import { type ProtectDetection, detectProtect, watchEnhancedEncodingError } from '../protect/detection/protect-detection';
import { installTransportTrace } from '../protect/detection/transport-trace';
import { installWebRtcExperiment } from '../protect/player-integration/webrtc-experiment';
import {
  ENGINE_PORTS_MESSAGE,
  PAGE_EVENTS,
  type PageConfig,
  type PageLogEntry,
  type PageStatus,
  parsePageConfig,
} from '../shared/messages';

const DEFAULT_CONFIG: Omit<PageConfig, 'extensionBase' | 'engineToken'> = {
  enabled: true,
  autoDetect: true,
  correctCapabilityChecks: true,
  progressiveRescue: true,
  backgroundPlayback: false,
  debug: false,
  experimentalWebRtc: false,
  prefs: { preferHardware: true, softwareFallback: true, maxSoftwareDecoders: 0, bitrateScale: 1, maxHeight: 0 },
  bridgeAvailable: null,
};

export interface MainWorldOptions {
  /** Supply config directly (tests / standalone pages). */
  config?: Partial<PageConfig>;
  /** Supply engine ports directly instead of requesting the extension frame. */
  enginePorts?: () => Promise<MessagePort[]>;
}

export function startBridgeMain(opts: MainWorldOptions = {}) {
  const w = window as unknown as { __pvbInstalled?: boolean };
  if (w.__pvbInstalled) return;
  w.__pvbInstalled = true;
  getNatives(); // capture unpatched APIs first

  let cfg: PageConfig | null = opts.config ? ({ extensionBase: '', engineToken: '', ...DEFAULT_CONFIG, ...opts.config } as PageConfig) : null;
  let detection: ProtectDetection = detectProtect();
  let engineKind: PageStatus['engine'] = 'none';
  let engineFailed = false;
  let protectErrorSeen: string | null = null;
  const errors: string[] = [];
  const log: PageLogEntry[] = [];

  const effective = (): Omit<PageConfig, 'extensionBase' | 'engineToken'> => cfg ?? DEFAULT_CONFIG;

  const addLog = (level: PageLogEntry['level'], msg: string) => {
    if (level === 'debug' && !effective().debug) return;
    log.push({ t: Date.now(), level, msg });
    if (log.length > 200) log.shift();
    if (effective().debug) console.debug('[Protect Video Bridge]', msg);
  };

  const active = (): boolean => {
    const c = effective();
    if (!c.enabled) return false;
    if (!c.autoDetect) return true;
    if (!detection.isProtect) detection = detectProtect();
    return detection.isProtect;
  };

  let enginePromise: Promise<EngineClient> | null = null;

  const connectExtensionFrame = (): Promise<MessagePort[]> =>
    new Promise((resolve, reject) => {
      if (!cfg?.engineToken) {
        reject(new Error('no extension configuration'));
        return;
      }
      const token = cfg.engineToken;
      const extOrigin = new URL(cfg.extensionBase).origin;
      const timer = setTimeout(() => {
        window.removeEventListener('message', onMsg, true);
        reject(new Error('engine frame did not respond'));
      }, 5000);
      const onMsg = (e: MessageEvent) => {
        if (e.origin !== extOrigin) return;
        const d = e.data as { type?: string; token?: string } | null;
        if (!d || d.type !== ENGINE_PORTS_MESSAGE || d.token !== token || !e.ports.length) return;
        e.stopImmediatePropagation();
        clearTimeout(timer);
        window.removeEventListener('message', onMsg, true);
        resolve([...e.ports]);
      };
      window.addEventListener('message', onMsg, true);
      document.dispatchEvent(new CustomEvent(PAGE_EVENTS.needEngine));
    });

  const connectInPage = async (): Promise<MessagePort[]> => {
    // Fallback when the extension frame is unavailable: run the engine on
    // the page's main thread (needs the page CSP to allow WebAssembly).
    const [{ EngineCore }, { setWasmBaseUrl }, { setHevcJsBaseUrl }] = await Promise.all([
      import('../workers/engine-core'),
      import('../codecs/wasm/wasm-backend'),
      import('../codecs/wasm/hevcjs-backend'),
    ]);
    if (cfg?.extensionBase) {
      setWasmBaseUrl(cfg.extensionBase + 'wasm/');
      setHevcJsBaseUrl(cfg.extensionBase + 'wasm/');
    }
    const core = new EngineCore();
    const ch = new MessageChannel();
    core.attach(ch.port1);
    return [ch.port2];
  };

  const host: BridgeHost = {
    config: (): BridgeConfig => {
      const c = effective();
      return {
        enabled: active(),
        correctCapabilityChecks: c.correctCapabilityChecks,
        backgroundPlayback: c.backgroundPlayback,
        prefs: c.prefs,
        debug: c.debug,
      };
    },
    engine: () => {
      enginePromise ??= (async () => {
        try {
          const ports = opts.enginePorts ? await opts.enginePorts() : await connectExtensionFrame();
          engineKind = opts.enginePorts ? 'in-page' : 'extension-frame';
          addLog('info', `connected to decoding engine (${ports.length} worker${ports.length > 1 ? 's' : ''})`);
          return new EngineClient(ports);
        } catch (e) {
          addLog('warn', `extension engine frame unavailable (${(e as Error).message}); using in-page engine`);
          try {
            const ports = await connectInPage();
            engineKind = 'in-page';
            return new EngineClient(ports);
          } catch (e2) {
            engineFailed = true;
            throw e2;
          }
        }
      })();
      return enginePromise;
    },
    bridgeKnownUnavailable: () => engineFailed || effective().bridgeAvailable === false,
    log: addLog,
    onStreamFailure: ({ mime, error }) => {
      errors.push(`${mime}: ${error}`);
      if (errors.length > 20) errors.shift();
      showToast(`Unable to decode this camera stream locally: ${error}. Open the extension diagnostics for details.`);
    },
  };

  const bridge = installMseBridge(host);
  installProgressiveRescue(host, () => ({ maxBytes: 512 * 1024 * 1024 }));
  installWebRtcExperiment(() => effective().enabled && effective().experimentalWebRtc && active(), (m) => addLog('info', m));
  // Installed last so it sees what the page asked and what it was answered.
  installTransportTrace((msg) => addLog('info', msg));

  // ---- configuration from the isolated content script ----------------------
  document.addEventListener(PAGE_EVENTS.config, (e) => {
    const c = parsePageConfig((e as CustomEvent).detail);
    if (!c) return;
    cfg = c;
    bridge.refreshVisibility();
  });
  document.dispatchEvent(new CustomEvent(PAGE_EVENTS.hello));

  document.addEventListener('DOMContentLoaded', () => {
    detection = detectProtect();
    if (active()) addLog('info', `UniFi Protect detected (${detection.signals.join(', ')}; ${detection.access})`);
  });

  watchEnhancedEncodingError((text) => {
    protectErrorSeen = text;
    addLog('warn', `Protect reported an Enhanced Encoding incompatibility: "${text}"`);
  });

  // ---- status publishing -----------------------------------------------------
  let lastJson = '';
  const publish = async () => {
    const streams = await bridge.collectInfo();
    const status: PageStatus = {
      detection,
      active: active(),
      engine: engineKind,
      streams,
      protectErrorSeen,
      errors: [...errors],
      log: log.slice(-100),
    };
    const json = JSON.stringify(status);
    if (json !== lastJson) {
      lastJson = json;
      document.dispatchEvent(new CustomEvent(PAGE_EVENTS.status, { detail: json }));
    }
  };
  setInterval(() => void publish().catch(() => {}), 1000);
  return { host, bridge };
}

// ---- minimal, non-intrusive failure notice ----------------------------------
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(text: string) {
  try {
    let hostEl = document.getElementById('pvb-toast-host');
    if (!hostEl) {
      hostEl = document.createElement('div');
      hostEl.id = 'pvb-toast-host';
      hostEl.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:380px;';
      (document.body ?? document.documentElement).appendChild(hostEl);
    }
    const root = hostEl.shadowRoot ?? hostEl.attachShadow({ mode: 'open' });
    root.innerHTML = '';
    const box = document.createElement('div');
    box.setAttribute('role', 'status');
    box.style.cssText =
      'font:13px/1.4 system-ui,sans-serif;background:#1f2328;color:#f0f3f6;padding:12px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.3);border-left:4px solid #d29922;';
    const title = document.createElement('strong');
    title.textContent = 'Protect Video Bridge';
    const body = document.createElement('div');
    body.textContent = text;
    box.append(title, body);
    root.append(box);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => hostEl?.remove(), 12000);
  } catch {
    /* never break the page for a notice */
  }
}
