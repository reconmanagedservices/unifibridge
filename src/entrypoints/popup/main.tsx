import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { browser } from 'wxt/browser';
import '../../shared/ui/theme.css';
import { Disclaimer, decoderLabel, fmt, stateClass, useSettingsState } from '../../shared/ui/common';
import type { PageStatus, TabStatusResponse } from '../../shared/messages';
import {
  PROFILE_LABELS,
  type PerformanceProfile,
  authorizedOrigins,
  normalizeOrigin,
  originToPattern,
  resolveSettings,
} from '../../shared/settings';
import { updateState } from '../../shared/storage';

interface TabInfo {
  id: number;
  origin: string | null;
  url: string;
}

function useActiveTab() {
  const [tab, setTab] = useState<TabInfo | null>(null);
  useEffect(() => {
    void browser.tabs.query({ active: true, currentWindow: true }).then(([t]) => {
      if (!t?.id) return;
      const origin = t.url ? normalizeOrigin(t.url) : null;
      setTab({ id: t.id, origin: origin && /^https?:/.test(t.url ?? '') ? origin : null, url: t.url ?? '' });
    });
  }, []);
  return tab;
}

function useTabStatus(tabId: number | undefined) {
  const [status, setStatus] = useState<PageStatus | null>(null);
  useEffect(() => {
    if (tabId === undefined) return;
    const poll = () =>
      void browser.runtime
        .sendMessage({ type: 'get-tab-status', tabId })
        .then((r: TabStatusResponse) => setStatus(r?.status ?? null))
        .catch(() => {});
    poll();
    const t = setInterval(poll, 1000);
    return () => clearInterval(t);
  }, [tabId]);
  return status;
}

/** Ask the tab (via activeTab) whether it looks like Protect, before authorization. */
function useLooksLikeProtect(tab: TabInfo | null, authorized: boolean) {
  const [looks, setLooks] = useState<boolean | null>(null);
  useEffect(() => {
    if (!tab?.origin || authorized) return;
    void browser.scripting
      .executeScript({
        target: { tabId: tab.id },
        func: () => /\/(protect|unifi-protect)(\/|$)/i.test(location.pathname) || /protect/i.test(document.title),
      })
      .then((r) => setLooks(Boolean(r[0]?.result)))
      .catch(() => setLooks(null));
  }, [tab, authorized]);
  return looks;
}

function App() {
  const tab = useActiveTab();
  const { state, policy } = useSettingsState();
  const status = useTabStatus(tab?.id);
  const [hasPermission, setHasPermission] = useState<boolean | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const origin = tab?.origin ?? null;
  const authorized = !!(state && origin && authorizedOrigins(state, policy).includes(origin));
  const looksLikeProtect = useLooksLikeProtect(tab, authorized);

  useEffect(() => {
    if (!origin) return;
    void browser.permissions.contains({ origins: [originToPattern(origin)] }).then(setHasPermission);
  }, [origin, state]);

  const settings = state ? resolveSettings(state, policy, origin) : null;
  const locked = new Set(policy.locked);

  const enableSite = useCallback(async () => {
    if (!origin) return;
    // Firefox closes this popup while the permission prompt is open, which
    // ends this function before it can save anything, so tell the background
    // first; it finishes authorizing the site when the permission is granted.
    // Not awaited: permissions.request must run directly from the click handler.
    void browser.runtime.sendMessage({ type: 'note-pending-authorization', origin }).catch(() => {});
    const granted = await browser.permissions.request({ origins: [originToPattern(origin)] });
    if (!granted) {
      setMessage('Permission was not granted.');
      return;
    }
    await updateState((s) => {
      s.sites[origin] = { authorized: true, overrides: s.sites[origin]?.overrides ?? {} };
    });
    await browser.runtime.sendMessage({ type: 'sync-registrations' });
    setHasPermission(true);
    setMessage('Enabled. Reload the page to start bridging.');
  }, [origin]);

  const setGlobal = (patch: Record<string, unknown>) =>
    void updateState((s) => {
      s.global = { ...s.global, ...patch };
    });
  const setSite = (patch: Record<string, unknown>) =>
    origin &&
    void updateState((s) => {
      const e = s.sites[origin] ?? { authorized: false, overrides: {} };
      e.overrides = { ...e.overrides, ...patch };
      s.sites[origin] = e;
    });

  const streams = status?.streams ?? [];
  const live = streams.filter((s) => !s.failed);
  let pill: [string, string] = ['Inactive', ''];
  if (settings && !settings.enabled) pill = ['Disabled', 'warn'];
  else if (streams.some((s) => s.failed)) pill = ['Error', 'bad'];
  else if (live.length) pill = [`Bridging ${live.length}`, 'ok'];
  else if (status?.active) pill = ['Ready', 'ok'];
  else if (authorized && hasPermission) pill = ['Waiting for Protect', ''];

  const restricted = policy.restrictToAllowedOrigins;

  return (
    <div style={{ width: 380, padding: 12 }} className="stack">
      <div className="row between">
        <strong style={{ fontSize: 15 }}>Protect Video Bridge</strong>
        <span className={`pill ${pill[1]}`}>{pill[0]}</span>
      </div>

      <div className="card stack">
        <div className="row between">
          <span className="muted">Site</span>
          <code title={origin ?? ''}>{origin ?? 'not a web page'}</code>
        </div>
        {status && (
          <div className="row between">
            <span className="muted">UniFi Protect</span>
            <span>
              {status.detection.isProtect ? `detected (${status.detection.access})` : 'not detected'}
              {status.detection.version ? ` · v${status.detection.version}` : ''}
            </span>
          </div>
        )}
        {origin && (!authorized || hasPermission === false) && (
          <div className="stack">
            <p className="small">
              {looksLikeProtect ? 'This looks like a UniFi Protect page. ' : ''}
              The extension only runs on sites you authorize.
            </p>
            <button className="primary" onClick={enableSite} disabled={restricted && !authorized}>
              Enable on {new URL(origin).host}
            </button>
            {restricted && !authorized && <p className="small muted">Your administrator restricts which sites can be enabled.</p>}
          </div>
        )}
        {message && <p className="small">{message}</p>}
        {status?.protectErrorSeen && (
          <p className="small" style={{ color: 'var(--warn)' }}>
            Protect still showed an Enhanced Encoding error on this page. See diagnostics.
          </p>
        )}
      </div>

      {streams.length > 0 && (
        <div className="card">
          <table>
            <thead>
              <tr>
                <th>Stream</th>
                <th>Engine</th>
                <th>FPS</th>
                <th>Dropped</th>
              </tr>
            </thead>
            <tbody>
              {streams.map((s) => (
                <tr key={s.key}>
                  <td>
                    <div className={`pill ${stateClass(s.failed ? 'failed' : s.engine?.state)}`}>
                      {s.failed ? 'failed' : s.engine?.state ?? 'starting'}
                    </div>
                    <div className="small muted">
                      {s.engine?.inputCodec || 'HEVC'} → H.264
                      {s.video?.width ? ` · ${s.video.width}×${s.video.height}` : ''}
                    </div>
                    {s.failed && <div className="small" style={{ color: 'var(--bad)' }}>{s.failed}</div>}
                  </td>
                  <td className="small">{decoderLabel(s.engine)}</td>
                  <td>{fmt(s.engine?.fps, 0)}</td>
                  <td>
                    {s.video ? s.video.droppedFrames : '—'}
                    <div className="small muted">of {s.video?.totalFrames ?? 0}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {settings && (
        <div className="card">
          <label className="toggle">
            <span className={locked.has('enabled') ? 'locked' : ''}>Extension enabled</span>
            <input type="checkbox" checked={settings.enabled} disabled={locked.has('enabled')} onChange={(e) => setGlobal({ enabled: e.target.checked })} />
          </label>
          <label className="toggle">
            <span className={locked.has('preferHardware') ? 'locked' : ''}>Prefer hardware acceleration</span>
            <input
              type="checkbox"
              checked={settings.preferHardware}
              disabled={locked.has('preferHardware')}
              onChange={(e) => setGlobal({ preferHardware: e.target.checked })}
            />
          </label>
          <label className="toggle">
            <span className={locked.has('performanceProfile') ? 'locked' : ''}>Performance mode{authorized ? ' (this site)' : ''}</span>
            <select
              value={settings.performanceProfile}
              disabled={locked.has('performanceProfile')}
              onChange={(e) =>
                authorized ? setSite({ performanceProfile: e.target.value as PerformanceProfile }) : setGlobal({ performanceProfile: e.target.value })
              }
            >
              {Object.entries(PROFILE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      <div className="row">
        <button onClick={() => void browser.tabs.create({ url: browser.runtime.getURL(`/diagnostics.html#tab=${tab?.id ?? ''}`) })}>Diagnostics</button>
        <button onClick={() => void browser.runtime.openOptionsPage()}>Settings</button>
      </div>
      <Disclaimer />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
