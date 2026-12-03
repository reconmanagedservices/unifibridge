// Native (usually hardware) HEVC decoding through WebCodecs VideoDecoder.
//
// Availability is never taken on trust: callers must verify with
// verifyWebCodecsHevc() (which decodes real sample frames) before relying on
// isConfigSupported(), which is known to give false positives on some
// browser / GPU / driver combinations.

import type { Sample, TrackInfo } from '../../media/demuxing/mp4-demuxer';
import type { DecodedPicture, VideoDecoderBackend } from '../transcoding/types';

const ticksToUs = (t: number, ts: number) => Math.round((t * 1e6) / ts);

class FramePicture implements DecodedPicture {
  constructor(
    private frame: VideoFrame,
    readonly ptsTicks: number,
  ) {}
  get width() {
    return this.frame.displayWidth;
  }
  get height() {
    return this.frame.displayHeight;
  }
  toVideoFrame(timestampUs: number): VideoFrame {
    return new VideoFrame(this.frame, { timestamp: timestampUs });
  }
  close() {
    this.frame.close();
  }
}

export async function webCodecsHevcConfigSupported(
  track: Pick<TrackInfo, 'codec' | 'configRecord' | 'width' | 'height'>,
  preferHardware: boolean,
): Promise<VideoDecoderConfig | null> {
  if (typeof VideoDecoder === 'undefined') return null;
  const base: VideoDecoderConfig = {
    codec: track.codec,
    codedWidth: track.width || undefined,
    codedHeight: track.height || undefined,
    description: track.configRecord,
    optimizeForLatency: true,
  };
  const prefs: HardwareAcceleration[] = preferHardware ? ['prefer-hardware', 'no-preference'] : ['no-preference'];
  for (const hardwareAcceleration of prefs) {
    try {
      const cfg = { ...base, hardwareAcceleration };
      const r = await VideoDecoder.isConfigSupported(cfg);
      if (r.supported) return cfg;
    } catch {
      // Older implementations throw for unknown codecs.
    }
  }
  return null;
}

export class WebCodecsHevcBackend implements VideoDecoderBackend {
  readonly kind = 'webcodecs' as const;
  readonly hardwareAccelerated: boolean | 'unknown';
  private decoder: VideoDecoder;
  private ready: DecodedPicture[] = [];
  private error: Error | null = null;
  private usToTicks = new Map<number, number>();
  private needKey = true;

  private constructor(
    private config: VideoDecoderConfig,
    private track: TrackInfo,
  ) {
    this.hardwareAccelerated = config.hardwareAcceleration === 'prefer-hardware' ? true : 'unknown';
    this.decoder = this.makeDecoder();
  }

  private makeDecoder(): VideoDecoder {
    const d = new VideoDecoder({
      output: (frame) => {
        const ticks = this.usToTicks.get(frame.timestamp) ?? Math.round((frame.timestamp * this.track.timescale) / 1e6);
        this.usToTicks.delete(frame.timestamp);
        this.ready.push(new FramePicture(frame, ticks));
      },
      error: (e) => {
        this.error = e instanceof Error ? e : new Error(String(e));
      },
    });
    d.configure(this.config);
    return d;
  }

  static async create(track: TrackInfo, preferHardware: boolean): Promise<WebCodecsHevcBackend> {
    const cfg = await webCodecsHevcConfigSupported(track, preferHardware);
    if (!cfg) throw new Error(`WebCodecs cannot decode ${track.codec}`);
    return new WebCodecsHevcBackend(cfg, track);
  }

  private take(): DecodedPicture[] {
    if (this.error) throw this.error;
    const out = this.ready;
    this.ready = [];
    return out;
  }

  /** Give the decoder a bounded chance to emit frames for queued input. */
  private async settle(maxMs: number) {
    const t0 = performance.now();
    while (this.decoder.decodeQueueSize > 0 && performance.now() - t0 < maxMs && !this.error) {
      await new Promise((r) => setTimeout(r, 1));
    }
    // Outputs are delivered as tasks after the queue drains.
    await new Promise((r) => setTimeout(r, 0));
  }

  async decode(samples: readonly Sample[]): Promise<DecodedPicture[]> {
    if (this.error) throw this.error;
    for (const s of samples) {
      if (this.needKey && !s.isSync) continue;
      this.needKey = false;
      const us = ticksToUs(s.pts, this.track.timescale);
      this.usToTicks.set(us, s.pts);
      if (this.usToTicks.size > 512) this.usToTicks.delete(this.usToTicks.keys().next().value!);
      this.decoder.decode(
        new EncodedVideoChunk({ type: s.isSync ? 'key' : 'delta', timestamp: us, duration: ticksToUs(s.duration, this.track.timescale), data: s.data }),
      );
    }
    await this.settle(500);
    return this.take();
  }

  async flush(): Promise<DecodedPicture[]> {
    if (this.decoder.state === 'configured') await this.decoder.flush();
    this.needKey = true; // WebCodecs requires a key frame after flush()
    return this.take();
  }

  async reset(): Promise<void> {
    for (const p of this.ready) p.close();
    this.ready = [];
    this.usToTicks.clear();
    if (this.decoder.state !== 'closed') {
      this.decoder.reset();
      this.decoder.configure(this.config);
    } else {
      this.decoder = this.makeDecoder();
    }
    this.error = null;
    this.needKey = true;
  }

  close(): void {
    for (const p of this.ready) p.close();
    this.ready = [];
    if (this.decoder.state !== 'closed') this.decoder.close();
  }
}
