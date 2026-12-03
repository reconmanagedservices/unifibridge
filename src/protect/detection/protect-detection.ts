// UniFi Protect page detection and version-specific observations.
//
// Deliberately heuristic and read-only: no Protect API calls, no reliance on
// minified internals. Every signal is optional so that unknown Protect
// versions degrade to "generic MSE bridging", never to breakage.

export interface ProtectDetection {
  isProtect: boolean;
  /** Which signals matched (for diagnostics). */
  signals: string[];
  /** Best-effort Protect version string, if one was observable. */
  version: string | null;
  /** Where the page is served from. */
  access: 'unifi.ui.com' | 'local-ip' | 'local-hostname' | 'custom-domain';
}

const PATH_RE = /\/(protect|unifi-protect)(\/|$)/i;

/** Protect's error text for unsupported Enhanced Encoding (community reports). */
export const ENHANCED_ENCODING_ERROR_RE = /doesn.?t support enhanced encoding|enhanced encoding is not supported|browser cannot play this video/i;

export function classifyAccess(hostname: string): ProtectDetection['access'] {
  if (hostname === 'unifi.ui.com') return 'unifi.ui.com';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) return 'local-ip';
  if (!hostname.includes('.') || /\.(local|lan|home|internal|localdomain|home\.arpa)$/i.test(hostname)) return 'local-hostname';
  return 'custom-domain';
}

export function detectProtect(doc: Document = document, loc: Location = location): ProtectDetection {
  const signals: string[] = [];
  if (PATH_RE.test(loc.pathname)) signals.push('path');
  if (/protect/i.test(doc.title)) signals.push('title');
  const scripts = Array.from(doc.querySelectorAll<HTMLScriptElement | HTMLLinkElement>('script[src], link[href]'));
  let version: string | null = null;
  for (const el of scripts) {
    const url = (el as HTMLScriptElement).src || (el as HTMLLinkElement).href || '';
    if (/\/protect\//i.test(url)) {
      if (!signals.includes('assets')) signals.push('assets');
      const m = /\/protect\/(?:v|release-?)?(\d+\.\d+\.\d+)/i.exec(url);
      if (m) version = m[1]!;
    }
  }
  const manifest = doc.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (manifest && /protect/i.test(manifest.href)) signals.push('manifest');
  return {
    isProtect: signals.length > 0,
    signals,
    version,
    access: classifyAccess(loc.hostname),
  };
}

/**
 * Watch for Protect's "browser doesn't support Enhanced encoding" message.
 * Seeing it while the bridge is active means Protect decided incompatibility
 * through a path the bridge did not intercept: reported in diagnostics so the
 * version adapter can be extended.
 */
export function watchEnhancedEncodingError(onSeen: (text: string) => void): () => void {
  let reported = false;
  const check = (root: Node) => {
    if (reported) return;
    const text = root.textContent ?? '';
    if (text.length < 200_000 && ENHANCED_ENCODING_ERROR_RE.test(text)) {
      reported = true;
      const m = ENHANCED_ENCODING_ERROR_RE.exec(text);
      onSeen(m ? text.slice(Math.max(0, m.index - 60), m.index + 120).trim() : 'enhanced encoding error');
    }
  };
  const mo = new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) check(n);
  });
  const start = () => {
    if (document.body) {
      check(document.body);
      mo.observe(document.body, { childList: true, subtree: true });
    }
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
  return () => mo.disconnect();
}
