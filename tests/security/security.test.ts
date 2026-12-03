// Security-relevant behaviour: untrusted input from pages, storage and
// managed policy is validated; diagnostics are sanitized; the manifest asks
// only for the permissions the user story allows.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildReport, redactText } from '../../src/diagnostics/report';
import { MAX_APPEND_BYTES, validateRequest, validateResponse } from '../../src/shared/engine-protocol';
import { parsePageConfig, parsePageStatus } from '../../src/shared/messages';
import {
  DEFAULT_SETTINGS,
  EMPTY_POLICY,
  type StoredState,
  authorizedOrigins,
  normalizeOrigin,
  originToPattern,
  resolveSettings,
  sanitizePolicy,
  sanitizeSettings,
} from '../../src/shared/settings';

const prefs = { preferHardware: true, softwareFallback: true, maxSoftwareDecoders: 4, bitrateScale: 1, maxHeight: 0 };

describe('engine protocol validation', () => {
  it('accepts well-formed requests', () => {
    expect(validateRequest({ t: 'open', id: 1, mime: 'video/mp4', prefs })).toEqual({ t: 'open', id: 1, mime: 'video/mp4', prefs });
    expect(validateRequest({ t: 'append', id: 1, seq: 0, data: new ArrayBuffer(8) })?.t).toBe('append');
    expect(validateRequest({ t: 'suspend', id: 3, suspended: true })).toEqual({ t: 'suspend', id: 3, suspended: true });
    expect(validateRequest({ t: 'probe', seq: 1, sampleUrl: 'chrome-extension://abcdef/samples/compat-hevc-320x180.mp4' })?.t).toBe('probe');
  });

  it.each([
    null,
    'open',
    [],
    { t: 'eval', code: '1' },
    { t: 'open', id: 0, mime: 'video/mp4', prefs },
    { t: 'open', id: 1.5, mime: 'video/mp4', prefs },
    { t: 'open', id: 1, mime: 'x'.repeat(600), prefs },
    { t: 'open', id: 1, mime: 'video/mp4', prefs: { ...prefs, maxSoftwareDecoders: 1000 } },
    { t: 'open', id: 1, mime: 'video/mp4', prefs: { ...prefs, bitrateScale: Number.NaN } },
    { t: 'open', id: 1, mime: 'video/mp4', prefs: { ...prefs, maxHeight: -1 } },
    { t: 'append', id: 1, seq: 0, data: new Uint8Array(4) },
    { t: 'append', id: 1, seq: -1, data: new ArrayBuffer(1) },
    { t: 'suspend', id: 1, suspended: 'yes' },
    { t: 'probe', seq: 0, sampleUrl: 'x'.repeat(5000) },
    { t: 'probe', seq: 0, sampleUrl: 'https://nvr.example.com/proxy/protect/api/cameras' },
    { t: 'probe', seq: 0, sampleUrl: 'chrome-extension://abc/../secret.mp4' },
    { t: 'probe', seq: 0, sampleUrl: 'chrome-extension://abc/samples/x.mp4?u=https://evil' },
  ])('rejects malformed request %#', (req) => {
    expect(validateRequest(req)).toBeNull();
  });

  it('rejects oversized appends', () => {
    const big = { byteLength: MAX_APPEND_BYTES + 1 };
    Object.setPrototypeOf(big, ArrayBuffer.prototype);
    expect(validateRequest({ t: 'append', id: 1, seq: 0, data: big })).toBeNull();
  });

  it('validates responses', () => {
    expect(validateResponse({ t: 'appended', id: 1, seq: 0, out: [new ArrayBuffer(1)] })).not.toBeNull();
    expect(validateResponse({ t: 'appended', id: 1, seq: 0, out: ['<script>'] })).toBeNull();
    expect(validateResponse({ t: 'error', id: 1, seq: 0, message: 1, fatal: true })).toBeNull();
    expect(validateResponse({ t: 'unknown' })).toBeNull();
  });
});

describe('page message parsing', () => {
  it('rejects config with a non-extension engine base', () => {
    const cfg = { engineToken: 'abc', extensionBase: 'https://evil.example/', prefs };
    expect(parsePageConfig(JSON.stringify(cfg))).toBeNull();
    expect(parsePageConfig(JSON.stringify({ ...cfg, extensionBase: 'chrome-extension://abc/' }))).not.toBeNull();
    expect(parsePageConfig({ not: 'a string' })).toBeNull();
    expect(parsePageConfig('{bad json')).toBeNull();
  });

  it('bounds page status size and content', () => {
    expect(parsePageStatus('x'.repeat(300 * 1024))).toBeNull();
    const status = {
      detection: { isProtect: true },
      streams: Array.from({ length: 100 }, (_, i) => ({ key: i })),
      log: Array.from({ length: 300 }, () => ({ t: 0, level: 'info', msg: 'm'.repeat(600) })),
      errors: Array.from({ length: 50 }, () => 'e'),
    };
    const p = parsePageStatus(JSON.stringify(status))!;
    expect(p.streams).toHaveLength(64);
    expect(p.log).toHaveLength(200);
    expect(p.log[0]!.msg).toHaveLength(500);
    expect(p.errors).toHaveLength(20);
  });
});

describe('settings and managed policy', () => {
  it('drops unknown keys and invalid values', () => {
    expect(
      sanitizeSettings({ enabled: 'true', __proto__: { x: 1 }, bitrateScale: 100, maxConcurrentDecoders: 3, performanceProfile: 'turbo', evil: 1 }),
    ).toEqual({ maxConcurrentDecoders: 3 });
  });

  it('normalizes origins and refuses non-http schemes', () => {
    expect(normalizeOrigin('192.168.1.1')).toBe('https://192.168.1.1');
    expect(normalizeOrigin('https://nvr.example.com:7443/protect/dashboard')).toBe('https://nvr.example.com:7443');
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('file:///etc/passwd')).toBeNull();
    expect(originToPattern('https://nvr.example.com:7443')).toBe('https://nvr.example.com/*');
  });

  it('locked managed values win over user and per-site values', () => {
    const policy = sanitizePolicy({
      defaults: { preferHardware: false, softwareFallback: false },
      sites: { 'https://nvr.example.com': { performanceProfile: 'performance' } },
      locked: ['preferHardware', 'notASetting'],
    });
    expect(policy.locked).toEqual(['preferHardware']);
    const state: StoredState = {
      global: { preferHardware: true, softwareFallback: true },
      sites: { 'https://nvr.example.com': { authorized: true, overrides: { preferHardware: true, performanceProfile: 'balanced' } } },
    };
    const s = resolveSettings(state, policy, 'https://nvr.example.com');
    expect(s.preferHardware).toBe(false); // locked
    expect(s.softwareFallback).toBe(true); // unlocked: user wins over managed default
    expect(s.performanceProfile).toBe('balanced'); // user site wins over managed site
    expect(resolveSettings({ global: {}, sites: {} }, EMPTY_POLICY, null)).toEqual(DEFAULT_SETTINGS);
  });

  it('restrictToAllowedOrigins ignores user-authorized origins', () => {
    const state: StoredState = { global: {}, sites: { 'https://other.example': { authorized: true, overrides: {} } } };
    expect(authorizedOrigins(state, EMPTY_POLICY).sort()).toEqual(['https://other.example', 'https://unifi.ui.com']);
    const restricted = sanitizePolicy({ allowedOrigins: ['nvr.example.com', 'ftp://x'], restrictToAllowedOrigins: true });
    expect(authorizedOrigins(state, restricted)).toEqual(['https://nvr.example.com']);
  });
});

describe('diagnostic report sanitization', () => {
  const secret =
    'fetch https://192.168.1.10/proxy/protect/api/cameras/65f1a2b3c4d5e6f7a8b9c0d1?token=abc123 failed from 10.0.0.5 / fe80:0:0:0:1:2:3:4 password=hunter2';

  it('redacts tokens, ids and addresses by default', () => {
    const r = redactText(secret, false);
    for (const leak of ['abc123', 'hunter2', '192.168.1.10', '10.0.0.5', 'fe80', '65f1a2b3c4d5e6f7a8b9c0d1']) expect(r).not.toContain(leak);
    expect(r).toContain('/proxy/protect/api/cameras/');
  });

  it('keeps addresses only when explicitly requested, never secrets', () => {
    const r = redactText(secret, true);
    expect(r).toContain('10.0.0.5');
    expect(r).not.toContain('abc123');
    expect(r).not.toContain('hunter2');
  });

  it('sanitizes page-originated text in the report', () => {
    const report = buildReport({
      extensionVersion: '0.1.0',
      environment: {},
      settings: DEFAULT_SETTINGS,
      siteCount: 1,
      capability: null,
      compatibilityTest: null,
      keepAddresses: false,
      page: {
        detection: { isProtect: true } as never,
        active: true,
        engine: 'extension-frame',
        streams: [],
        protectErrorSeen: secret,
        errors: [secret],
        log: [{ t: 0, level: 'error', msg: secret }],
      },
    });
    const json = JSON.stringify(report);
    expect(json).not.toContain('hunter2');
    expect(json).not.toContain('192.168.1.10');
  });
});

describe('manifest permissions', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../.output/chrome-mv3/manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>;

  it('requests only the minimal permissions', () => {
    expect([...(manifest.permissions as string[])].sort()).toEqual(['activeTab', 'scripting', 'storage']);
    expect(manifest.host_permissions).toEqual(['https://unifi.ui.com/*']);
    expect(manifest.content_scripts).toBeUndefined();
  });

  it('extension pages forbid remote code', () => {
    const csp = (manifest.content_security_policy as { extension_pages: string }).extension_pages;
    expect(csp).toMatch(/script-src 'self' 'wasm-unsafe-eval'/);
    expect(csp).not.toMatch(/\s'unsafe-eval'|https?:/);
  });

  it('managed schema covers every setting', () => {
    const schema = JSON.parse(readFileSync(new URL('../../src/public/managed-schema.json', import.meta.url), 'utf8'));
    expect(Object.keys(schema.properties.defaults.properties).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
  });
});
