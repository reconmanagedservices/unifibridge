// The H.264 encoder wrapper must not stall or flush per segment when the
// browser's encoder holds frames back (Firefox on Windows does).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebCodecsAvcEncoder } from '../../src/codecs/webcodecs/avc-encoder';
import type { DecodedPicture } from '../../src/codecs/transcoding/types';

interface Init {
  output: (chunk: unknown, meta?: unknown) => void;
  error: (e: unknown) => void;
}

interface StubOpts {
  /** Frames held until more input or flush. */
  lag: number;
  flushMs?: number;
  /** The first frame encoded after a flush comes out as a key frame. */
  keyAfterFlush?: boolean;
  /** Swap the order of every pair of outputs (B-frame style). */
  reorder?: boolean;
  /** The encoder makes every Nth frame a key frame on its own (its GOP). */
  gop?: number;
}

/** Emits each chunk ~2 ms after input, but keeps the newest `lag` frames until more input or flush. */
function stubEncoder({ lag, flushMs = 5, keyAfterFlush = false, reorder = false, gop = 0 }: StubOpts) {
  const stats = { flushes: 0 };
  class StubVideoEncoder {
    static async isConfigSupported(config: unknown) {
      return { supported: true, config };
    }
    state = 'configured';
    private queue: { timestamp: number; key: boolean }[] = [];
    private sentDesc = false;
    private flushed = false;
    private swap: { timestamp: number; key: boolean } | null = null;
    private n = 0;
    constructor(private init: Init) {}
    configure() {}
    private emit(f: { timestamp: number; key: boolean }) {
      const meta = this.sentDesc ? undefined : { decoderConfig: { description: new Uint8Array([1, 100, 0, 30]) } };
      this.sentDesc = true;
      this.init.output({ timestamp: f.timestamp, type: f.key ? 'key' : 'delta', byteLength: 4, copyTo: (d: Uint8Array) => d.set([0, 0, 0, 0]) }, meta);
    }
    encode(frame: { timestamp: number }, opts: { keyFrame: boolean }) {
      const ownKey = gop > 0 && this.n++ % gop === gop - 1;
      this.queue.push({ timestamp: frame.timestamp, key: opts.keyFrame || ownKey || (keyAfterFlush && this.flushed) });
      this.flushed = false;
      while (this.queue.length > lag) {
        const f = this.queue.shift()!;
        setTimeout(() => this.out(f), 2);
      }
    }
    private out(f: { timestamp: number; key: boolean }) {
      if (!reorder || f.key) return this.emit(f);
      if (!this.swap) {
        this.swap = f;
        return;
      }
      this.emit(f);
      this.emit(this.swap);
      this.swap = null;
    }
    async flush() {
      stats.flushes++;
      await new Promise((r) => setTimeout(r, flushMs));
      for (const f of this.queue.splice(0)) this.emit(f);
      if (this.swap) this.emit(this.swap);
      this.swap = null;
      this.flushed = true;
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

async function run(opts: StubOpts, segments = 5) {
  const stats = stubEncoder(opts);
  const enc = await WebCodecsAvcEncoder.create({ width: 640, height: 360, fps: 30, timescale: 90000, preferHardware: false });
  const perSegment: { ms: number; n: number }[] = [];
  let tick = 0;
  for (let seg = 0; seg < segments; seg++) {
    for (let i = 0; i < 3; i++) enc.encode(pic((tick += 3000)), tick === 3000);
    const t0 = performance.now();
    const out = await enc.collect();
    perSegment.push({ ms: performance.now() - t0, n: out.length });
  }
  const tail = await enc.collect(true);
  enc.close();
  return { perSegment, tail: tail.length, flushes: stats.flushes, observed: { ...enc.observed } };
}

afterEach(() => vi.unstubAllGlobals());

describe('WebCodecsAvcEncoder.collect', () => {
  it('returns every frame per segment from a one-in-one-out encoder, without flushing', async () => {
    const r = await run({ lag: 0 });
    expect(r.perSegment.map((s) => s.n)).toEqual([3, 3, 3, 3, 3]);
    expect(r.flushes).toBe(1); // only the final one
    expect(r.observed.reordered).toBe(0);
  });

  it('releases held frames every segment when flushing is cheap and adds no key frames', async () => {
    const r = await run({ lag: 4 }, 8);
    expect(r.perSegment.map((s) => s.n)).toEqual([3, 3, 3, 3, 3, 3, 3, 3]); // no added latency
    for (const s of r.perSegment) expect(s.ms).toBeLessThan(200);
    expect(r.observed.flushPolicy).toBe('on');
    expect(r.observed.heldFrames).toBe(0);
  });

  it('stops flushing when a flush makes the encoder emit an extra key frame', async () => {
    const r = await run({ lag: 4, keyAfterFlush: true }, 6);
    expect(r.observed.flushPolicy).toBe('off');
    expect(r.observed.unrequestedKeys).toBeGreaterThan(0);
    // Without flushing, frames are held but none are lost.
    expect(r.perSegment.reduce((a, s) => a + s.n, 0) + r.tail).toBe(18);
  });

  it('stops flushing when flushes are slow', async () => {
    const r = await run({ lag: 4, flushMs: 200 }, 4);
    expect(r.observed.flushPolicy).toBe('off');
    expect(r.perSegment.reduce((a, s) => a + s.n, 0) + r.tail).toBe(12);
  });

  it("keeps flushing when the encoder's own periodic key frames appear", async () => {
    const r = await run({ lag: 16, gop: 4 }, 8);
    expect(r.observed.unrequestedKeys).toBeGreaterThan(0);
    expect(r.observed.flushPolicy).toBe('on');
    expect(r.perSegment.map((s) => s.n)).toEqual([3, 3, 3, 3, 3, 3, 3, 3]);
  });

  it('detects reordered (B-frame) output', async () => {
    const r = await run({ lag: 0, reorder: true }, 3);
    expect(r.observed.reordered).toBeGreaterThan(0);
  });
});
