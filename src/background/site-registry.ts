// Keeps runtime-registered content scripts in sync with the set of origins
// that are (a) authorized by the user or by policy, (b) covered by a granted
// host permission and (c) enabled. The extension is inert everywhere else.

import { browser } from 'wxt/browser';
import { authorizedOrigins, originToPattern, resolveSettings } from '../shared/settings';
import { loadPolicy, loadState } from '../shared/storage';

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
