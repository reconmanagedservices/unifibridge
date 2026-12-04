import { browser } from 'wxt/browser';
import { completePendingAuthorizations, notePendingAuthorization, syncRegistrations } from '../background/site-registry';
import { type EngineGrantResponse, GRANT_RE, type PageStatus, type RuntimeMessage, type TabStatusResponse } from '../shared/messages';
import { authorizedOrigins, normalizeOrigin } from '../shared/settings';
import { loadPolicy, loadState } from '../shared/storage';

// Latest status per tab, held in memory only (pages re-send it every 500 ms
// while active). Never persisted to disk, never sent anywhere.
const tabStatus = new Map<number, { status: PageStatus; at: number }>();

export default defineBackground(() => {
  browser.runtime.onInstalled.addListener(async (details) => {
    await syncRegistrations();
    if (details.reason === 'install') {
      await browser.tabs.create({ url: browser.runtime.getURL('/diagnostics.html#first-run') });
    }
  });
  browser.runtime.onStartup.addListener(() => void syncRegistrations());
  browser.permissions.onAdded.addListener(() => {
    void completePendingAuthorizations()
      .catch(() => [])
      .then(() => syncRegistrations());
  });
  browser.permissions.onRemoved.addListener(() => void syncRegistrations());
  browser.storage.onChanged.addListener((_c, area) => {
    if (area === 'local' || area === 'managed') void syncRegistrations();
  });
  browser.tabs.onRemoved.addListener((tabId) => tabStatus.delete(tabId));
  browser.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status === 'loading') tabStatus.delete(tabId);
    void updateBadge(tabId);
  });

  browser.runtime.onMessage.addListener((raw, sender) => {
    const msg = raw as RuntimeMessage;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'page-status': {
        const tabId = sender.tab?.id;
        // Only accept status from our own content script in a tab, top frame
        // or subframe; the latest report with streams wins.
        if (tabId === undefined || sender.id !== browser.runtime.id || fromExtensionPage(sender)) return;
        const prev = tabStatus.get(tabId);
        if (!prev || msg.status.streams.length > 0 || sender.frameId === 0) {
          tabStatus.set(tabId, { status: msg.status, at: Date.now() });
          void updateBadge(tabId);
        }
        return;
      }
      case 'get-tab-status': {
        if (!fromExtensionPage(sender) || typeof msg.tabId !== 'number') return; // popup/diagnostics only
        // -1: the most recently updated tab, preferring one with streams.
        const s = msg.tabId === -1 ? latestTabStatus() : tabStatus.get(msg.tabId);
        return Promise.resolve({ status: s?.status ?? null, updatedAt: s?.at ?? null } satisfies TabStatusResponse);
      }
      case 'engine-grant': {
        // From our content script in an authorized page: remember which
        // origin (and tab) the engine frame it is about to create serves.
        const tabId = sender.tab?.id;
        if (tabId === undefined || sender.id !== browser.runtime.id || fromExtensionPage(sender)) return;
        if (typeof msg.grant !== 'string' || !GRANT_RE.test(msg.grant) || !sender.url) return;
        const origin = normalizeOrigin(sender.url);
        if (!origin) return;
        return isAuthorizedOrigin(origin).then((ok) => {
          if (!ok) return { ok: false };
          pruneGrants();
          engineGrants.set(msg.grant, { origin, tabId, exp: Date.now() + 30_000 });
          return { ok: true };
        });
      }
      case 'claim-engine-grant': {
        // From engine-host.html (an extension page framed by that tab). A grant
        // is single-use, expires, and only works from the tab it was issued in,
        // so other sites cannot embed the engine and obtain its ports.
        if (!fromExtensionPage(sender) || typeof msg.grant !== 'string') return Promise.resolve({ origin: null } satisfies EngineGrantResponse);
        const g = engineGrants.get(msg.grant);
        engineGrants.delete(msg.grant);
        const ok = g && g.exp > Date.now() && g.tabId === sender.tab?.id;
        return Promise.resolve({ origin: ok ? g.origin : null } satisfies EngineGrantResponse);
      }
      case 'note-pending-authorization':
        if (!fromExtensionPage(sender) || typeof msg.origin !== 'string') return;
        return notePendingAuthorization(msg.origin).then((ok) => ({ ok }));
      case 'sync-registrations':
        if (!fromExtensionPage(sender)) return;
        return syncRegistrations().then(() => ({ ok: true }));
    }
  });
});

const engineGrants = new Map<string, { origin: string; tabId: number; exp: number }>();

function latestTabStatus() {
  let best: { status: PageStatus; at: number } | undefined;
  for (const s of tabStatus.values()) {
    const rank = (x: { status: PageStatus; at: number }) => (x.status.streams.length ? 1e15 : 0) + x.at;
    if (!best || rank(s) > rank(best)) best = s;
  }
  return best;
}

function pruneGrants() {
  const now = Date.now();
  for (const [k, g] of engineGrants) if (g.exp <= now) engineGrants.delete(k);
}

async function isAuthorizedOrigin(origin: string): Promise<boolean> {
  const [state, policy] = await Promise.all([loadState(), loadPolicy()]);
  return authorizedOrigins(state, policy).includes(origin);
}

/** Popup, options and diagnostics pages (not content scripts in web pages). */
function fromExtensionPage(sender: { id?: string; url?: string }): boolean {
  return sender.id === browser.runtime.id && !!sender.url?.startsWith(browser.runtime.getURL('/'));
}

async function updateBadge(tabId: number) {
  const s = tabStatus.get(tabId)?.status;
  const n = s?.streams.filter((x) => !x.failed).length ?? 0;
  const failed = s?.streams.some((x) => x.failed) ?? false;
  try {
    await browser.action.setBadgeText({ tabId, text: failed ? '!' : n ? String(n) : '' });
    await browser.action.setBadgeBackgroundColor({ tabId, color: failed ? '#d29922' : '#2f81f7' });
  } catch {
    /* tab gone */
  }
}
