import { describe, expect, it } from 'vitest';
import { hevcIsIrap, hevcNalType, splitAnnexB } from '../../src/media/demuxing/mp4-demuxer';
import { fixture, md5, newDecoder, readFrameMd5 } from './helpers';

/** Group Annex-B NAL units into access units (new AU at each first slice / AUD / VPS). */
function accessUnits(nals: Uint8Array[]): Uint8Array[][] {
  const aus: Uint8Array[][] = [];
  let cur: Uint8Array[] = [];
  let sawSlice = false;
  for (const n of nals) {
    const t = hevcNalType(n);
    const isSlice = t < 32;
    const firstSliceInPic = isSlice && (n[2]! & 0x80) !== 0;
    const startsAu = (t >= 32 && t <= 35) || t === 39 || firstSliceInPic;
    if (startsAu && sawSlice) {
      aus.push(cur);
      cur = [];
      sawSlice = false;
    }
    cur.push(n);
    if (isSlice) sawSlice = true;
  }
  if (cur.length) aus.push(cur);
  return aus;
}

async function decodeAll(name: string, simd: boolean, endOfFrame = false) {
  const dec = await newDecoder(simd);
  const aus = accessUnits(splitAnnexB(fixture(name)));
  const hashes: string[] = [];
  aus.forEach((au, i) => {
    dec.pushAccessUnit(au, i, endOfFrame);
    for (const p of dec.decode()) hashes.push(md5(p.data));
  });
  for (const p of dec.flush()) hashes.push(md5(p.data));
  dec.close();
  return { hashes, aus };
}

describe('libde265 WASM decoder', () => {
  for (const simd of [false, true]) {
    it(`decodes 8-bit Main (I/P) bit-exactly vs ffmpeg [simd=${simd}]`, async () => {
      const { hashes } = await decodeAll('main-ip-640x360.hevc', simd);
      expect(hashes).toEqual(readFrameMd5('main-ip-640x360.framemd5'));
    });
  }

  it('decodes B-frame streams in presentation order bit-exactly', async () => {
    const { hashes } = await decodeAll('main-bframes-640x360.hevc', true);
    expect(hashes).toEqual(readFrameMd5('main-bframes-640x360.framemd5'));
  });

  it('decodes Main 10 to 8-bit output with the right frame count', async () => {
    const { hashes } = await decodeAll('main10-ip-640x360.hevc', true);
    expect(hashes).toHaveLength(readFrameMd5('main10-ip-640x360.framemd5').length);
  });

  it('decodes I/P bit-exactly in low-latency (end-of-frame) mode', async () => {
    const { hashes } = await decodeAll('main-ip-640x360.hevc', true, true);
    expect(hashes).toEqual(readFrameMd5('main-ip-640x360.framemd5'));
  });

  it('emits I/P pictures with zero frame latency in end-of-frame mode', async () => {
    const dec = await newDecoder();
    const aus = accessUnits(splitAnnexB(fixture('main-ip-640x360.hevc')));
    let lagMax = 0;
    let out = 0;
    aus.forEach((au, i) => {
      dec.pushAccessUnit(au, i, true);
      out += dec.decode().length;
      lagMax = Math.max(lagMax, i + 1 - out);
    });
    dec.close();
    expect(lagMax).toBe(0);
  });

  it('recovers after reset at the next IRAP picture', async () => {
    const dec = await newDecoder();
    const aus = accessUnits(splitAnnexB(fixture('main-ip-640x360.hevc')));
    aus.slice(0, 10).forEach((au, i) => dec.pushAccessUnit(au, i));
    dec.decode();
    dec.reset();
    // Parameter sets + IDR at frame 30 (keyint=30)
    const irapIdx = aus.findIndex((au, i) => i > 0 && au.some((n) => hevcIsIrap(hevcNalType(n))));
    expect(irapIdx).toBe(30);
    let n = 0;
    aus.slice(irapIdx).forEach((au, i) => {
      dec.pushAccessUnit(au, i);
      n += dec.decode().length;
    });
    n += dec.flush().length;
    expect(n).toBe(aus.length - irapIdx);
    dec.close();
  });

  it('survives corrupted input without crashing the host', async () => {
    const dec = await newDecoder();
    const aus = accessUnits(splitAnnexB(fixture('main-ip-640x360.hevc')));
    let seed = 1234;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    let decoded = 0;
    let errors = 0;
    for (let i = 0; i < aus.length; i++) {
      const au = aus[i]!.map((n) => {
        const c = n.slice();
        if (i > 0) for (let k = 0; k < 8; k++) c[2 + Math.floor(rnd() * (c.length - 2))] = Math.floor(rnd() * 256);
        return c;
      });
      try {
        dec.pushAccessUnit(au, i);
        decoded += dec.decode().length;
      } catch {
        errors++;
        break; // a trapped instance is discarded by the engine
      }
    }
    expect(decoded + errors).toBeGreaterThan(0);
  });
});
