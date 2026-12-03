// Minimal fragmented-MP4 writer: an H.264 video track produced by the bridge
// plus untouched pass-through tracks (audio) copied from the source stream.

import { fourccBytes } from '../demuxing/mp4-boxes';
import type { TrackInfo } from '../demuxing/mp4-demuxer';

class ByteWriter {
  private buf = new Uint8Array(1024);
  len = 0;
  private ensure(n: number) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  u8(v: number) {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }
  u16(v: number) {
    this.u8(v >>> 8);
    this.u8(v);
  }
  u24(v: number) {
    this.u8(v >>> 16);
    this.u16(v & 0xffff);
  }
  u32(v: number) {
    this.ensure(4);
    new DataView(this.buf.buffer).setUint32(this.len, v >>> 0);
    this.len += 4;
  }
  i32(v: number) {
    this.ensure(4);
    new DataView(this.buf.buffer).setInt32(this.len, v | 0);
    this.len += 4;
  }
  u64(v: number) {
    this.u32(Math.floor(v / 0x100000000));
    this.u32(v % 0x100000000);
  }
  bytes(b: ArrayLike<number>) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  zeros(n: number) {
    this.ensure(n);
    this.buf.fill(0, this.len, this.len + n);
    this.len += n;
  }
  str(s: string) {
    this.bytes(fourccBytes(s));
  }
  /** Write a box; `fn` writes the body. Size is patched afterwards. */
  box(type: string, fn: () => void) {
    const at = this.len;
    this.u32(0);
    this.str(type);
    fn();
    new DataView(this.buf.buffer).setUint32(at, this.len - at);
  }
  fullBox(type: string, version: number, flags: number, fn: () => void) {
    this.box(type, () => {
      this.u8(version);
      this.u24(flags);
      fn();
    });
  }
  patchU32(at: number, v: number) {
    new DataView(this.buf.buffer).setUint32(at, v >>> 0);
  }
  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

const UNITY_MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

export interface AvcTrackConfig {
  trackId: number;
  timescale: number;
  width: number;
  height: number;
  /** avcC record bytes from VideoEncoder decoderConfig.description. */
  avcC: Uint8Array;
  /** Edit list box copied from the source track, if any. */
  edtsBox?: Uint8Array;
}

function writeAvcTrak(w: ByteWriter, t: AvcTrackConfig) {
  w.box('trak', () => {
    w.fullBox('tkhd', 0, 0x3, () => {
      w.u32(0); // creation
      w.u32(0); // modification
      w.u32(t.trackId);
      w.u32(0);
      w.u32(0); // duration
      w.zeros(8);
      w.u16(0); // layer
      w.u16(0); // alternate group
      w.u16(0); // volume
      w.u16(0);
      for (const m of UNITY_MATRIX) w.u32(m);
      w.u32(t.width * 65536);
      w.u32(t.height * 65536);
    });
    if (t.edtsBox) w.bytes(t.edtsBox);
    w.box('mdia', () => {
      w.fullBox('mdhd', 0, 0, () => {
        w.u32(0);
        w.u32(0);
        w.u32(t.timescale);
        w.u32(0);
        w.u16(0x55c4); // 'und'
        w.u16(0);
      });
      w.fullBox('hdlr', 0, 0, () => {
        w.u32(0);
        w.str('vide');
        w.zeros(12);
        w.bytes([...new TextEncoder().encode('ProtectBridge H.264'), 0]);
      });
      w.box('minf', () => {
        w.fullBox('vmhd', 0, 1, () => w.zeros(8));
        w.box('dinf', () => {
          w.fullBox('dref', 0, 0, () => {
            w.u32(1);
            w.fullBox('url ', 0, 1, () => {});
          });
        });
        w.box('stbl', () => {
          w.fullBox('stsd', 0, 0, () => {
            w.u32(1);
            w.box('avc1', () => {
              w.zeros(6);
              w.u16(1); // data reference index
              w.zeros(16);
              w.u16(t.width);
              w.u16(t.height);
              w.u32(0x00480000);
              w.u32(0x00480000);
              w.u32(0);
              w.u16(1); // frame count
              w.zeros(32); // compressor name
              w.u16(0x18); // depth
              w.u16(0xffff);
              w.box('avcC', () => w.bytes(t.avcC));
            });
          });
          w.fullBox('stts', 0, 0, () => w.u32(0));
          w.fullBox('stsc', 0, 0, () => w.u32(0));
          w.fullBox('stsz', 0, 0, () => {
            w.u32(0);
            w.u32(0);
          });
          w.fullBox('stco', 0, 0, () => w.u32(0));
        });
      });
    });
  });
}

/** Build an init segment: H.264 video + pass-through tracks. */
export function buildInitSegment(
  movieTimescale: number,
  video: AvcTrackConfig,
  passthrough: readonly TrackInfo[],
): Uint8Array {
  const w = new ByteWriter();
  w.box('ftyp', () => {
    w.str('iso6');
    w.u32(0);
    for (const b of ['iso6', 'isom', 'iso5', 'avc1', 'mp41']) w.str(b);
  });
  const ids = [video.trackId, ...passthrough.map((t) => t.id)];
  w.box('moov', () => {
    w.fullBox('mvhd', 0, 0, () => {
      w.u32(0);
      w.u32(0);
      w.u32(movieTimescale);
      w.u32(0);
      w.u32(0x00010000); // rate
      w.u16(0x0100); // volume
      w.zeros(10);
      for (const m of UNITY_MATRIX) w.u32(m);
      w.zeros(24);
      w.u32(Math.max(...ids) + 1);
    });
    writeAvcTrak(w, video);
    for (const t of passthrough) w.bytes(t.trakBox);
    w.box('mvex', () => {
      w.fullBox('trex', 0, 0, () => {
        w.u32(video.trackId);
        w.u32(1);
        w.u32(0);
        w.u32(0);
        w.u32(0);
      });
      for (const t of passthrough) {
        if (t.trexBox) w.bytes(t.trexBox);
        else
          w.fullBox('trex', 0, 0, () => {
            w.u32(t.id);
            w.u32(1);
            w.u32(0);
            w.u32(0);
            w.u32(0);
          });
      }
    });
  });
  return w.result();
}

export interface OutSample {
  duration: number;
  /** pts - dts */
  cto: number;
  flags: number;
  data: Uint8Array;
}

export interface OutTrackRun {
  trackId: number;
  baseDecodeTime: number;
  samples: readonly OutSample[];
}

/** Build one moof+mdat media segment holding one run per track. */
export function buildMediaSegment(sequenceNumber: number, runs: readonly OutTrackRun[]): Uint8Array {
  const nonEmpty = runs.filter((r) => r.samples.length > 0);
  const w = new ByteWriter();
  const moofStart = w.len;
  const dataOffsetPatches: { at: number; run: OutTrackRun }[] = [];
  w.box('moof', () => {
    w.fullBox('mfhd', 0, 0, () => w.u32(sequenceNumber));
    for (const run of nonEmpty) {
      w.box('traf', () => {
        w.fullBox('tfhd', 0, 0x020000, () => w.u32(run.trackId)); // default-base-is-moof
        w.fullBox('tfdt', 1, 0, () => w.u64(run.baseDecodeTime));
        const hasCto = run.samples.some((s) => s.cto !== 0);
        const flags = 0x1 | 0x100 | 0x200 | 0x400 | (hasCto ? 0x800 : 0);
        w.fullBox('trun', hasCto ? 1 : 0, flags, () => {
          w.u32(run.samples.length);
          dataOffsetPatches.push({ at: w.len, run });
          w.i32(0);
          for (const s of run.samples) {
            w.u32(s.duration);
            w.u32(s.data.length);
            w.u32(s.flags);
            if (hasCto) w.i32(s.cto);
          }
        });
      });
    }
  });
  const moofSize = w.len - moofStart;
  let total = 0;
  for (const r of nonEmpty) for (const s of r.samples) total += s.data.length;
  const mdatHeader = 8;
  let offset = moofSize + mdatHeader;
  for (const p of dataOffsetPatches) {
    w.patchU32(p.at, offset);
    for (const s of p.run.samples) offset += s.data.length;
  }
  w.u32(total + mdatHeader);
  w.str('mdat');
  for (const r of nonEmpty) for (const s of r.samples) w.bytes(s.data);
  return w.result();
}
