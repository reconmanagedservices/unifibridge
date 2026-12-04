// The H.264 encoder wrapper must not stall or flush per segment when the
// browser's encoder holds frames back (Firefox on Windows does).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebCodecsAvcEncoder } from '../../src/codecs/webcodecs/avc-encoder';
import type { DecodedPicture } from '../../src/codecs/transcoding/types';

interface Init {
  output: (chunk: unknown, meta?: unknown) => void;
  error: (e: unknown) => void;
}

/** Emits each chunk ~2 ms after input, but keeps the newest `lag` frames until more input or flush. */
function stubEncoder(lag: number) {
  const stats = { flushes: 0 };
  class StubVideoEncoder {
    static async isConfigSupported(config: unknown) {
      return { supported: true, config };
    }
    state = 'configured';
    private queue: { timestamp: number; key: boolean }[] = [];
    private sentDesc = false;
    constructor(private init: Init) {}
    configure() {}
    private emit(f: { timestamp: number; key: boolean }) {
      const meta = this.sentDesc ? undefined : { decoderConfig: { description: new Uint8Array([1, 100, 0, 30]) } };
      this.sentDesc = true;
      this.init.output({ timestamp: f.timestamp, type: f.key ? 'key' : 'delta', byteLength: 4, copyTo: (d: Uint8Array) => d.set([0, 0, 0, 0]) }, meta);
    }
    encode(frame: { timestamp: number }, opts: { keyFrame: boolean }) {
      this.queue.push({ timestamp: frame.timestamp, key: opts.keyFrame });
      while (this.queue.length > lag) {
        const f = this.queue.shift()!;
        setTimeout(() => this.emit(f), 2);
      }
    }
    async flush() {
      stats.flushes++;
      await new Promise((r) => setTimeout(r, 5));
      for (const f of this.queue.splice(0)) this.emit(f);
    }
    close() {
      this.state = 'closed';
    }
  }
  vi.stubGlobal('VideoEncoder', StubVideoEncoder);
  return stats;
}

function pic(ptsTicks: number): DecodedPicture {
  return {
    ptsTicks,
    width: 640,
    height: 360,
    toVideoFrame: (timestamp: number) => ({ timestamp, displayWidth: 640, displayHeight: 360, close() {} }) as unknown as VideoFrame,
    close() {},
  } as unknown as DecodedPicture;
}

async function run(lag: number) {
  const stats = stubEncoder(lag);
  const enc = await WebCodecsAvcEncoder.create({ width: 640, height: 360, fps: 30, timescale: 90000, preferHardware: false });
  const perSegment: { ms: number; n: number }[] = [];
  let tick = 0;
  for (let seg = 0; seg < 5; seg++) {
    for (let i = 0; i < 3; i++) enc.encode(pic((tick += 3000)), tick === 3000, );
    const t0 = performance.now();
    const out = await enc.collect();
    perSegment.push({ ms: performance.now() - t0, n: out.length });
  }
  const tail = await enc.collect(true);
  enc.close();
  return { perSegment, tail: tail.length, flushes: stats.flushes };
}

afterEach(() => vi.unstubAllGlobals());

describe('WebCodecsAvcEncoder.collect', () => {
  it('returns every frame per segment from a one-in-one-out encoder', async () => {
    const r = await run(0);
    expect(r.perSegment.map((s) => s.n)).toEqual([3, 3, 3, 3, 3]);
    expect(r.flushes).toBe(1); // only the final one
  });

  it('does not stall or flush per segment when the encoder holds frames back', async () => {
    const r = await run(4);
    expect(r.flushes).toBe(1); // only the final one
    for (const s of r.perSegment) expect(s.ms).toBeLessThan(400); // was ~2000 ms per segment
    // Held frames come out with later segments; nothing is lost.
    expect(r.perSegment.reduce((a, s) => a + s.n, 0) + r.tail).toBe(15);
    expect(r.perSegment.slice(2).every((s) => s.n === 3)).toBe(true);
  });
});
