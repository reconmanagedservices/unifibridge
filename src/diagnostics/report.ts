// Sanitized diagnostic report (user story §8): no credentials, tokens,
// footage, or — unless explicitly included — network addresses.

import type { CapabilityReport } from '../codecs/detection/capabilities';
import type { PageStatus } from '../shared/messages';
import type { Settings } from '../shared/settings';

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6 = /\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi;
const URL_RE = /\b(?:https?|wss?|blob):\/\/[^\s"'<>]+/gi;
const TOKENISH = /\b(?:token|auth|session|key|secret|password|cookie)=([^&\s"']+)/gi;
const LONG_HEX = /\b[a-f0-9]{24,}\b/gi;

export function redactText(s: string, keepAddresses: boolean): string {
  let out = s.replace(TOKENISH, (m, v: string) => m.replace(v, '<redacted>')).replace(LONG_HEX, '<id>');
  if (!keepAddresses) {
    out = out
      .replace(URL_RE, (u) => {
        try {
          const p = new URL(u);
          return `${p.protocol}//<host>${p.pathname.replace(/[a-f0-9-]{16,}/gi, '<id>')}`;
        } catch {
          return '<url>';
        }
      })
      .replace(IPV4, '<ip>')
      .replace(IPV6, '<ip6>');
  }
  return out;
}

export interface DiagnosticReport {
  generatedAt: string;
  extensionVersion: string;
  environment: Record<string, unknown>;
  settings: Settings;
  siteCount: number;
  capability: CapabilityReport | null;
  compatibilityTest: unknown;
  page: unknown;
}

export function buildReport(input: {
  extensionVersion: string;
  environment: Record<string, unknown>;
  settings: Settings;
  siteCount: number;
  capability: CapabilityReport | null;
  compatibilityTest: unknown;
  page: PageStatus | null;
  keepAddresses: boolean;
}): DiagnosticReport {
  const k = input.keepAddresses;
  const page = input.page
    ? {
        detection: { ...input.page.detection },
        active: input.page.active,
        engine: input.page.engine,
        protectErrorSeen: input.page.protectErrorSeen ? redactText(input.page.protectErrorSeen, k) : null,
        streams: input.page.streams.map((s) => ({ ...s, failed: s.failed ? redactText(s.failed, k) : null })),
        errors: input.page.errors.map((e) => redactText(e, k)),
        log: input.page.log.map((l) => ({ ...l, msg: redactText(l.msg, k) })),
      }
    : null;
  return {
    generatedAt: new Date().toISOString(),
    extensionVersion: input.extensionVersion,
    environment: input.environment,
    settings: input.settings,
    siteCount: input.siteCount,
    capability: input.capability,
    compatibilityTest: input.compatibilityTest,
    page,
  };
}
