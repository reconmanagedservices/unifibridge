// H.264 re-encoding through WebCodecs VideoEncoder. The output is fed to the
// browser's own MSE pipeline so Protect's player, timeline and controls keep
// working unchanged.

import { avcCandidates } from '../detection/codec-strings';
import { outputSize } from '../transcoding/transcoder';
import type { DecodedPicture, EncodedSample, EncoderFactory, VideoEncoderBackend } from '../transcoding/types';

/** Frames an encoder may hold before we force a flush. */
const MAX_HELD_FRAMES = 90;
/** Upper bound on waiting for one segment's chunks. */
const MAX_COLLECT_WAIT_MS = 500;

export function defaultBitrate(width: number, height: number, fps: number): number {
  // ~0.12 bits per pixel: visually transparent for surveillance content at
  // the bridge's re-encode stage, bounded to sane limits.
  const bps = width * height * Math.max(5, Math.min(fps, 60)) * 0.12;
  return Math.round(Math.max(500_000, Math.min(bps, 40_000_000)));
}

export async function findAvcEncoderConfig(
  width: number,
  height: number,
  fps: number,
  preferHardware: boolean,
  bitrate = defaultBitrate(width, height, fps),
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  // H.264 needs even dimensions for 4:2:0.
  const w = width & ~1;
  const h = height & ~1;
  if (w < 16 || h < 16 || w > 8192 || h > 8192) return null;
  const accel: HardwareAcceleration[] = preferHardware ? ['prefer-hardware', 'no-preference'] : ['no-preference'];
  for (const hardwareAcceleration of accel) {
    for (const codec of avcCandidates(w, h, fps)) {
      const cfg: VideoEncoderConfig = {
        codec,
        width: w,
        height: h,
        bitrate,
        framerate: fps || 30,
        latencyMode: 'realtime',
        hardwareAcceleration,
        avc: { format: 'avc' },
      };
      try {
        const r = await VideoEncoder.isConfigSupported(cfg);
        if (r.supported) return cfg;
      } catch {
        // try next
      }
    }
  }
  return null;
}

export class WebCodecsAvcEncoder implements VideoEncoderBackend {
  private encoder: VideoEncoder;
  private done: EncodedSample[] = [];
  private pending = 0;
  private error: Error | null = null;
  /** Count of chunks output so far, and a smoothed gap between outputs. */
  private outputs = 0;
  private lastOutputAt = 0;
  private outputGapMs = 0;
  private usToTicks = new Map<number, number>();
  avcC: Uint8Array | undefined;
  configVersion = 0;
  readonly hardwareAccelerated: boolean | 'unknown';

  private constructor(
    private cfg: VideoEncoderConfig,
    private timescale: number,
  ) {
    this.hardwareAccelerated = cfg.hardwareAcceleration === 'prefer-hardware' ? true : 'unknown';
    this.encoder = new VideoEncoder({
      output: (chunk, meta) => {
        const desc = meta?.decoderConfig?.description;
        if (desc) {
          const bytes = toBytes(desc);
          if (!this.avcC || !sameBytes(bytes, this.avcC)) {
            this.avcC = bytes;
            this.configVersion++;
          }
        }
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const ticks = this.usToTicks.get(chunk.timestamp) ?? Math.round((chunk.timestamp * this.timescale) / 1e6);
        this.usToTicks.delete(chunk.timestamp);
        this.done.push({ ptsTicks: ticks, key: chunk.type === 'key', data });
        this.pending = Math.max(0, this.pending - 1);
        const now = performance.now();
        if (this.lastOutputAt) {
          const gap = now - this.lastOutputAt;
          this.outputGapMs = this.outputGapMs ? this.outputGapMs * 0.9 + gap * 0.1 : gap;
        }
        this.lastOutputAt = now;
        this.outputs++;
      },
      error: (e) => {
        this.error = e instanceof Error ? e : new Error(String(e));
      },
    });
    this.encoder.configure(cfg);
  }

  get codec() {
    return this.cfg.codec;
  }
  get width() {
    return this.cfg.width;
  }
  get height() {
    return this.cfg.height;
  }

  private scaler: OffscreenCanvas | undefined;

  static create: EncoderFactory = async ({ width, height, fps, timescale, preferHardware, bitrate, maxHeight }) => {
    const out = outputSize(width, height, maxHeight ?? 0);
    const scaledBitrate = bitrate !== undefined ? Math.round((bitrate * out.width * out.height) / Math.max(1, width * height)) : undefined;
    const cfg = await findAvcEncoderConfig(out.width, out.height, fps, preferHardware, scaledBitrate);
    if (!cfg) throw new Error(`no H.264 encoder available for ${width}x${height}`);
    return new WebCodecsAvcEncoder(cfg, timescale);
  };

  encode(pic: DecodedPicture, keyFrame: boolean): void {
    if (this.error) throw this.error;
    const us = Math.round((pic.ptsTicks * 1e6) / this.timescale);
    this.usToTicks.set(us, pic.ptsTicks);
    if (this.usToTicks.size > 512) this.usToTicks.delete(this.usToTicks.keys().next().value!);
    let frame = pic.toVideoFrame(us);
    try {
      const fw = frame.displayWidth;
      const fh = frame.displayHeight;
      if (fw - this.cfg.width > 1 || fh - this.cfg.height > 1) {
        // Resolution cap: scale on the GPU via OffscreenCanvas.
        this.scaler ??= new OffscreenCanvas(this.cfg.width, this.cfg.height);
        const ctx = this.scaler.getContext('2d', { alpha: false })!;
        ctx.drawImage(frame, 0, 0, this.cfg.width, this.cfg.height);
        const scaled = new VideoFrame(this.scaler, { timestamp: us });
        frame.close();
        frame = scaled;
      } else if (fw !== this.cfg.width || fh !== this.cfg.height) {
        // Crop odd dimensions to the configured even size.
        const cropped = new VideoFrame(frame, {
          visibleRect: { x: 0, y: 0, width: this.cfg.width, height: this.cfg.height },
          timestamp: us,
        });
        frame.close();
        frame = cropped;
      }
      this.encoder.encode(frame, { keyFrame });
      this.pending++;
    } finally {
      frame.close();
      pic.close();
    }
  }

  /**
   * Return the chunks encoded so far.
   *
   * Some encoders emit one chunk per frame straight away (Chromium's), but
   * others hold a few frames until more input arrives (Firefox on Windows).
   * Flushing after every segment to force those out is slow (each flush
   * drains and restarts the encoder) and hurts quality, so instead: wait
   * while chunks are still arriving, stop once the encoder goes quiet, and
   * let any frames it keeps come out with a later segment. Only `flush`
   * (end of stream) forces everything out.
   */
  async collect(flush = false): Promise<EncodedSample[]> {
    if (flush) {
      await this.encoder.flush();
      this.pending = 0;
    } else if (this.pending > MAX_HELD_FRAMES) {
      // The encoder is not producing output at all: force it.
      await this.encoder.flush();
      this.pending = 0;
    } else {
      const t0 = performance.now();
      let seen = this.outputs;
      let lastChange = t0;
      while (this.pending > 0 && !this.error) {
        await new Promise((r) => setTimeout(r, 1));
        const now = performance.now();
        if (this.outputs !== seen) {
          seen = this.outputs;
          lastChange = now;
        }
        const idleMs = Math.min(150, Math.max(15, 2 * this.outputGapMs));
        if (now - lastChange > idleMs || now - t0 > MAX_COLLECT_WAIT_MS) break;
      }
    }
    if (this.error) throw this.error;
    const out = this.done;
    this.done = [];
    return out;
  }

  close(): void {
    if (this.encoder.state !== 'closed') this.encoder.close();
  }
}

function toBytes(d: AllowSharedBufferSource): Uint8Array {
  if (d instanceof Uint8Array) return d.slice();
  if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  return new Uint8Array((d as ArrayBuffer).slice(0));
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
