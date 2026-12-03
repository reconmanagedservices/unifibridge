// Keeps runtime-registered content scripts in sync with the set of origins
// that are (a) authorized by the user or by policy, (b) covered by a granted
// host permission and (c) enabled. The extension is inert everywhere else.

import { browser } from 'wxt/browser';
import { authorizedOrigins, normalizeOrigin, originToPattern, resolveSettings } from '../shared/settings';
import { loadPolicy, loadState, updateState } from '../shared/storage';

const MAIN_ID = 'pvb-bridge-main';
const ISOLATED_ID = 'pvb-bridge-isolated';

export async function activeOriginPatterns(): Promise<string[]> {
  const [state, policy] = await Promise.all([loadState(), loadPolicy()]);
  const patterns = new Set<string>();
  for (const origin of authorizedOrigins(state, policy)) {
    if (!resolveSettings(state, policy, origin).enabled) continue;
    const pattern = originToPattern(origin);
    if (await browser.permissions.contains({ origins: [pattern] })) patterns.add(pattern);
  }
  return [...patterns];
}

let syncing: Promise<void> = Promise.resolve();

export function syncRegistrations(): Promise<void> {
  syncing = syncing.then(doSync, doSync);
  return syncing;
}

async function doSync(): Promise<void> {
  const matches = await activeOriginPatterns();
  const existing = await browser.scripting.getRegisteredContentScripts({ ids: [MAIN_ID, ISOLATED_ID] });
  if (existing.length) await browser.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
  if (!matches.length) return;
  await browser.scripting.registerContentScripts([
    {
      id: MAIN_ID,
      js: ['content-scripts/bridge-main.js'],
      matches,
      runAt: 'document_start',
      allFrames: true,
      world: 'MAIN',
      persistAcrossSessions: true,
    },
    {
      id: ISOLATED_ID,
      js: ['content-scripts/bridge-isolated.js'],
      matches,
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
    },
  ] as Parameters<typeof browser.scripting.registerContentScripts>[0]);
}

// ------------------------------------------------- pending site authorization
//
// The popup records the origin it is about to request access for. If the
// popup is closed before permissions.request() resolves (Firefox closes it
// while the permission prompt is showing), the background completes the
// authorization when permissions.onAdded fires. Kept in session storage so it
// survives the background being suspended while the prompt is open.

const PENDING_KEY = 'pendingSiteAuthorizations';
const PENDING_TTL_MS = 5 * 60_000;

async function loadPending(): Promise<Record<string, number>> {
  const r = await browser.storage.session.get(PENDING_KEY);
  const raw = r[PENDING_KEY];
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object') {
    for (const [o, exp] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof exp === 'number' && normalizeOrigin(o) === o) out[o] = exp;
    }
  }
  return out;
}

export async function notePendingAuthorization(origin: string): Promise<boolean> {
  const o = normalizeOrigin(origin);
  if (!o || o !== origin) return false;
  if ((await loadPolicy()).restrictToAllowedOrigins) return false;
  const pending = await loadPending();
  pending[o] = Date.now() + PENDING_TTL_MS;
  await browser.storage.session.set({ [PENDING_KEY]: pending });
  return true;
}

/** Authorize pending origins whose host permission has now been granted. */
export async function completePendingAuthorizations(now = Date.now()): Promise<string[]> {
  const pending = await loadPending();
  if (!Object.keys(pending).length) return [];
  const restricted = (await loadPolicy()).restrictToAllowedOrigins;
  const done: string[] = [];
  for (const [origin, exp] of Object.entries(pending)) {
    if (exp <= now || restricted) {
      delete pending[origin];
    } else if (await browser.permissions.contains({ origins: [originToPattern(origin)] })) {
      done.push(origin);
      delete pending[origin];
    }
  }
  await browser.storage.session.set({ [PENDING_KEY]: pending });
  if (done.length) {
    await updateState((s) => {
      for (const o of done) s.sites[o] = { authorized: true, overrides: s.sites[o]?.overrides ?? {} };
    });
  }
  return done;
}
