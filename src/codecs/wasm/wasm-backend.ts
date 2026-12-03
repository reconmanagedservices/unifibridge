// Software HEVC decoding backend (libde265 compiled to WASM).

import type { Sample, TrackInfo } from '../../media/demuxing/mp4-demuxer';
import { splitLengthPrefixed } from '../../media/demuxing/mp4-demuxer';
import type { DecodedPicture, VideoDecoderBackend } from '../transcoding/types';
import { Libde265Decoder, type YuvPicture, wasmSimdSupported } from './libde265-decoder';

let modulePromise: Promise<WebAssembly.Module> | undefined;
let moduleUrlBase = '';

/** Where to load libde265*.wasm from (extension URL or test server). */
export function setWasmBaseUrl(base: string): void {
  moduleUrlBase = base.endsWith('/') ? base : base + '/';
  modulePromise = undefined;
}

export function preloadWasmModule(module: WebAssembly.Module): void {
  modulePromise = Promise.resolve(module);
}

export function wasmVariant(): 'simd' | 'baseline' {
  return wasmSimdSupported() ? 'simd' : 'baseline';
}

export function loadWasmModule(): Promise<WebAssembly.Module> {
  if (!modulePromise) {
    const file = wasmVariant() === 'simd' ? 'libde265-simd.wasm' : 'libde265.wasm';
    const url = moduleUrlBase + file;
    modulePromise = (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`failed to load ${file}: HTTP ${res.status}`);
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

class WasmPicture implements DecodedPicture {
  constructor(private pic: YuvPicture) {}
  get ptsTicks() {
    return this.pic.pts;
  }
  get width() {
    return this.pic.width;
  }
  get height() {
    return this.pic.height;
  }
  toVideoFrame(timestampUs: number): VideoFrame {
    return new VideoFrame(this.pic.data, {
      format: 'I420',
      codedWidth: this.pic.width,
      codedHeight: this.pic.height,
      timestamp: timestampUs,
      layout: this.pic.layout,
      colorSpace: {
        primaries: 'bt709',
        transfer: 'bt709',
        matrix: 'bt709',
        fullRange: this.pic.fullRange,
      },
    });
  }
  /** Direct access for renderers / tests that do not need a VideoFrame. */
  get yuv(): YuvPicture {
    return this.pic;
  }
  close() {
    // Plain JS memory; nothing to release.
  }
}

export class WasmHevcBackend implements VideoDecoderBackend {
  readonly kind = 'wasm' as const;
  readonly hardwareAccelerated = false;
  private paramSetsPushed = false;

  private constructor(
    private dec: Libde265Decoder,
    private track: TrackInfo,
  ) {}

  static async create(track: TrackInfo): Promise<WasmHevcBackend> {
    if (!track.hevc) throw new Error('track has no hvcC configuration');
    const mod = await loadWasmModule();
    return new WasmHevcBackend(await Libde265Decoder.create(mod), track);
  }

  private pushParamSets() {
    if (this.paramSetsPushed) return;
    this.dec.pushNals(this.track.hevc!.parameterSets);
    this.paramSetsPushed = true;
  }

  async decode(samples: readonly Sample[], lowLatency: boolean): Promise<DecodedPicture[]> {
    this.pushParamSets();
    const out: DecodedPicture[] = [];
    const ls = this.track.hevc!.lengthSize;
    for (const s of samples) {
      this.dec.pushAccessUnit(splitLengthPrefixed(s.data, ls), s.pts, lowLatency);
      for (const p of this.dec.decode()) out.push(new WasmPicture(p));
    }
    return out;
  }

  async flush(): Promise<DecodedPicture[]> {
    const pics = this.dec.flush().map((p) => new WasmPicture(p));
    // libde265 accepts new input after a flush only once reset.
    this.dec.reset();
    this.paramSetsPushed = false;
    return pics;
  }

  async reset(): Promise<void> {
    this.dec.reset();
    this.paramSetsPushed = false;
  }

  close(): void {
    this.dec.close();
  }
}
