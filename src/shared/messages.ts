// Contracts between extension contexts and between the page's MAIN world
// and the isolated content script. Anything crossing from the page is
// untrusted: it is size-limited and validated before use.

import type { CapabilityReport } from '../codecs/detection/capabilities';
import type { BridgedStreamInfo } from '../protect/player-integration/mse-bridge';
import type { ProtectDetection } from '../protect/detection/protect-detection';
import type { EnginePrefs } from './engine-protocol';

// ------------------------------------------------------- page ⇄ isolated

export const PAGE_EVENTS = {
  hello: 'pvb:hello',
  config: 'pvb:config',
  needEngine: 'pvb:need-engine',
  status: 'pvb:status',
} as const;

export const ENGINE_PORTS_MESSAGE = 'pvb:engine-ports';

/** Configuration delivered to the MAIN-world bridge. */
export interface PageConfig {
  enabled: boolean;
  autoDetect: boolean;
  correctCapabilityChecks: boolean;
  progressiveRescue: boolean;
  backgroundPlayback: boolean;
  debug: boolean;
  experimentalWebRtc: boolean;
  prefs: EnginePrefs;
  /** chrome-extension://id/ or moz-extension://uuid/ */
  extensionBase: string;
  /** Random token identifying our engine-host frame's messages. */
  engineToken: string;
  /** False when a verified probe showed no working bridge path. */
  bridgeAvailable: boolean | null;
}

export interface PageLogEntry {
  t: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
}

/** Status published by the MAIN-world bridge for the popup/diagnostics. */
export interface PageStatus {
  detection: ProtectDetection;
  active: boolean;
  engine: 'none' | 'extension-frame' | 'in-page';
  streams: BridgedStreamInfo[];
  protectErrorSeen: string | null;
  errors: string[];
  log: PageLogEntry[];
}

const MAX_STATUS_JSON = 256 * 1024;

export function parsePageStatus(json: unknown): PageStatus | null {
  if (typeof json !== 'string' || json.length > MAX_STATUS_JSON) return null;
  try {
    const v = JSON.parse(json) as PageStatus;
    if (!v || typeof v !== 'object' || !v.detection || !Array.isArray(v.streams) || !Array.isArray(v.log)) return null;
    v.streams = v.streams.slice(0, 64);
    v.log = v.log.slice(-200).filter((l) => l && typeof l.msg === 'string').map((l) => ({ ...l, msg: l.msg.slice(0, 500) }));
    v.errors = (Array.isArray(v.errors) ? v.errors : []).slice(-20).map((e) => String(e).slice(0, 500));
    return v;
  } catch {
    return null;
  }
}

export function parsePageConfig(json: unknown): PageConfig | null {
  if (typeof json !== 'string' || json.length > 16 * 1024) return null;
  try {
    const v = JSON.parse(json) as PageConfig;
    if (!v || typeof v.engineToken !== 'string' || typeof v.extensionBase !== 'string' || !v.prefs) return null;
    if (!/^(chrome|moz|ms-browser|safari-web)-extension:\/\//.test(v.extensionBase)) return null;
    return v;
  } catch {
    return null;
  }
}

// ------------------------------------------------- runtime (extension) msgs

export type RuntimeMessage =
  | { type: 'page-status'; status: PageStatus }
  | { type: 'get-tab-status'; tabId: number }
  | { type: 'sync-registrations' }
  | { type: 'capability-updated'; report: CapabilityReport }
  /** Content script → background: allow one engine frame for this frame's origin. */
  | { type: 'engine-grant'; grant: string }
  /** Engine host page → background: redeem a grant (once) for the page origin. */
  | { type: 'claim-engine-grant'; grant: string }
  /**
   * Popup → background, sent just before permissions.request(). Firefox closes
   * the popup while its permission prompt is open, so the popup cannot finish
   * authorizing the site itself; the background does it when the grant lands.
   */
  | { type: 'note-pending-authorization'; origin: string };

export interface EngineGrantResponse {
  /** Origin that may receive engine ports, or null if the grant is invalid. */
  origin: string | null;
}

export const GRANT_RE = /^[a-f0-9]{32}$/;

export interface TabStatusResponse {
  status: PageStatus | null;
  updatedAt: number | null;
}
