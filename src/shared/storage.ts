// Extension storage access (extension contexts only: background, isolated
// content script, extension pages).

import { browser } from 'wxt/browser';
import type { CapabilityReport } from '../codecs/detection/capabilities';
import {
  EMPTY_POLICY,
  type ManagedPolicy,
  type Settings,
  type StoredState,
  resolveSettings,
  sanitizePolicy,
  sanitizeSettings,
} from './settings';

const STATE_KEY = 'state';
const CAPABILITY_KEY = 'capability';

export async function loadState(): Promise<StoredState> {
  const r = await browser.storage.local.get(STATE_KEY);
  const raw = r[STATE_KEY] as Partial<StoredState> | undefined;
  const sites: StoredState['sites'] = {};
  if (raw?.sites && typeof raw.sites === 'object') {
    for (const [o, e] of Object.entries(raw.sites)) {
      if (e && typeof e === 'object') sites[o] = { authorized: e.authorized === true, overrides: sanitizeSettings(e.overrides) };
    }
  }
  return { global: sanitizeSettings(raw?.global), sites };
}

export async function saveState(state: StoredState): Promise<void> {
  await browser.storage.local.set({ [STATE_KEY]: state });
}

export async function updateState(fn: (s: StoredState) => void): Promise<StoredState> {
  const s = await loadState();
  fn(s);
  await saveState(s);
  return s;
}

export async function loadPolicy(): Promise<ManagedPolicy> {
  try {
    // Throws (Firefox) or returns {} when no enterprise policy is configured.
    const r = await browser.storage.managed.get(null);
    return sanitizePolicy(r);
  } catch {
    return { ...EMPTY_POLICY };
  }
}

export async function effectiveSettings(origin: string | null): Promise<Settings> {
  const [state, policy] = await Promise.all([loadState(), loadPolicy()]);
  return resolveSettings(state, policy, origin);
}

export async function loadCapability(): Promise<CapabilityReport | null> {
  const r = await browser.storage.local.get(CAPABILITY_KEY);
  const c = r[CAPABILITY_KEY] as CapabilityReport | undefined;
  return c && typeof c === 'object' && typeof c.at === 'number' ? c : null;
}

export async function saveCapability(c: CapabilityReport): Promise<void> {
  await browser.storage.local.set({ [CAPABILITY_KEY]: c });
}

/** A cached capability report is reused for a week on the same browser build. */
export function capabilityIsFresh(c: CapabilityReport | null): boolean {
  return !!c && c.userAgent === navigator.userAgent && Date.now() - c.at < 7 * 24 * 3600 * 1000;
}
