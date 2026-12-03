// Single-thread WASM decode throughput (one engine worker): libde265 and hevc.js.
// Usage: npm run bench   (generates clips under .cache/bench first)
import { test } from 'vitest';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { HevcJsBackend } from '../../src/codecs/wasm/hevcjs-backend';
import { Libde265Decoder } from '../../src/codecs/wasm/libde265-decoder';
import { hevcNalType, splitAnnexB } from '../../src/media/demuxing/mp4-demuxer';

function accessUnits(nals: Uint8Array[]): Uint8Array[][] {
  const aus: Uint8Array[][] = [];
  let cur: Uint8Array[] = [];
  let slice = false;
  for (const n of nals) {
    const t = hevcNalType(n);
    const starts = (t >= 32 && t <= 35) || (t < 32 && (n[2]! & 0x80) !== 0);
    if (starts && slice) {
      aus.push(cur);
      cur = [];
      slice = false;
    }
    cur.push(n);
    if (t < 32) slice = true;
  }
  if (cur.length) aus.push(cur);
  return aus;
}

async function bench(file: string, simd: boolean, lowLatency: boolean) {
  const wasm = readFileSync(`src/public/wasm/${simd ? 'libde265-simd' : 'libde265'}.wasm`);
  const dec = await Libde265Decoder.create(new WebAssembly.Module(wasm));
  const aus = accessUnits(splitAnnexB(new Uint8Array(readFileSync(`.cache/bench/${file}.hevc`))));
  let frames = 0;
  let w = 0;
  let h = 0;
  const t0 = performance.now();
  aus.forEach((au, i) => {
    dec.pushAccessUnit(au, i, lowLatency);
    for (const p of dec.decode()) {
      frames++;
      w = p.width;
      h = p.height;
    }
  });
  frames += dec.flush().length;
  const ms = performance.now() - t0;
  dec.close();
  return { file, simd, size: `${w}x${h}`, frames, fps: +(frames / (ms / 1000)).toFixed(1), msPerFrame: +(ms / frames).toFixed(1) };
}

/** hevc.js through the real backend (includes the uint16 → I420 conversion). */
async function benchHevcJs(file: string) {
  const mod = new WebAssembly.Module(readFileSync('node_modules/@hevcjs/core/wasm/hevc-decode.wasm'));
  const aus = accessUnits(splitAnnexB(new Uint8Array(readFileSync(`.cache/bench/${file}.hevc`))));
  const params = aus[0]!.filter((n) => hevcNalType(n) >= 32 && hevcNalType(n) <= 34);
  const track = { hevc: { lengthSize: 4, parameterSets: params } } as unknown as Parameters<typeof HevcJsBackend.fromModule>[0];
  const be = await HevcJsBackend.fromModule(track, mod);
  const lp = (au: Uint8Array[]) => {
    const out = new Uint8Array(au.reduce((n, x) => n + 4 + x.length, 0));
    let o = 0;
    for (const n of au) {
      new DataView(out.buffer).setUint32(o, n.length);
      out.set(n, o + 4);
      o += 4 + n.length;
    }
    return out;
  };
  let frames = 0;
  let size = '';
  const t0 = performance.now();
  for (let i = 0; i < aus.length; i++) {
    const pics = await be.decode([{ data: lp(aus[i]!), pts: i, dts: i } as never]);
    frames += pics.length;
    if (pics[0]) size = `${pics[0].width}x${pics[0].height}`;
  }
  frames += (await be.flush()).length;
  const ms = performance.now() - t0;
  be.close();
  return { file, decoder: 'hevc.js', simd: false, size, frames, fps: +(frames / (ms / 1000)).toFixed(1), msPerFrame: +(ms / frames).toFixed(1) };
}

test('WASM HEVC decode throughput', async () => {
  const rows = [];
  for (const file of ['1080p30', '4k15']) {
    rows.push(await benchHevcJs(file));
    for (const simd of [true, false]) rows.push({ decoder: 'libde265', ...(await bench(file, simd, true)) });
  }
  console.log(`CPU: ${cpus()[0]?.model} x${cpus().length}, Node ${process.version}`);
  console.table(rows);
});
