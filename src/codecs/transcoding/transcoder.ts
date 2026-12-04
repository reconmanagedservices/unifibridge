// HEVC fMP4 → H.264 fMP4 stream transcoder.
//
// Input: the exact byte stream a page appends to an MSE SourceBuffer (init
// segment + moof/mdat media segments, arbitrarily chunked).
// Output: an equivalent byte stream whose video track is H.264, with every
// other track (audio) passed through untouched and all presentation
// timestamps preserved in the original track timescale.

import {
  Fmp4StreamParser,
  type InitSegmentInfo,
  NON_SYNC_SAMPLE_FLAGS,
  SYNC_SAMPLE_FLAGS,
  type Sample,
  type TrackInfo,
} from '../../media/demuxing/mp4-demuxer';
import { type OutSample, type OutTrackRun, buildInitSegment, buildMediaSegment } from '../../media/muxing/fmp4-muxer';
import type {
  DecodedPicture,
  DecoderFactory,
  DecoderKind,
  EncodedSample,
  EncoderFactory,
  TranscoderStats,
  VideoDecoderBackend,
  VideoEncoderBackend,
} from './types';
import { emptyStats } from './types';

export interface TranscoderOptions {
  decoderFactory: DecoderFactory;
  encoderFactory: EncoderFactory;
  preferHardware: boolean;
  /** Optional bitrate override for the H.264 re-encode. */
  bitrate?: number;
  /** Cap output height (0/undefined = original). */
  maxHeight?: number;
  /** Max pass-through samples held while waiting for the first init output. */
  maxHeldSamples?: number;
  now?: () => number;
}

interface FrameMeta {
  duration: number;
  sync: boolean;
}

export class Transcoder {
  readonly stats: TranscoderStats = emptyStats();
  private parser = new Fmp4StreamParser();
  private init: InitSegmentInfo | undefined;
  private video: TrackInfo | undefined;
  private passthrough: TrackInfo[] = [];
  private decoder: VideoDecoderBackend | undefined;
  private encoder: VideoEncoderBackend | undefined;
  private emittedConfigVersion = -1;
  private baselineOnly = false;
  private initDirty = true;
  private seq = 1;
  private meta = new Map<number, FrameMeta>();
  private awaitingKey = true;
  private forceKeyNext = true;
  private reordering = false;
  private excluded: DecoderKind[] = [];
  private heldPassthrough: Sample[] = [];
  private preInitBoxes: Uint8Array[] = [];
  private lastVideoPts: number | undefined;
  private suspended = false;
  private passthroughMode = false;
  private openedAt: number;
  private segTimes: number[] = [];
  private now: () => number;

  constructor(private opts: TranscoderOptions) {
    this.now = opts.now ?? (() => performance.now());
    this.openedAt = this.now();
  }

  /** Append bytes exactly as the page gave them to SourceBuffer.appendBuffer. */
  async append(chunk: Uint8Array): Promise<Uint8Array[]> {
    const t0 = this.now();
    this.stats.bytesIn += chunk.length;
    if (this.passthroughMode) {
      this.stats.bytesOut += chunk.length;
      return [chunk];
    }
    const out: Uint8Array[] = [];
    for (const ev of this.parser.push(chunk)) {
      if (ev.type === 'other') {
        // ftyp/styp/sidx etc. Only meaningful to forward in pass-through mode;
        // remember top-level boxes seen before the first init segment.
        if (this.passthroughMode) out.push(ev.raw.slice());
        else if (!this.init && this.preInitBoxes.length < 8) this.preInitBoxes.push(ev.raw.slice());
      } else if (ev.type === 'init') {
        if (this.onInit(ev.info)) {
          out.push(...this.preInitBoxes, ev.raw.slice());
          this.preInitBoxes = [];
        }
      } else if (ev.type === 'fragment') {
        if (this.passthroughMode) {
          out.push(ev.raw.slice());
          continue;
        }
        out.push(...(await this.onFragment(ev.fragment.samples)));
      }
    }
    if (this.passthroughMode && this.parser.pendingBytes()) out.push(this.parser.takePending());
    this.recordSegmentTime(this.now() - t0);
    for (const o of out) this.stats.bytesOut += o.length;
    return out;
  }

  /** End of stream: drain decoder and encoder. */
  async flush(): Promise<Uint8Array[]> {
    if (!this.decoder || this.passthroughMode) return [];
    const pics = await this.decoder.flush();
    this.awaitingKey = true;
    return this.encodeAndMux(pics, [], true);
  }

  /** MSE abort(): drop any partially received box. */
  resetParser(): void {
    this.parser.resetParser();
  }

  /**
   * Discontinuity (seek, remove(), timestampOffset change): reset decoding
   * and wait for the next random access point.
   */
  async discontinuity(): Promise<void> {
    this.parser.resetParser();
    this.meta.clear();
    this.heldPassthrough = [];
    this.lastVideoPts = undefined;
    this.awaitingKey = true;
    this.forceKeyNext = true;
    this.dropEncoder();
    if (this.decoder) await this.decoder.reset();
  }

  /**
   * Some encoders hold a few frames back (see WebCodecsAvcEncoder.collect).
   * After a seek or suspension those frames belong to the old position and
   * must not be appended later under the page's new timeline, so discard
   * them by replacing the encoder.
   */
  /**
   * Switch to a Constrained Baseline encoder (no B-frames) when the
   * browser's encoder reorders output, which this muxer does not support,
   * or keeps holding frames back (adding live latency) and flushing could not
   * release them cheaply. Done at most once per stream.
   */
  private adaptEncoder(): void {
    const o = this.encoder?.observed;
    if (!o || this.baselineOnly || o.profile === 'baseline') return;
    const reorders = o.reordered > 0;
    const lags = o.flushPolicy === 'off' && o.heldFrames >= 3 && this.stats.framesEncoded > 60;
    if (!reorders && !lags) return;
    this.baselineOnly = true;
    this.stats.encoderNote = `switched H.264 encoder to Constrained Baseline (${reorders ? 'reordered output' : `${o.heldFrames} frames held`})`;
    this.dropEncoder();
    this.forceKeyNext = true;
  }

  private dropEncoder(): void {
    if (!this.encoder) return;
    this.encoder.close();
    this.encoder = undefined;
    this.initDirty = true;
  }

  /** Stop decoding (non-visible tile); frees decoder resources. */
  async setSuspended(suspended: boolean): Promise<void> {
    if (suspended === this.suspended) return;
    this.suspended = suspended;
    this.stats.state = suspended ? 'suspended' : this.decoder ? 'active' : 'idle';
    if (suspended) {
      this.decoder?.close();
      this.decoder = undefined;
      this.dropEncoder();
      this.meta.clear();
      this.lastVideoPts = undefined;
    }
    this.awaitingKey = true;
    this.forceKeyNext = true;
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  decoderKind(): DecoderKind | undefined {
    return this.decoder?.kind;
  }

  close(): void {
    this.decoder?.close();
    this.encoder?.close();
    this.decoder = undefined;
    this.encoder = undefined;
  }

  // ------------------------------------------------------------------ internals

  /** Returns true when the stream should be passed through unchanged. */
  private onInit(info: InitSegmentInfo): boolean {
    const video = info.tracks.find((t) => t.kind === 'video' && t.hevc);
    if (!video) {
      // Nothing to bridge (e.g. an H.264 stream): pass through verbatim.
      this.passthroughMode = true;
      this.stats.state = 'passthrough';
      this.stats.inputCodec = info.tracks.find((t) => t.kind === 'video')?.codec ?? '';
      return true;
    }
    const prev = this.video;
    const configChanged = !prev || !sameBytes(prev.configRecord, video.configRecord);
    this.init = info;
    this.video = video;
    this.passthrough = info.tracks.filter((t) => t !== video && t.kind !== 'other');
    this.stats.inputCodec = video.codec;
    this.stats.width = video.width;
    this.stats.height = video.height;
    this.initDirty = true;
    if (configChanged && this.decoder) {
      this.decoder.close();
      this.decoder = undefined;
      this.awaitingKey = true;
    }
    return false;
  }

  private async ensureDecoder(): Promise<VideoDecoderBackend> {
    if (this.decoder) return this.decoder;
    this.decoder = await this.opts.decoderFactory(this.video!, {
      preferHardware: this.opts.preferHardware,
      exclude: this.excluded,
    });
    this.stats.decoder = this.decoder.kind;
    this.stats.decoderHardware = this.decoder.hardwareAccelerated;
    this.stats.state = 'active';
    return this.decoder;
  }

  private async ensureEncoder(pic: DecodedPicture): Promise<VideoEncoderBackend> {
    const { width: w, height: h } = outputSize(pic.width, pic.height, this.opts.maxHeight ?? 0);
    if (this.encoder && this.encoder.width === w && this.encoder.height === h) return this.encoder;
    if (this.encoder) {
      // Resolution change: drain old encoder first is not possible without
      // losing ordering guarantees; start a fresh one with a key frame.
      this.encoder.close();
      this.encoder = undefined;
      this.forceKeyNext = true;
      this.initDirty = true;
    }
    this.encoder = await this.opts.encoderFactory({
      width: pic.width,
      height: pic.height,
      fps: this.stats.fps || 30,
      timescale: this.video!.timescale,
      preferHardware: this.opts.preferHardware,
      bitrate: this.opts.bitrate,
      maxHeight: this.opts.maxHeight,
      baseline: this.baselineOnly,
    });
    this.stats.outputCodec = this.encoder.codec;
    this.stats.encoder = this.encoder.observed ?? null;
    this.stats.encoderHardware = this.encoder.hardwareAccelerated;
    return this.encoder;
  }

  private async onFragment(samples: Sample[]): Promise<Uint8Array[]> {
    const video = this.video!;
    const vSamples: Sample[] = [];
    const pSamples: Sample[] = [];
    for (const s of samples) (s.trackId === video.id ? vSamples : pSamples).push(s);
    this.stats.framesIn += vSamples.length;
    this.updateFps(vSamples);

    let toDecode = vSamples;
    if (this.suspended) {
      this.stats.framesDropped += vSamples.length;
      toDecode = [];
    } else if (this.awaitingKey) {
      const k = vSamples.findIndex((s) => s.isSync);
      if (k < 0) {
        this.stats.framesDropped += vSamples.length;
        toDecode = [];
      } else {
        this.stats.framesDropped += k;
        toDecode = vSamples.slice(k);
        this.awaitingKey = false;
      }
    }
    for (const s of toDecode) {
      if (s.cto !== 0) this.reordering = true;
      this.meta.set(s.pts, { duration: s.duration, sync: s.isSync });
    }
    if (this.meta.size > 4096) {
      // Bound memory if a decoder never returns frames for some timestamps.
      const drop = this.meta.size - 4096;
      let i = 0;
      for (const k of this.meta.keys()) {
        if (i++ >= drop) break;
        this.meta.delete(k);
      }
    }

    let pics: DecodedPicture[] = [];
    if (toDecode.length) {
      pics = await this.decodeWithFallback(toDecode);
    }
    return this.encodeAndMux(pics, pSamples, false);
  }

  private async decodeWithFallback(samples: Sample[]): Promise<DecodedPicture[]> {
    for (;;) {
      let dec: VideoDecoderBackend;
      try {
        dec = await this.ensureDecoder();
      } catch (e) {
        if ((e as Error).name === 'SlotUnavailableError') {
          // Multi-camera resource limit: drop until a slot frees, then
          // restart at the next key frame.
          this.stats.state = 'waiting-for-slot';
          this.stats.framesDropped += samples.length;
          this.awaitingKey = true;
          return [];
        }
        throw e;
      }
      try {
        const pics = await dec.decode(samples, !this.reordering);
        if (pics.length && this.stats.decoderInitMs === null) {
          this.stats.decoderInitMs = Math.round(this.now() - this.openedAt);
        }
        this.stats.framesDecoded += pics.length;
        return pics;
      } catch (e) {
        this.stats.errors++;
        this.stats.lastError = `${dec.kind} decoder: ${(e as Error).message}`;
        dec.close();
        this.decoder = undefined;
        if (this.excluded.includes(dec.kind)) throw e;
        this.excluded.push(dec.kind);
        this.stats.decoderFallbacks++;
        // Retry this segment with the next backend, from its first key frame.
        const k = samples.findIndex((s) => s.isSync);
        if (k < 0) {
          this.awaitingKey = true;
          return [];
        }
        samples = samples.slice(k);
      }
    }
  }

  private async encodeAndMux(pics: DecodedPicture[], pSamples: Sample[], final: boolean): Promise<Uint8Array[]> {
    const encoded: EncodedSample[] = [];
    if (pics.length) {
      pics.sort((a, b) => a.ptsTicks - b.ptsTicks);
      for (const pic of pics) {
        const enc = await this.ensureEncoder(pic);
        const m = this.meta.get(pic.ptsTicks);
        const key = this.forceKeyNext || !!m?.sync;
        this.forceKeyNext = false;
        enc.encode(pic, key);
      }
    }
    if (this.encoder && (pics.length || final)) {
      encoded.push(...(await this.encoder.collect(final)));
      this.stats.framesEncoded += encoded.length;
      this.adaptEncoder();
    }

    const out: Uint8Array[] = [];
    const enc = this.encoder;
    if (enc?.avcC && (this.initDirty || enc.configVersion !== this.emittedConfigVersion)) {
      out.push(
        buildInitSegment(
          this.init!.movieTimescale,
          {
            trackId: this.video!.id,
            timescale: this.video!.timescale,
            width: enc.width,
            height: enc.height,
            avcC: enc.avcC,
            edtsBox: this.video!.edtsBox,
          },
          this.passthrough,
        ),
      );
      this.initDirty = false;
      this.emittedConfigVersion = enc.configVersion;
    }

    const initReady = this.emittedConfigVersion >= 0;
    let pass = pSamples;
    if (!initReady) {
      // Hold audio until the output init segment exists (bounded).
      this.heldPassthrough.push(...pSamples);
      const max = this.opts.maxHeldSamples ?? 2000;
      if (this.heldPassthrough.length > max) this.heldPassthrough.splice(0, this.heldPassthrough.length - max);
      pass = [];
    } else if (this.heldPassthrough.length) {
      pass = [...this.heldPassthrough, ...pSamples];
      this.heldPassthrough = [];
    }

    const runs: OutTrackRun[] = [];
    if (encoded.length && initReady) {
      encoded.sort((a, b) => a.ptsTicks - b.ptsTicks);
      const samples: OutSample[] = encoded.map((e, i) => {
        const m = this.meta.get(e.ptsTicks);
        this.meta.delete(e.ptsTicks);
        const next = encoded[i + 1];
        const duration = m?.duration || (next ? next.ptsTicks - e.ptsTicks : 0) || this.defaultDuration();
        return {
          duration,
          cto: 0,
          flags: e.key ? SYNC_SAMPLE_FLAGS : NON_SYNC_SAMPLE_FLAGS,
          data: e.data,
        };
      });
      runs.push({ trackId: this.video!.id, baseDecodeTime: encoded[0]!.ptsTicks, samples });
      this.lastVideoPts = encoded[encoded.length - 1]!.ptsTicks;
    }
    if (pass.length) {
      const byTrack = new Map<number, Sample[]>();
      for (const s of pass) {
        let l = byTrack.get(s.trackId);
        if (!l) byTrack.set(s.trackId, (l = []));
        l.push(s);
      }
      for (const [trackId, list] of byTrack) {
        runs.push({
          trackId,
          baseDecodeTime: list[0]!.dts,
          samples: list.map((s) => ({ duration: s.duration, cto: s.cto, flags: s.flags, data: s.data })),
        });
      }
    }
    if (runs.length) out.push(buildMediaSegment(this.seq++, runs));
    return out;
  }

  private defaultDuration(): number {
    const ts = this.video?.timescale ?? 90000;
    return Math.round(ts / (this.stats.fps || 30));
  }

  private updateFps(samples: Sample[]) {
    if (!this.video || !samples.length) return;
    const d = samples.reduce((a, s) => a + s.duration, 0) / samples.length;
    if (d > 0) {
      const fps = this.video.timescale / d;
      this.stats.fps = this.stats.fps ? this.stats.fps * 0.8 + fps * 0.2 : fps;
    }
  }

  private recordSegmentTime(ms: number) {
    this.segTimes.push(ms);
    if (this.segTimes.length > 100) this.segTimes.shift();
    this.stats.avgSegmentMs = this.segTimes.reduce((a, b) => a + b, 0) / this.segTimes.length;
  }
}

/** Even output dimensions, scaled down (aspect preserved) to `maxHeight`. */
export function outputSize(width: number, height: number, maxHeight: number): { width: number; height: number } {
  if (maxHeight > 0 && height > maxHeight) {
    const w = Math.round((width * maxHeight) / height);
    return { width: w & ~1, height: maxHeight & ~1 };
  }
  return { width: width & ~1, height: height & ~1 };
}

function sameBytes(a?: Uint8Array, b?: Uint8Array) {
  if (!a || !b) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
