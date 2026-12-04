import { describe, expect, it } from 'vitest';
import { Libde265Decoder } from '../../src/codecs/wasm/libde265-decoder';
import { preloadWasmModule, WasmHevcBackend } from '../../src/codecs/wasm/wasm-backend';
import { HevcJsBackend } from '../../src/codecs/wasm/hevcjs-backend';
import { Transcoder } from '../../src/codecs/transcoding/transcoder';
import type {
  DecodedPicture,
  DecoderFactory,
  EncodedSample,
  EncoderFactory,
  VideoDecoderBackend,
  VideoEncoderBackend,
} from '../../src/codecs/transcoding/types';
import { Fmp4StreamParser, type Sample } from '../../src/media/demuxing/mp4-demuxer';
import { readFileSync } from 'node:fs';
import { ROOT, fixture, md5, publicFile, readFrameMd5 } from './helpers';

/** Node has no WebCodecs: a fake encoder that records what it was given. */
function fakeEncoderFactory(log: { keys: number[]; pics: string[] }): EncoderFactory {
  return async ({ width, height }) => {
    let done: EncodedSample[] = [];
    const enc: VideoEncoderBackend = {
      codec: 'avc1.64001E',
      width: width & ~1,
      height: height & ~1,
      hardwareAccelerated: false,
      avcC: new Uint8Array([1, 0x64, 0, 0x1e, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x1e, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80]),
      configVersion: 1,
      encode(pic: DecodedPicture, key: boolean) {
        if (key) log.keys.push(pic.ptsTicks);
        const yuv = (pic as unknown as { yuv?: { data: Uint8Array } }).yuv;
        if (yuv) log.pics.push(md5(yuv.data));
        done.push({ ptsTicks: pic.ptsTicks, key, data: new Uint8Array([0, 0, 0, 1, key ? 0x65 : 0x41]) });
        pic.close();
      },
      async collect() {
        const d = done;
        done = [];
        return d;
      },
      close() {},
    };
    return enc;
  };
}

/** A decoder that "decodes" instantly in presentation order (for timing tests). */
const fakeDecoderFactory: DecoderFactory = async () => {
  const b: VideoDecoderBackend = {
    kind: 'wasm',
    hardwareAccelerated: false,
    async decode(samples: readonly Sample[]) {
      return samples.map((s) => ({
        ptsTicks: s.pts,
        width: 640,
        height: 360,
        toVideoFrame: () => {
          throw new Error('n/a');
        },
        close() {},
      }));
    },
    async flush() {
      return [];
    },
    async reset() {},
    close() {},
  };
  return b;
};

const wasmDecoderFactory: DecoderFactory = async (track) => WasmHevcBackend.create(track);

const hevcJsModule = new WebAssembly.Module(new Uint8Array(readFileSync(`${ROOT}node_modules/@hevcjs/core/wasm/hevc-decode.wasm`)));
const hevcJsDecoderFactory: DecoderFactory = async (track) => HevcJsBackend.fromModule(track, hevcJsModule);

const SOFTWARE_DECODERS = [
  { name: 'libde265', kind: 'wasm', factory: wasmDecoderFactory },
  { name: 'hevc.js', kind: 'hevcjs', factory: hevcJsDecoderFactory },
] as const;

function outputSamples(chunks: Uint8Array[]) {
  const p = new Fmp4StreamParser();
  const ev = chunks.flatMap((c) => p.push(c));
  return {
    init: ev.filter((e) => e.type === 'init'),
    samples: ev.flatMap((e) => (e.type === 'fragment' ? e.fragment.samples : [])),
  };
}

function inputSamples(bytes: Uint8Array) {
  return new Fmp4StreamParser().push(bytes).flatMap((e) => (e.type === 'fragment' ? e.fragment.samples : []));
}

async function feed(t: Transcoder, bytes: Uint8Array, chunk: number) {
  const out: Uint8Array[] = [];
  for (let o = 0; o < bytes.length; o += chunk) out.push(...(await t.append(bytes.subarray(o, o + chunk))));
  out.push(...(await t.flush()));
  return out;
}

describe('Transcoder', () => {
  it('rewrites the video track to avc1, preserving every timestamp and audio byte', async () => {
    const log = { keys: [] as number[], pics: [] as string[] };
    const t = new Transcoder({ decoderFactory: fakeDecoderFactory, encoderFactory: fakeEncoderFactory(log), preferHardware: true });
    const bytes = fixture('av-hvc1-640x360.mp4');
    const out = await feed(t, bytes, 4096);
    const { init, samples } = outputSamples(out);
    expect(init.length).toBeGreaterThanOrEqual(1);
    const info = init[0]!.type === 'init' ? init[0]!.info : undefined;
    expect(info!.tracks.map((x) => x.codec)).toEqual(['avc1.64001E', 'mp4a.40.2']);

    const inp = inputSamples(bytes);
    const inV = inp.filter((s) => s.trackId === 1);
    const outV = samples.filter((s) => s.trackId === 1);
    expect(outV.map((s) => s.pts)).toEqual(inV.map((s) => s.pts));
    expect(outV.map((s) => s.duration)).toEqual(inV.map((s) => s.duration));
    expect(outV.filter((s) => s.isSync).map((s) => s.pts)).toEqual(inV.filter((s) => s.isSync).map((s) => s.pts));

    const inA = inp.filter((s) => s.trackId === 2);
    const outA = samples.filter((s) => s.trackId === 2);
    expect(outA.map((s) => [s.pts, s.duration, md5(s.data)])).toEqual(inA.map((s) => [s.pts, s.duration, md5(s.data)]));
    expect(t.stats.framesIn).toBe(120);
    expect(t.stats.framesEncoded).toBe(120);
    expect(t.stats.state).toBe('active');
  });

  it('switches to a Constrained Baseline encoder once when the encoder reorders output', async () => {
    const log = { keys: [] as number[], pics: [] as string[] };
    const base = fakeEncoderFactory(log);
    const calls: (boolean | undefined)[] = [];
    const factory: EncoderFactory = async (o) => {
      calls.push(o.baseline);
      const enc = await base(o);
      const observed = { profile: o.baseline ? 'baseline' : 'high', latencyMs: 0, heldFrames: 0, reordered: o.baseline ? 0 : 1, unrequestedKeys: 0, flushPolicy: 'probe' as const, flushMs: 0 };
      return Object.assign(enc, { observed });
    };
    const t = new Transcoder({ decoderFactory: fakeDecoderFactory, encoderFactory: factory, preferHardware: true });
    await feed(t, fixture('av-hvc1-640x360.mp4'), 4096);
    expect(calls).toEqual([false, true]);
    expect(t.stats.encoderNote).toMatch(/Constrained Baseline \(reordered output\)/);
    expect(t.stats.encoder?.profile).toBe('baseline');
    // The switch starts the new encoder on a key frame.
    expect(log.keys.length).toBeGreaterThanOrEqual(2);
  });

  it('waits for a key frame after a discontinuity (seek)', async () => {
    const log = { keys: [] as number[], pics: [] as string[] };
    const t = new Transcoder({ decoderFactory: fakeDecoderFactory, encoderFactory: fakeEncoderFactory(log), preferHardware: true });
    const bytes = fixture('live-hvc1-640x360.mp4'); // one frame per fragment
    const p = new Fmp4StreamParser();
    const events = p.push(bytes);
    const initRaw = events.find((e) => e.type === 'init')!.raw;
    const frags = events.filter((e) => e.type === 'fragment');
    await t.append(initRaw.slice());
    for (const f of frags.slice(0, 10)) await t.append(f.raw.slice());
    await t.discontinuity();
    // Resume mid-GOP: frames 40..49 are not key frames until 60.
    let out: Uint8Array[] = [];
    for (const f of frags.slice(40, 65)) out.push(...(await t.append(f.raw.slice())));
    const { samples } = outputSamples([initRaw, ...out].map((x) => x.slice()));
    const pts = samples.map((s) => s.pts);
    const firstOut = samples[0]!;
    expect(firstOut.isSync).toBe(true);
    expect(pts.length).toBe(5); // frames 60..64
    expect(t.stats.framesDropped).toBe(20);
  });

  it('passes non-HEVC streams through unchanged', async () => {
    const log = { keys: [] as number[], pics: [] as string[] };
    const t = new Transcoder({ decoderFactory: fakeDecoderFactory, encoderFactory: fakeEncoderFactory(log), preferHardware: true });
    // Build an avc1 stream with the muxer and feed it.
    const { buildInitSegment } = await import('../../src/media/muxing/fmp4-muxer');
    const avcInit = buildInitSegment(1000, { trackId: 1, timescale: 90000, width: 64, height: 64, avcC: new Uint8Array([1, 0x42, 0, 0x1e, 0xff, 0xe0, 0]) }, []);
    const out = await t.append(avcInit);
    expect(md5(Buffer.concat(out))).toBe(md5(avcInit));
    expect(t.stats.state).toBe('passthrough');
  });

  it('suspends decoding and resumes cleanly at the next key frame', async () => {
    const log = { keys: [] as number[], pics: [] as string[] };
    const t = new Transcoder({ decoderFactory: fakeDecoderFactory, encoderFactory: fakeEncoderFactory(log), preferHardware: true });
    const events = new Fmp4StreamParser().push(fixture('live-hvc1-640x360.mp4'));
    await t.append(events.find((e) => e.type === 'init')!.raw.slice());
    const frags = events.filter((e) => e.type === 'fragment');
    for (const f of frags.slice(0, 5)) await t.append(f.raw.slice());
    await t.setSuspended(true);
    for (const f of frags.slice(5, 35)) await t.append(f.raw.slice());
    expect(t.stats.state).toBe('suspended');
    await t.setSuspended(false);
    for (const f of frags.slice(35, 70)) await t.append(f.raw.slice());
    expect(log.keys).toContain(frags.length ? 60 * 512 : 0);
    expect(t.stats.framesDropped).toBe(30 + 25);
  });
});

describe.each(SOFTWARE_DECODERS)('Transcoder with the $name software decoder', ({ kind, factory }) => {
  const make = (log: { keys: number[]; pics: string[] }) => {
    preloadWasmModule(new WebAssembly.Module(publicFile('wasm/libde265-simd.wasm')));
    return new Transcoder({ decoderFactory: factory, encoderFactory: fakeEncoderFactory(log), preferHardware: false });
  };

  it('decodes real HEVC: bit-exact pictures reach the encoder', async () => {
    const log = { keys: [] as number[], pics: [] as string[] };
    const t = make(log);
    await feed(t, new Uint8Array(publicFile('samples/compat-hevc-320x180.mp4')), 1500);
    expect(log.pics).toEqual(readFrameMd5('compat-hevc-320x180.framemd5'));
    expect(t.stats.decoder).toBe(kind);
    expect(t.stats.decoderInitMs).not.toBeNull();
  });

  it('handles hev1 (in-band parameter sets) the same as hvc1', async () => {
    const log = { keys: [] as number[], pics: [] as string[] };
    await feed(make(log), fixture('av-hev1-640x360.mp4'), 100_000);
    expect(log.pics).toHaveLength(120);
  });

  it('outputs each I/P picture with its own sample (no frame held across appends)', async () => {
    preloadWasmModule(new WebAssembly.Module(publicFile('wasm/libde265-simd.wasm')));
    const ev = new Fmp4StreamParser().push(fixture('live-hvc1-640x360.mp4'));
    const init = ev.find((e) => e.type === 'init');
    const track = init?.type === 'init' ? init.info.tracks[0]! : undefined!;
    const dec = await factory(track, { preferHardware: false, exclude: [] });
    const counts: number[] = [];
    for (const e of ev.slice(0, 40)) if (e.type === 'fragment') counts.push((await dec.decode(e.fragment.samples, true)).length);
    dec.close();
    expect(counts.length).toBeGreaterThan(20);
    expect(new Set(counts)).toEqual(new Set([1]));
  });

  it('gives reordered (B-frame) pictures their own presentation timestamps', async () => {
    const pics: [number, string][] = [];
    const log = { keys: [] as number[], pics: [] as string[] };
    const t = new Transcoder({
      decoderFactory: async (track, o) => {
        const d = await factory(track, o);
        const wrap = (ps: DecodedPicture[]) => {
          for (const p of ps) pics.push([p.ptsTicks, md5((p as unknown as { yuv: { data: Uint8Array } }).yuv.data)]);
          return ps;
        };
        return { ...d, kind: d.kind, hardwareAccelerated: false, decode: async (s, l) => wrap(await d.decode(s, l)), flush: async () => wrap(await d.flush()), reset: () => d.reset(), close: () => d.close() };
      },
      encoderFactory: fakeEncoderFactory(log),
      preferHardware: false,
    });
    const bytes = fixture('bframes-hvc1-320x180.mp4');
    await feed(t, bytes, 4096);
    const inPts = inputSamples(bytes).map((s) => s.pts).sort((a, b) => a - b);
    // Display order (sorted by pts) must match ffmpeg's display-order MD5s.
    expect(pics.map(([p]) => p).sort((a, b) => a - b)).toEqual(inPts);
    expect([...pics].sort((a, b) => a[0] - b[0]).map(([, h]) => h)).toEqual(readFrameMd5('bframes-hvc1-320x180.framemd5'));
  });
});

it('libde265 reports a version string', async () => {
  const d = await Libde265Decoder.create(new WebAssembly.Module(publicFile('wasm/libde265.wasm')));
  expect(d.version()).toMatch(/^1\.0\./);
  d.close();
});

describe('progressive (export) remux', () => {
  it('remuxes a progressive MP4 to fMP4 without altering samples, then transcodes it', async () => {
    const { demuxProgressive } = await import('../../src/media/demuxing/mp4-demuxer');
    const { buildPassthroughInit, progressiveFragments } = await import('../../src/media/muxing/remux-progressive');
    const file = demuxProgressive(fixture('export-hvc1-640x360.mp4'));
    const chunks = [buildPassthroughInit(file), ...progressiveFragments(file)];
    const p = new Fmp4StreamParser();
    const ev = chunks.flatMap((c) => p.push(c));
    const init = ev.find((e) => e.type === 'init');
    expect(init?.type === 'init' && init.info.tracks[0]!.codec).toMatch(/^hvc1\./);
    const samples = ev.flatMap((e) => (e.type === 'fragment' ? e.fragment.samples : []));
    const orig = file.samples.get(1)!;
    expect(samples.map((s) => [s.pts, s.isSync, md5(s.data)])).toEqual(orig.map((s) => [s.pts, s.isSync, md5(s.data)]));

    for (const { factory } of SOFTWARE_DECODERS) {
      preloadWasmModule(new WebAssembly.Module(publicFile('wasm/libde265-simd.wasm')));
      const log = { keys: [] as number[], pics: [] as string[] };
      const t = new Transcoder({ decoderFactory: factory, encoderFactory: fakeEncoderFactory(log), preferHardware: false });
      for (const c of chunks) await t.append(c);
      await t.flush();
      expect(log.pics).toHaveLength(60);
    }
  });
});
