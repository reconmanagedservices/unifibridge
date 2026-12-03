// Software HEVC decoding backend using hevc.js (@hevcjs/core, MIT): an
// independent, spec-conformant HEVC decoder compiled to WASM. Measured about
// 2x faster than our libde265 build at 1080p (docs/benchmarks.md), so it is
// the preferred software decoder; libde265 remains as a fallback.

import { HEVCDecoder, type HEVCFrame } from '@hevcjs/core/decoder';
// Emscripten glue (UMD), aliased in wxt/vitest config: the package does not export it.
import hevcModuleFactory from 'hevcjs-glue';
import type { Sample, TrackInfo } from '../../media/demuxing/mp4-demuxer';
import { splitLengthPrefixed } from '../../media/demuxing/mp4-demuxer';
import type { DecodedPicture, VideoDecoderBackend } from '../transcoding/types';
import type { YuvPicture } from './libde265-decoder';

type Factory = (opts: Record<string, unknown>) => Promise<unknown>;

let modulePromise: Promise<WebAssembly.Module> | undefined;
let urlBase = '';

/** Where to load hevcjs.wasm from (extension URL or test server). */
export function setHevcJsBaseUrl(base: string): void {
  urlBase = base.endsWith('/') ? base : base + '/';
  modulePromise = undefined;
}

export function preloadHevcJsModule(module: WebAssembly.Module): void {
  modulePromise = Promise.resolve(module);
}

function loadModule(): Promise<WebAssembly.Module> {
  if (!modulePromise) {
    const url = urlBase + 'hevcjs.wasm';
    modulePromise = (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`failed to load hevcjs.wasm: HTTP ${res.status}`);
      try {
        return await WebAssembly.compileStreaming(res.clone());
      } catch {
        return WebAssembly.compile(await res.arrayBuffer());
      }
    })();
    modulePromise.catch(() => (modulePromise = undefined));
  }
  return modulePromise;
}

/**
 * Create a decoder instance from a precompiled module. We hand the module to
 * Emscripten through `instantiateWasm`, so the glue never fetches anything
 * itself (works under page CSPs for the in-page fallback, and in Node tests).
 */
async function newDecoder(mod: WebAssembly.Module): Promise<HEVCDecoder> {
  const factory = hevcModuleFactory as unknown as Factory;
  const g = globalThis as unknown as { HEVCDecoderModule?: Factory };
  const prev = g.HEVCDecoderModule;
  g.HEVCDecoderModule = (opts) =>
    factory({
      ...opts,
      instantiateWasm(imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
        void WebAssembly.instantiate(mod, imports).then((inst) => done(inst, mod));
        return {};
      },
    });
  try {
    return await HEVCDecoder.create();
  } finally {
    g.HEVCDecoderModule = prev;
  }
}

const START_CODE = new Uint8Array([0, 0, 0, 1]);


function toAnnexB(nals: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const u of nals) n += 4 + u.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const u of nals) {
    out.set(START_CODE, o);
    out.set(u, o + 4);
    o += 4 + u.length;
  }
  return out;
}

/** hevc.js frame (uint16 planes, no stride) → 8-bit I420. */
export function frameToI420(f: HEVCFrame, pts: number): YuvPicture {
  const { width, height } = f;
  const cw = (width + 1) >> 1;
  const ch = (height + 1) >> 1;
  const data = new Uint8Array(width * height + 2 * cw * ch);
  const layout = [
    { offset: 0, stride: width },
    { offset: width * height, stride: cw },
    { offset: width * height + cw * ch, stride: cw },
  ];
  const shift = f.bitDepth - 8;
  const conv = (src: Uint16Array, sw: number, sh: number, dw: number, dh: number, off: number) => {
    if (!src.length || !sw || !sh) {
      data.fill(128, off, off + dw * dh);
      return;
    }
    if (shift === 0 && sw === dw && sh === dh && src.length === dw * dh) {
      data.set(src, off); // element-wise; 8-bit samples fit
      return;
    }
    const sx = Math.max(1, Math.round(sw / dw));
    const sy = Math.max(1, Math.round(sh / dh));
    const round = shift > 0 ? 1 << (shift - 1) : 0;
    for (let y = 0; y < dh; y++) {
      const row = y * sy * sw;
      const o = off + y * dw;
      for (let x = 0; x < dw; x++) {
        const v = src[row + x * sx]!;
        data[o + x] = shift > 0 ? Math.min(255, (v + round) >> shift) : v;
      }
    }
  };
  conv(f.y, width, height, width, height, 0);
  conv(f.cb, f.chromaWidth, f.chromaHeight, cw, ch, layout[1]!.offset);
  conv(f.cr, f.chromaWidth, f.chromaHeight, cw, ch, layout[2]!.offset);
  return { width, height, bitDepth: f.bitDepth, chroma: f.cb.length ? 1 : 0, fullRange: false, pts, data, layout };
}

class HevcJsPicture implements DecodedPicture {
  constructor(readonly yuv: YuvPicture) {}
  get ptsTicks() {
    return this.yuv.pts;
  }
  get width() {
    return this.yuv.width;
  }
  get height() {
    return this.yuv.height;
  }
  toVideoFrame(timestampUs: number): VideoFrame {
    return new VideoFrame(this.yuv.data, {
      format: 'I420',
      codedWidth: this.yuv.width,
      codedHeight: this.yuv.height,
      timestamp: timestampUs,
      layout: this.yuv.layout,
      colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
    });
  }
  close() {}
}

/**
 * hevc.js outputs pictures in display order without timestamps. Within one
 * coded video sequence display order is pts order, so each output picture
 * takes the smallest pending sample pts; pictures that will never be output
 * (reported by takeSuppressedPictures) consume one pending pts each.
 */
export class HevcJsBackend implements VideoDecoderBackend {
  readonly kind = 'hevcjs' as const;
  readonly hardwareAccelerated = false;
  private dec: HEVCDecoder | null;
  private pending: number[] = [];
  private needParams = true;

  private constructor(
    dec: HEVCDecoder,
    private mod: WebAssembly.Module,
    private track: TrackInfo,
  ) {
    this.dec = dec;
  }

  static async create(track: TrackInfo): Promise<HevcJsBackend> {
    if (!track.hevc) throw new Error('track has no hvcC configuration');
    const mod = await loadModule();
    return new HevcJsBackend(await newDecoder(mod), mod, track);
  }

  /** For tests: construct from an already compiled module. */
  static async fromModule(track: TrackInfo, mod: WebAssembly.Module): Promise<HevcJsBackend> {
    return new HevcJsBackend(await newDecoder(mod), mod, track);
  }

  private async decoder(): Promise<HEVCDecoder> {
    if (!this.dec) {
      this.dec = await newDecoder(this.mod);
      this.needParams = true;
    }
    return this.dec;
  }

  private insertPts(pts: number) {
    const a = this.pending;
    let i = a.length;
    while (i > 0 && a[i - 1]! > pts) i--;
    a.splice(i, 0, pts);
  }

  private collect(frames: HEVCFrame[]): DecodedPicture[] {
    const dec = this.dec!;
    for (let n = dec.takeSuppressedPictures().length; n > 0 && this.pending.length > frames.length; n--) this.pending.shift();
    return frames.map((f) => new HevcJsPicture(frameToI420(f, this.pending.shift() ?? 0)));
  }

  async decode(samples: readonly Sample[], lowLatency = false): Promise<DecodedPicture[]> {
    const dec = await this.decoder();
    const ls = this.track.hevc!.lengthSize;
    const out: DecodedPicture[] = [];
    for (const s of samples) {
      const nals = splitLengthPrefixed(s.data, ls);
      if (this.needParams) nals.unshift(...this.track.hevc!.parameterSets);
      dec.feed(toAnnexB(nals));
      this.needParams = false;
      this.insertPts(s.pts);
      // hevc.js's drain() holds the current picture until the next one is
      // decoded (one frame of latency, carried across MSE appends). Without
      // reordering (lowLatency: no composition offsets) every decoded picture
      // is output-ready, and its flush() only bumps pending output: reference
      // pictures stay, so decoding simply continues.
      out.push(...this.collect(lowLatency ? dec.flush() : dec.drain()));
    }
    return out;
  }

  async flush(): Promise<DecodedPicture[]> {
    if (!this.dec) return [];
    const pics = this.collect(this.dec.flush());
    // Start the next segment from a clean decoder (as libde265 needs too).
    this.dec.destroy();
    this.dec = null;
    this.pending = [];
    return pics;
  }

  async reset(): Promise<void> {
    this.dec?.destroy();
    this.dec = null;
    this.pending = [];
  }

  close(): void {
    this.dec?.destroy();
    this.dec = null;
  }
}
