// Codec capability detection. Reported support is collected from every API
// the browser offers, but "verified" results come only from actually
// decoding (and re-encoding) bundled sample footage.

import { Transcoder } from '../transcoding/transcoder';
import { defaultDecoderFactory } from '../transcoding/decoder-factory';
import type { DecoderKind } from '../transcoding/types';
import { WebCodecsAvcEncoder, findAvcEncoderConfig } from '../webcodecs/avc-encoder';
import { wasmSimdSupported } from '../wasm/libde265-decoder';

export const HEVC_TEST_TYPES = {
  'HEVC Main (hvc1)': 'video/mp4; codecs="hvc1.1.6.L120.90"',
  'HEVC Main (hev1)': 'video/mp4; codecs="hev1.1.6.L120.90"',
  'HEVC Main 10': 'video/mp4; codecs="hvc1.2.4.L120.90"',
  'H.264 High': 'video/mp4; codecs="avc1.640028"',
  AV1: 'video/mp4; codecs="av01.0.08M.08"',
} as const;

export interface CapabilityReport {
  at: number;
  userAgent: string;
  hardwareConcurrency: number;
  /** MSE isTypeSupported as reported by the browser (unpatched). */
  mse: Record<string, boolean | null>;
  /** WebCodecs VideoDecoder.isConfigSupported for HEVC Main. */
  webCodecsHevc: { hardware: boolean | null; any: boolean | null };
  /** Whether a real WebCodecs HEVC decode of sample frames succeeded. */
  webCodecsHevcVerified: boolean | null;
  h264Encoder: { codec: string; hardware: boolean } | null;
  wasm: { available: boolean; simd: boolean };
  /** Result of the end-to-end bridge test on bundled footage. */
  bridgeTest: {
    ok: boolean;
    decoder: string;
    framesDecoded: number;
    framesEncoded: number;
    ms: number;
    error: string | null;
  } | null;
}

export type NativeIsTypeSupported = (type: string) => boolean;

/**
 * The probe runs in a worker, and some browsers (Firefox) have no MediaSource
 * in workers. Call this from an extension page (never patched by the bridge)
 * to fill in the MSE answers the worker could not get.
 */
export function withWindowMse(report: CapabilityReport): CapabilityReport {
  if (typeof MediaSource === 'undefined') return report;
  const mse = { ...report.mse };
  for (const [k, t] of Object.entries(HEVC_TEST_TYPES)) {
    if (mse[k] !== null && mse[k] !== undefined) continue;
    try {
      mse[k] = MediaSource.isTypeSupported(t);
    } catch {
      mse[k] = null;
    }
  }
  return { ...report, mse };
}

export async function probeCapabilities(opts: {
  nativeIsTypeSupported?: NativeIsTypeSupported;
  sampleBytes?: Uint8Array;
  preferHardware?: boolean;
}): Promise<CapabilityReport> {
  const mse: Record<string, boolean | null> = {};
  const its =
    opts.nativeIsTypeSupported ??
    (typeof MediaSource !== 'undefined' ? MediaSource.isTypeSupported.bind(MediaSource) : undefined);
  for (const [k, t] of Object.entries(HEVC_TEST_TYPES)) {
    try {
      mse[k] = its ? its(t) : null;
    } catch {
      mse[k] = null;
    }
  }

  const webCodecsHevc: CapabilityReport['webCodecsHevc'] = { hardware: null, any: null };
  if (typeof VideoDecoder !== 'undefined') {
    for (const [key, hw] of [
      ['hardware', 'prefer-hardware'],
      ['any', 'no-preference'],
    ] as const) {
      try {
        webCodecsHevc[key] = (await VideoDecoder.isConfigSupported({ codec: 'hvc1.1.6.L120.90', hardwareAcceleration: hw })).supported ?? false;
      } catch {
        webCodecsHevc[key] = false;
      }
    }
  }

  let h264Encoder: CapabilityReport['h264Encoder'] = null;
  for (const hw of [true, false]) {
    const cfg = await findAvcEncoderConfig(1280, 720, 30, hw);
    if (cfg) {
      h264Encoder = { codec: cfg.codec, hardware: cfg.hardwareAcceleration === 'prefer-hardware' };
      break;
    }
  }

  const report: CapabilityReport = {
    at: Date.now(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    hardwareConcurrency: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency ?? 0 : 0,
    mse,
    webCodecsHevc,
    webCodecsHevcVerified: null,
    h264Encoder,
    wasm: { available: typeof WebAssembly === 'object', simd: wasmSimdSupported() },
    bridgeTest: null,
  };

  if (opts.sampleBytes && h264Encoder) {
    // Verify the WebCodecs HEVC path separately so a false-positive
    // isConfigSupported never selects a decoder that produces no frames.
    if (webCodecsHevc.any) {
      const r = await runBridgeTest(opts.sampleBytes, true, ['hevcjs', 'wasm']);
      report.webCodecsHevcVerified = r.ok && r.decoder === 'webcodecs';
    } else {
      report.webCodecsHevcVerified = false;
    }
    report.bridgeTest = await runBridgeTest(
      opts.sampleBytes,
      opts.preferHardware ?? true,
      report.webCodecsHevcVerified ? [] : ['webcodecs'],
    );
  }
  return report;
}

/** Transcode a sample end-to-end and count real decoded/encoded frames. */
export async function runBridgeTest(
  sample: Uint8Array,
  preferHardware: boolean,
  exclude: DecoderKind[],
): Promise<NonNullable<CapabilityReport['bridgeTest']>> {
  const t0 = performance.now();
  const tx = new Transcoder({
    decoderFactory: (track, o) => defaultDecoderFactory(track, { ...o, exclude: [...o.exclude, ...exclude] }),
    encoderFactory: WebCodecsAvcEncoder.create,
    preferHardware,
  });
  try {
    await tx.append(sample.slice());
    await tx.flush();
    const s = tx.stats;
    const ok = s.framesDecoded > 0 && s.framesEncoded > 0 && s.errors === 0;
    return {
      ok,
      decoder: s.decoder,
      framesDecoded: s.framesDecoded,
      framesEncoded: s.framesEncoded,
      ms: Math.round(performance.now() - t0),
      error: ok ? null : s.lastError ?? 'no frames produced',
    };
  } catch (e) {
    return {
      ok: false,
      decoder: tx.stats.decoder,
      framesDecoded: tx.stats.framesDecoded,
      framesEncoded: tx.stats.framesEncoded,
      ms: Math.round(performance.now() - t0),
      error: (e as Error).message,
    };
  } finally {
    tx.close();
  }
}
