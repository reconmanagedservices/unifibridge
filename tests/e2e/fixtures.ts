import { type BrowserContext, type Worker, test as base, chromium } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ORIGIN = 'http://localhost:4173';
const EXT_DIR = resolve(process.env.PVB_EXT_DIR ?? '.output-e2e/chrome-mv3');

interface ExtFixtures {
  context: BrowserContext;
  extensionId: string;
  background: Worker;
}

/**
 * Chromium with the built extension loaded. Recent Chromium builds ignore
 * --load-extension, so the unpacked extension is loaded through the CDP
 * Extensions domain instead.
 */
export const test = base.extend<ExtFixtures>({
  context: async ({}, use) => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'pvb-e2e-'));
    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      ignoreDefaultArgs: ['--disable-extensions', '--disable-component-extensions-with-background-pages'],
      args: ['--enable-unsafe-extension-debugging', '--autoplay-policy=no-user-gesture-required'],
      viewport: { width: 1280, height: 800 },
    });
    await use(context);
    await context.close();
  },
  extensionId: async ({ context }, use) => {
    // The Extensions domain is only exposed on the browser-level session.
    const cdp = await context.browser()!.newBrowserCDPSession();
    const { id } = (await cdp.send('Extensions.loadUnpacked' as never, { path: EXT_DIR } as never)) as { id: string };
    await use(id);
  },
  background: async ({ context, extensionId }, use) => {
    const match = (w: Worker) => w.url().startsWith(`chrome-extension://${extensionId}/`);
    const sw = context.serviceWorkers().find(match) ?? (await context.waitForEvent('serviceworker', { predicate: match }));
    await use(sw);
  },
});

/** Authorize origins the way the popup does, and wait for script registration. */
export async function authorize(background: Worker, origins: string[], global: Record<string, unknown> = {}, expectScripts = 2) {
  await background.evaluate(
    async ({ origins, global, expectScripts }) => {
      const sites: Record<string, unknown> = {};
      for (const o of origins) sites[o] = { authorized: true, overrides: {} };
      await chrome.storage.local.set({ state: { global, sites } });
      for (let i = 0; i < 100; i++) {
        const s = await chrome.scripting.getRegisteredContentScripts();
        if (s.length === expectScripts) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('content scripts were not registered');
    },
    { origins, global, expectScripts },
  );
}

export { expect } from '@playwright/test';
