import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { browser } from 'wxt/browser';
import '../../shared/ui/theme.css';
import { Disclaimer, useSettingsState } from '../../shared/ui/common';
import {
  DEFAULT_SETTINGS,
  type ManagedPolicy,
  type MaxResolution,
  PROFILE_DESCRIPTIONS,
  PROFILE_LABELS,
  type PerformanceProfile,
  type Settings,
  type StoredState,
  normalizeOrigin,
  originToPattern,
  resolveSettings,
  sanitizeSettings,
} from '../../shared/settings';
import { saveState, updateState } from '../../shared/storage';

type BoolKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

const TOGGLES: { key: BoolKey; label: string; help: string }[] = [
  { key: 'enabled', label: 'Enable extension', help: 'Master switch for all sites.' },
  { key: 'autoDetect', label: 'Automatic detection', help: 'On authorized sites, only activate on pages that look like UniFi Protect.' },
  { key: 'preferHardware', label: 'Prefer hardware acceleration', help: 'Use native (GPU) decoding and encoding when the browser verifiably supports it.' },
  { key: 'softwareFallback', label: 'Software fallback', help: 'Decode with the bundled WASM HEVC decoder when native decoding is unavailable.' },
  {
    key: 'correctCapabilityChecks',
    label: 'Correct capability checks',
    help: 'Tell the page HEVC is playable when the bridge can play it (fixes false "browser does not support Enhanced Encoding" decisions).',
  },
  { key: 'progressiveRescue', label: 'Play HEVC files and exports', help: 'Bridge HEVC MP4 files that fail to play natively (exports, compatibility probes).' },
  { key: 'backgroundPlayback', label: 'Background playback', help: 'Keep decoding cameras that are scrolled out of view or in background tabs (Custom profile).' },
  { key: 'debugLogging', label: 'Debug logging', help: 'Verbose logs in the page console and diagnostics.' },
  {
    key: 'experimentalWebRtc',
    label: 'Experimental: WebRTC H.265 (testing only)',
    help: 'Tell Protect this browser can receive H.265 over WebRTC, to see how newer Protect versions negotiate live view. Video arriving this way is not decoded yet, so expect a black tile instead of an error. Diagnostics log the details.',
  },
];

function SettingsForm({
  values,
  onChange,
  locked,
  scope,
}: {
  values: Settings;
  onChange: (patch: Partial<Settings>) => void;
  locked: Set<keyof Settings>;
  scope: 'global' | 'site';
}) {
  const custom = values.performanceProfile === 'custom';
  return (
    <div className="stack">
      {TOGGLES.filter((t) => scope === 'global' || !['debugLogging'].includes(t.key)).map((t) => (
        <label key={t.key} className="toggle" title={t.help}>
          <span>
            <span className={locked.has(t.key) ? 'locked' : ''}>{t.label}</span>
            <div className="small muted">{t.help}</div>
          </span>
          <input type="checkbox" checked={values[t.key]} disabled={locked.has(t.key)} onChange={(e) => onChange({ [t.key]: e.target.checked })} />
        </label>
      ))}
      <label className="toggle">
        <span>
          <span className={locked.has('performanceProfile') ? 'locked' : ''}>Performance profile</span>
          <div className="small muted">{PROFILE_DESCRIPTIONS[values.performanceProfile]}</div>
        </span>
        <select
          value={values.performanceProfile}
          disabled={locked.has('performanceProfile')}
          onChange={(e) => onChange({ performanceProfile: e.target.value as PerformanceProfile })}
        >
          {Object.entries(PROFILE_LABELS).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      <fieldset disabled={!custom} style={{ border: 0, padding: 0, margin: 0, opacity: custom ? 1 : 0.6 }}>
        <label className="toggle">
          <span className={locked.has('maxResolution') ? 'locked' : ''}>Maximum resolution</span>
          <select value={values.maxResolution} disabled={locked.has('maxResolution')} onChange={(e) => onChange({ maxResolution: e.target.value as MaxResolution })}>
            {['automatic', '2160p', '1440p', '1080p', '720p', '480p'].map((r) => (
              <option key={r} value={r}>
                {r === 'automatic' ? 'Automatic (original)' : r}
              </option>
            ))}
          </select>
        </label>
        <label className="toggle">
          <span className={locked.has('maxConcurrentDecoders') ? 'locked' : ''}>Maximum concurrent software decoders (0 = automatic)</span>
          <input
            type="number"
            min={0}
            max={64}
            style={{ width: 80 }}
            value={values.maxConcurrentDecoders}
            disabled={locked.has('maxConcurrentDecoders')}
            onChange={(e) => onChange({ maxConcurrentDecoders: Math.max(0, Math.min(64, Number(e.target.value) || 0)) })}
          />
        </label>
        <label className="toggle">
          <span className={locked.has('bitrateScale') ? 'locked' : ''}>Re-encode quality (bitrate ×)</span>
          <select value={values.bitrateScale} disabled={locked.has('bitrateScale')} onChange={(e) => onChange({ bitrateScale: Number(e.target.value) })}>
            {[0.5, 0.75, 1, 1.5, 2, 3].map((b) => (
              <option key={b} value={b}>
                {b}×
              </option>
            ))}
          </select>
        </label>
      </fieldset>
    </div>
  );
}

function Sites({ state, policy }: { state: StoredState; policy: ManagedPolicy }) {
  const [input, setInput] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const locked = new Set(policy.locked);
  const userSites = Object.entries(state.sites).filter(([, e]) => e.authorized);

  const add = async () => {
    const origin = normalizeOrigin(input.trim());
    if (!origin) {
      setMsg('Enter an address such as https://192.168.1.1 or https://nvr.example.com');
      return;
    }
    const ok = await browser.permissions.request({ origins: [originToPattern(origin)] });
    if (!ok) {
      setMsg('Permission was not granted.');
      return;
    }
    await updateState((s) => {
      s.sites[origin] = { authorized: true, overrides: s.sites[origin]?.overrides ?? {} };
    });
    await browser.runtime.sendMessage({ type: 'sync-registrations' });
    setInput('');
    setMsg(`Authorized ${origin}. Reload any open Protect tabs on it.`);
  };

  const remove = async (origin: string) => {
    await updateState((s) => {
      delete s.sites[origin];
    });
    // Only drop the host permission when no other authorized origin needs it.
    const pattern = originToPattern(origin);
    const stillNeeded = Object.keys(state.sites).some((o) => o !== origin && originToPattern(o) === pattern);
    if (!stillNeeded && origin !== 'https://unifi.ui.com') await browser.permissions.remove({ origins: [pattern] }).catch(() => {});
    await browser.runtime.sendMessage({ type: 'sync-registrations' });
  };

  return (
    <div className="stack">
      {policy.allowedOrigins.length > 0 && (
        <p className="small">
          Managed by your administrator: {policy.allowedOrigins.map((o) => <code key={o}>{o} </code>)}
        </p>
      )}
      <table>
        <thead>
          <tr>
            <th>Site</th>
            <th>Profile</th>
            <th>Enabled</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {['https://unifi.ui.com', ...userSites.map(([o]) => o).filter((o) => o !== 'https://unifi.ui.com')].map((o) => {
            const eff = resolveSettings(state, policy, o);
            return (
              <tr key={o}>
                <td>
                  <code>{o}</code>
                </td>
                <td>{PROFILE_LABELS[eff.performanceProfile]}</td>
                <td>{eff.enabled ? 'yes' : 'no'}</td>
                <td className="row">
                  <button onClick={() => setOpen(open === o ? null : o)}>{open === o ? 'Close' : 'Overrides'}</button>
                  {o !== 'https://unifi.ui.com' && <button onClick={() => void remove(o)}>Remove</button>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {open && (
        <div className="card">
          <h3>Overrides for {open}</h3>
          <p className="small muted">Values set here apply only to this site and win over the global settings.</p>
          <SettingsForm
            scope="site"
            values={resolveSettings(state, policy, open)}
            locked={locked}
            onChange={(patch) =>
              void updateState((s) => {
                const e = s.sites[open] ?? { authorized: open === 'https://unifi.ui.com', overrides: {} };
                e.overrides = { ...e.overrides, ...patch };
                s.sites[open] = e;
              })
            }
          />
          <button
            style={{ marginTop: 8 }}
            onClick={() =>
              void updateState((s) => {
                if (s.sites[open]) s.sites[open]!.overrides = {};
              })
            }
          >
            Reset to global settings
          </button>
        </div>
      )}
      {!policy.restrictToAllowedOrigins && (
        <div className="row wrap">
          <input type="text" placeholder="https://192.168.1.1 or https://nvr.example.com" value={input} onChange={(e) => setInput(e.target.value)} style={{ flex: 1, minWidth: 260 }} />
          <button className="primary" onClick={() => void add()}>
            Authorize site
          </button>
        </div>
      )}
      {msg && <p className="small">{msg}</p>}
    </div>
  );
}

function App() {
  const { state, policy } = useSettingsState();
  const [importMsg, setImportMsg] = useState<string | null>(null);
  if (!state) return null;
  const globalValues = resolveSettings(state, policy, null);
  const locked = new Set(policy.locked);

  const exportSettings = () => {
    const blob = new Blob([JSON.stringify({ format: 'protect-video-bridge-settings', version: 1, ...state }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'protect-video-bridge-settings.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const importSettings = async (file: File) => {
    try {
      const raw = JSON.parse(await file.text());
      if (raw?.format !== 'protect-video-bridge-settings') throw new Error('not a settings export');
      const sites: StoredState['sites'] = {};
      for (const [o, e] of Object.entries(raw.sites ?? {})) {
        const n = normalizeOrigin(o);
        if (n) sites[n] = { authorized: false, overrides: sanitizeSettings((e as { overrides?: unknown })?.overrides) };
      }
      await saveState({ global: sanitizeSettings(raw.global), sites: { ...state.sites, ...sites } });
      setImportMsg('Imported. Imported sites keep their overrides but must be authorized again on this computer.');
    } catch (e) {
      setImportMsg(`Import failed: ${(e as Error).message}`);
    }
  };

  return (
    <div className="page">
      <h1>Protect Video Bridge</h1>
      <p className="muted">Local HEVC (H.265) playback for UniFi Protect in browsers without native support.</p>
      {(policy.locked.length > 0 || policy.allowedOrigins.length > 0) && (
        <p className="card small">Some settings are managed by your organization. Locked settings are marked 🔒.</p>
      )}

      <h2>Global settings</h2>
      <div className="card">
        <SettingsForm
          scope="global"
          values={globalValues}
          locked={locked}
          onChange={(patch) =>
            void updateState((s) => {
              s.global = { ...s.global, ...patch };
            })
          }
        />
        <button
          style={{ marginTop: 8 }}
          onClick={() =>
            void updateState((s) => {
              s.global = {};
            })
          }
        >
          Restore defaults
        </button>
        <p className="small muted">
          Defaults: {Object.entries(DEFAULT_SETTINGS).filter(([, v]) => typeof v === 'boolean').map(([k, v]) => `${k} ${v ? 'on' : 'off'}`).join(', ')}.
        </p>
      </div>

      <h2>Sites</h2>
      <p className="small muted">
        The extension is inactive everywhere except these sites. Add your console&apos;s local address (IP or hostname) or custom domain.
      </p>
      <div className="card">
        <Sites state={state} policy={policy} />
      </div>

      <h2>Portable settings</h2>
      <div className="row wrap">
        <button onClick={exportSettings}>Export settings</button>
        <label className="row">
          <span>Import:</span>
          <input type="file" accept="application/json" onChange={(e) => e.target.files?.[0] && void importSettings(e.target.files[0])} />
        </label>
      </div>
      {importMsg && <p className="small">{importMsg}</p>}
      <p>
        <a href={browser.runtime.getURL('/diagnostics.html')}>Open diagnostics and compatibility test</a>
      </p>
      <Disclaimer />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
