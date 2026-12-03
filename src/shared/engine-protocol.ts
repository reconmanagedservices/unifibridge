// Message protocol between the page-side MSE bridge and the decoding engine
// (a dedicated worker, normally hosted in an extension-origin frame).
// Every inbound message is validated before use: the page is a different
// security principal from the extension.

import type { TranscoderStats } from '../codecs/transcoding/types';
import type { CapabilityReport } from '../codecs/detection/capabilities';

export interface EnginePrefs {
  preferHardware: boolean;
  softwareFallback: boolean;
  maxSoftwareDecoders: number;
  /** Optional H.264 bitrate scale factor (0.25..4). */
  bitrateScale: number;
  /** Cap output height (0 = original resolution). */
  maxHeight: number;
}

export type EngineRequest =
  | { t: 'open'; id: number; mime: string; prefs: EnginePrefs }
  | { t: 'append'; id: number; seq: number; data: ArrayBuffer }
  | { t: 'flush'; id: number; seq: number }
  | { t: 'abort'; id: number }
  | { t: 'discontinuity'; id: number }
  | { t: 'suspend'; id: number; suspended: boolean }
  | { t: 'close'; id: number }
  | { t: 'probe'; seq: number; sampleUrl?: string }
  | { t: 'stats'; seq: number };

export type EngineResponse =
  | { t: 'ready'; version: string }
  | { t: 'appended'; id: number; seq: number; out: ArrayBuffer[] }
  | { t: 'flushed'; id: number; seq: number; out: ArrayBuffer[] }
  | { t: 'error'; id: number; seq: number; message: string; fatal: boolean }
  | { t: 'probe-result'; seq: number; report: CapabilityReport }
  | { t: 'stats-result'; seq: number; streams: { id: number; stats: TranscoderStats }[] };

const isInt = (v: unknown, min = 0, max = 2 ** 31): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const MAX_APPEND_BYTES = 64 * 1024 * 1024;
export const SAMPLE_URL_RE = /^(chrome|moz|ms-browser)-extension:\/\/[a-zA-Z0-9-]+\/samples\/[\w-]+\.mp4$/;

export function validatePrefs(v: unknown): EnginePrefs | null {
  if (!isObj(v)) return null;
  const { preferHardware, softwareFallback, maxSoftwareDecoders, bitrateScale, maxHeight } = v;
  if (!isBool(preferHardware) || !isBool(softwareFallback) || !isInt(maxSoftwareDecoders, 0, 64)) return null;
  if (typeof bitrateScale !== 'number' || !(bitrateScale >= 0.25 && bitrateScale <= 4)) return null;
  if (!isInt(maxHeight, 0, 4320)) return null;
  return { preferHardware, softwareFallback, maxSoftwareDecoders, bitrateScale, maxHeight };
}

export function validateRequest(v: unknown): EngineRequest | null {
  if (!isObj(v) || typeof v.t !== 'string') return null;
  switch (v.t) {
    case 'open': {
      const prefs = validatePrefs(v.prefs);
      if (!isInt(v.id, 1) || typeof v.mime !== 'string' || v.mime.length > 512 || !prefs) return null;
      return { t: 'open', id: v.id, mime: v.mime, prefs };
    }
    case 'append':
      if (!isInt(v.id, 1) || !isInt(v.seq) || !(v.data instanceof ArrayBuffer)) return null;
      if (v.data.byteLength > MAX_APPEND_BYTES) return null;
      return { t: 'append', id: v.id, seq: v.seq, data: v.data };
    case 'flush':
      if (!isInt(v.id, 1) || !isInt(v.seq)) return null;
      return { t: 'flush', id: v.id, seq: v.seq };
    case 'abort':
    case 'discontinuity':
    case 'close':
      if (!isInt(v.id, 1)) return null;
      return { t: v.t, id: v.id };
    case 'suspend':
      if (!isInt(v.id, 1) || !isBool(v.suspended)) return null;
      return { t: 'suspend', id: v.id, suspended: v.suspended };
    case 'probe':
      if (!isInt(v.seq)) return null;
      // Only the extension's own bundled samples: the engine must never be a
      // way to make requests to arbitrary URLs.
      if (v.sampleUrl !== undefined && (typeof v.sampleUrl !== 'string' || !SAMPLE_URL_RE.test(v.sampleUrl))) return null;
      return { t: 'probe', seq: v.seq, sampleUrl: v.sampleUrl as string | undefined };
    case 'stats':
      if (!isInt(v.seq)) return null;
      return { t: 'stats', seq: v.seq };
    default:
      return null;
  }
}

export function validateResponse(v: unknown): EngineResponse | null {
  if (!isObj(v) || typeof v.t !== 'string') return null;
  switch (v.t) {
    case 'ready':
      return typeof v.version === 'string' ? (v as EngineResponse) : null;
    case 'appended':
    case 'flushed':
      if (!isInt(v.id, 1) || !isInt(v.seq) || !Array.isArray(v.out)) return null;
      if (!v.out.every((b) => b instanceof ArrayBuffer)) return null;
      return v as EngineResponse;
    case 'error':
      if (!isInt(v.id) || !isInt(v.seq) || typeof v.message !== 'string' || !isBool(v.fatal)) return null;
      return v as EngineResponse;
    case 'probe-result':
      return isInt(v.seq) && isObj(v.report) ? (v as EngineResponse) : null;
    case 'stats-result':
      return isInt(v.seq) && Array.isArray(v.streams) ? (v as EngineResponse) : null;
    default:
      return null;
  }
}
