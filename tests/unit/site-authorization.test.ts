// Authorizing a site when the popup is closed mid-request (Firefox closes the
// popup while its permission prompt is showing).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stores = { local: new Map<string, unknown>(), session: new Map<string, unknown>(), managed: new Map<string, unknown>() };
const granted = new Set<string>();

function area(m: Map<string, unknown>) {
  return {
    async get(key: string | null) {
      if (key === null) return Object.fromEntries(m);
      return m.has(key) ? { [key]: structuredClone(m.get(key)) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) m.set(k, structuredClone(v));
    },
  };
}

vi.mock('wxt/browser', () => ({
  browser: {
    storage: { local: area(stores.local), session: area(stores.session), managed: area(stores.managed) },
    permissions: { contains: async ({ origins }: { origins: string[] }) => origins.every((o) => granted.has(o)) },
  },
}));

const { completePendingAuthorizations, notePendingAuthorization } = await import('../../src/background/site-registry');
const { loadState } = await import('../../src/shared/storage');

const ORIGIN = 'https://192.168.1.1';

describe('pending site authorization', () => {
  beforeEach(() => {
    for (const m of Object.values(stores)) m.clear();
    granted.clear();
  });

  it('authorizes the site once its host permission is granted', async () => {
    expect(await notePendingAuthorization(ORIGIN)).toBe(true);
    expect(await completePendingAuthorizations()).toEqual([]); // not granted yet: stays pending
    granted.add('https://192.168.1.1/*');
    expect(await completePendingAuthorizations()).toEqual([ORIGIN]);
    expect((await loadState()).sites[ORIGIN]?.authorized).toBe(true);
    expect(await completePendingAuthorizations()).toEqual([]); // consumed
  });

  it('keeps existing per-site overrides', async () => {
    stores.local.set('state', { global: {}, sites: { [ORIGIN]: { authorized: false, overrides: { performanceProfile: 'balanced' } } } });
    await notePendingAuthorization(ORIGIN);
    granted.add('https://192.168.1.1/*');
    await completePendingAuthorizations();
    expect((await loadState()).sites[ORIGIN]).toEqual({ authorized: true, overrides: { performanceProfile: 'balanced' } });
  });

  it('expires pending requests', async () => {
    await notePendingAuthorization(ORIGIN);
    granted.add('https://192.168.1.1/*');
    expect(await completePendingAuthorizations(Date.now() + 10 * 60_000)).toEqual([]);
    expect((await loadState()).sites[ORIGIN]).toBeUndefined();
  });

  it('rejects non-origins and policy-restricted installs', async () => {
    expect(await notePendingAuthorization('https://192.168.1.1/protect/dashboard')).toBe(false);
    expect(await notePendingAuthorization('javascript:alert(1)')).toBe(false);
    stores.managed.set('restrictToAllowedOrigins', true);
    expect(await notePendingAuthorization(ORIGIN)).toBe(false);
  });

  it('does not authorize when the policy became restrictive after the request', async () => {
    await notePendingAuthorization(ORIGIN);
    stores.managed.set('restrictToAllowedOrigins', true);
    granted.add('https://192.168.1.1/*');
    expect(await completePendingAuthorizations()).toEqual([]);
    expect((await loadState()).sites[ORIGIN]).toBeUndefined();
  });
});
