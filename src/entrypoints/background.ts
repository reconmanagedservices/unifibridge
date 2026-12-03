import { browser } from 'wxt/browser';
import { syncRegistrations } from '../background/site-registry';
import type { PageStatus, RuntimeMessage, TabStatusResponse } from '../shared/messages';

// Latest status per tab, held in memory (and session storage so it survives
// service-worker restarts). Never persisted to disk, never sent anywhere.
const tabStatus = new Map<number, { status: PageStatus; at: number }>();

export default defineBackground(() => {
  browser.runtime.onInstalled.addListener(async (details) => {
    await syncRegistrations();
    if (details.reason === 'install') {
      await browser.tabs.create({ url: browser.runtime.getURL('/diagnostics.html#first-run') });
    }
  });
  browser.runtime.onStartup.addListener(() => void syncRegistrations());
  browser.permissions.onAdded.addListener(() => void syncRegistrations());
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
        if (!fromExtensionPage(sender)) return; // popup/diagnostics only
        const s = tabStatus.get(msg.tabId);
        return Promise.resolve({ status: s?.status ?? null, updatedAt: s?.at ?? null } satisfies TabStatusResponse);
      }
      case 'sync-registrations':
        if (!fromExtensionPage(sender)) return;
        return syncRegistrations().then(() => ({ ok: true }));
    }
  });
});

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
