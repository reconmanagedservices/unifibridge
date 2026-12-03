import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import type { TranscoderStats } from '../../codecs/transcoding/types';
import { EMPTY_POLICY, type ManagedPolicy, type StoredState } from '../settings';
import { loadPolicy, loadState } from '../storage';

export const DISCLAIMER =
  'Protect Video Bridge is an independent project. It is not affiliated with, endorsed by or supported by Ubiquiti Inc. UniFi and UniFi Protect are trademarks of Ubiquiti Inc. All video is processed locally on this computer.';

export function Disclaimer() {
  return <p className="disclaimer">{DISCLAIMER}</p>;
}

/** Live view of stored settings + managed policy. */
export function useSettingsState() {
  const [state, setState] = useState<StoredState | null>(null);
  const [policy, setPolicy] = useState<ManagedPolicy>(EMPTY_POLICY);
  useEffect(() => {
    const load = () => {
      void loadState().then(setState);
      void loadPolicy().then(setPolicy);
    };
    load();
    const l = (_c: unknown, area: string) => (area === 'local' || area === 'managed') && load();
    browser.storage.onChanged.addListener(l);
    return () => browser.storage.onChanged.removeListener(l);
  }, []);
  return { state, policy };
}

export function decoderLabel(s: Pick<TranscoderStats, 'decoder' | 'decoderHardware'> | null | undefined): string {
  if (!s) return '—';
  if (s.decoder === 'webcodecs') return s.decoderHardware === true ? 'WebCodecs (hardware)' : 'WebCodecs';
  if (s.decoder === 'hevcjs') return 'WASM software (hevc.js)';
  if (s.decoder === 'wasm') return 'WASM software (libde265)';
  return '—';
}

export function stateClass(state: string | undefined): string {
  switch (state) {
    case 'active':
    case 'passthrough':
      return 'ok';
    case 'suspended':
    case 'waiting-for-slot':
    case 'idle':
      return 'warn';
    case 'failed':
      return 'bad';
    default:
      return '';
  }
}

export function fmt(n: number | null | undefined, digits = 0): string {
  return n === null || n === undefined || Number.isNaN(n) ? '—' : n.toFixed(digits);
}
