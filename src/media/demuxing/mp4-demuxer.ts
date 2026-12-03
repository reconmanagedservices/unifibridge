// MP4 demuxing for both fragmented (MSE / live) and progressive (export)
// files. Produces track descriptions and timestamped samples that reference
// (not copy) the input bytes.

import {
  type BoxHeader,
  Mp4ParseError,
  Reader,
  concatBytes,
  findBox,
  findBoxes,
  findPath,
  fourcc,
  iterBoxes,
  readBoxHeader,
} from './mp4-boxes';
import { type HevcConfig, avcCodecStringFromAvcC, hevcCodecString, parseHvcC } from '../../codecs/detection/codec-strings';

export type TrackKind = 'video' | 'audio' | 'other';

export interface TrexDefaults {
  sampleDescriptionIndex: number;
  duration: number;
  size: number;
  flags: number;
}

export interface TrackInfo {
  id: number;
  kind: TrackKind;
  handler: string;
  timescale: number;
  /** Sample entry fourcc: hvc1, hev1, avc1, mp4a, Opus, ... */
  sampleEntry: string;
  /** RFC 6381 codec string where derivable. */
  codec: string;
  width: number;
  height: number;
  hevc?: HevcConfig;
  /** Raw avcC / hvcC payload (box body without header). */
  configRecord?: Uint8Array;
  /** Raw bytes of the complete trak box (for pass-through remuxing). */
  trakBox: Uint8Array;
  /** Raw edts box from the trak, if any (preserves edit lists). */
  edtsBox?: Uint8Array;
  trex?: TrexDefaults;
  /** Raw trex box bytes, if present. */
  trexBox?: Uint8Array;
  audio?: { channels: number; sampleRate: number };
}

export interface InitSegmentInfo {
  movieTimescale: number;
  tracks: TrackInfo[];
  fragmented: boolean;
}

export interface Sample {
  trackId: number;
  /** Decode timestamp in track timescale. */
  dts: number;
  /** Composition (presentation) timestamp in track timescale. */
  pts: number;
  duration: number;
  /** Composition time offset (pts - dts). */
  cto: number;
  isSync: boolean;
  /** Raw sample flags (ISO 14496-12 8.8.3.1) for pass-through. */
  flags: number;
  data: Uint8Array;
}

export interface Fragment {
  sequenceNumber: number;
  /** Per-track base media decode time from tfdt (if present). */
  baseDecodeTimes: Map<number, number>;
  samples: Sample[];
}

const SAMPLE_IS_NON_SYNC = 0x00010000;

export function flagsIsSync(flags: number): boolean {
  const dependsOn = (flags >>> 24) & 3;
  if (dependsOn === 2) return true;
  return (flags & SAMPLE_IS_NON_SYNC) === 0;
}

export const SYNC_SAMPLE_FLAGS = 0x02000000; // depends_on = 2 (I-frame), sync
export const NON_SYNC_SAMPLE_FLAGS = 0x01010000; // depends_on = 1, non-sync

function body(h: BoxHeader): [number, number] {
  return [h.start + h.headerSize, h.end];
}

function parseTrak(b: Uint8Array, trak: BoxHeader): TrackInfo {
  const tkhd = findBox(b, ...body(trak), 'tkhd');
  if (!tkhd) throw new Mp4ParseError('trak without tkhd');
  const tr = new Reader(b, ...body(tkhd));
  const { version: tv } = tr.fullBox();
  tr.skip(tv === 1 ? 16 : 8);
  const id = tr.u32();
  if (id === 0) throw new Mp4ParseError('track id 0');
  tr.skip(4 + (tv === 1 ? 8 : 4) + 8 + 2 + 2 + 2 + 2 + 36);
  const tkhdWidth = tr.u32() / 65536;
  const tkhdHeight = tr.u32() / 65536;

  const mdia = findBox(b, ...body(trak), 'mdia');
  if (!mdia) throw new Mp4ParseError('trak without mdia');
  const mdhd = findBox(b, ...body(mdia), 'mdhd');
  if (!mdhd) throw new Mp4ParseError('mdia without mdhd');
  const mr = new Reader(b, ...body(mdhd));
  const { version: mv } = mr.fullBox();
  mr.skip(mv === 1 ? 16 : 8);
  const timescale = mr.u32();
  if (!timescale) throw new Mp4ParseError('zero timescale');

  const hdlr = findBox(b, ...body(mdia), 'hdlr');
  let handler = '';
  if (hdlr) {
    const hr = new Reader(b, ...body(hdlr));
    hr.fullBox();
    hr.skip(4);
    handler = fourcc(b, hr.pos);
  }
  const kind: TrackKind = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : 'other';

  const stsd = findPath(b, mdia, ['minf', 'stbl', 'stsd']);
  let sampleEntry = '';
  let codec = '';
  let width = Math.round(tkhdWidth);
  let height = Math.round(tkhdHeight);
  let hevc: HevcConfig | undefined;
  let configRecord: Uint8Array | undefined;
  let audio: TrackInfo['audio'];
  if (stsd) {
    const sr = new Reader(b, ...body(stsd));
    sr.fullBox();
    const count = sr.u32();
    if (count > 0) {
      const entry = readBoxHeader(b, sr.pos, stsd.end, true);
      if (!entry) throw new Mp4ParseError('truncated sample entry');
      sampleEntry = entry.type;
      codec = sampleEntry;
      const eb = entry.start + entry.headerSize;
      if (kind === 'video') {
        const er = new Reader(b, eb, entry.end);
        er.skip(6 + 2 + 16);
        width = er.u16();
        height = er.u16();
        const childStart = eb + 78;
        if (childStart <= entry.end) {
          for (const c of iterBoxes(b, childStart, entry.end)) {
            if (c.type === 'hvcC') {
              configRecord = b.slice(c.start + c.headerSize, c.end);
              hevc = parseHvcC(configRecord);
              codec = hevcCodecString(sampleEntry, hevc);
            } else if (c.type === 'avcC') {
              configRecord = b.slice(c.start + c.headerSize, c.end);
              codec = avcCodecStringFromAvcC(configRecord, sampleEntry);
            }
          }
        }
      } else if (kind === 'audio') {
        const ar = new Reader(b, eb, entry.end);
        ar.skip(6 + 2 + 8);
        const channels = ar.u16();
        ar.skip(2 + 2 + 2);
        const sampleRate = ar.u32() >>> 16;
        audio = { channels, sampleRate };
        if (sampleEntry === 'mp4a') codec = mp4aCodecString(b, eb + 28, entry.end);
        else if (sampleEntry === 'Opus') codec = 'opus';
      }
    }
  }

  const edts = findBox(b, ...body(trak), 'edts');
  return {
    id,
    kind,
    handler,
    timescale,
    sampleEntry,
    codec,
    width,
    height,
    hevc,
    configRecord,
    trakBox: b.slice(trak.start, trak.end),
    edtsBox: edts ? b.slice(edts.start, edts.end) : undefined,
    audio,
  };
}

/** Derive "mp4a.40.N" from the esds of an mp4a sample entry. */
function mp4aCodecString(b: Uint8Array, start: number, end: number): string {
  try {
    const esds = findBox(b, start, end, 'esds');
    if (!esds) return 'mp4a.40.2';
    const r = new Reader(b, esds.start + esds.headerSize, esds.end);
    r.fullBox();
    const readDesc = () => {
      const tag = r.u8();
      let len = 0;
      for (let i = 0; i < 4; i++) {
        const c = r.u8();
        len = (len << 7) | (c & 0x7f);
        if (!(c & 0x80)) break;
      }
      return { tag, len };
    };
    let d = readDesc();
    if (d.tag !== 3) return 'mp4a.40.2';
    r.skip(2);
    const f = r.u8();
    if (f & 0x80) r.skip(2);
    if (f & 0x40) r.skip(r.u8());
    if (f & 0x20) r.skip(2);
    d = readDesc();
    if (d.tag !== 4) return 'mp4a.40.2';
    const oti = r.u8();
    r.skip(12);
    d = readDesc();
    if (d.tag !== 5 || oti !== 0x40) return `mp4a.${oti.toString(16)}`;
    let aot = r.u8() >> 3;
    if (aot === 31) aot = 32 + ((r.u8() >> 2) & 0x3f);
    return `mp4a.40.${aot}`;
  } catch {
    return 'mp4a.40.2';
  }
}

export function parseMoov(b: Uint8Array, moov: BoxHeader): InitSegmentInfo {
  const [s, e] = body(moov);
  const mvhd = findBox(b, s, e, 'mvhd');
  let movieTimescale = 1000;
  if (mvhd) {
    const r = new Reader(b, ...body(mvhd));
    const { version } = r.fullBox();
    r.skip(version === 1 ? 16 : 8);
    movieTimescale = r.u32() || 1000;
  }
  const tracks = findBoxes(b, s, e, 'trak').map((t) => parseTrak(b, t));
  const mvex = findBox(b, s, e, 'mvex');
  if (mvex) {
    for (const trex of findBoxes(b, ...body(mvex), 'trex')) {
      const r = new Reader(b, ...body(trex));
      r.fullBox();
      const trackId = r.u32();
      const t = tracks.find((x) => x.id === trackId);
      if (!t) continue;
      t.trex = {
        sampleDescriptionIndex: r.u32(),
        duration: r.u32(),
        size: r.u32(),
        flags: r.u32(),
      };
      t.trexBox = b.slice(trex.start, trex.end);
    }
  }
  return { movieTimescale, tracks, fragmented: !!mvex };
}

/**
 * Parse one moof box. `mdatStart`/`mdatEnd` delimit the data the trun offsets
 * point into; offsets are resolved relative to `moof.start` in `b` (the
 * default-base-is-moof convention used by MSE byte streams).
 */
export function parseMoof(b: Uint8Array, moof: BoxHeader, init: InitSegmentInfo): Fragment {
  const [s, e] = body(moof);
  const mfhd = findBox(b, s, e, 'mfhd');
  let sequenceNumber = 0;
  if (mfhd) {
    const r = new Reader(b, ...body(mfhd));
    r.fullBox();
    sequenceNumber = r.u32();
  }
  const samples: Sample[] = [];
  const baseDecodeTimes = new Map<number, number>();
  // End of the previous track fragment's data (ISO 14496-12 8.8.7.1).
  let prevTrafEnd = moof.start;
  for (const traf of findBoxes(b, s, e, 'traf')) {
    const [ts, te] = body(traf);
    const tfhd = findBox(b, ts, te, 'tfhd');
    if (!tfhd) throw new Mp4ParseError('traf without tfhd');
    const hr = new Reader(b, ...body(tfhd));
    const { flags: tff } = hr.fullBox();
    const trackId = hr.u32();
    const track = init.tracks.find((t) => t.id === trackId);
    let baseOffset = tff & 0x20000 ? moof.start : prevTrafEnd;
    if (tff & 0x1) {
      // Absolute file offsets are meaningless for an MSE byte stream; we
      // interpret them relative to the buffer holding this moof.
      baseOffset = hr.u64();
    }
    if (tff & 0x2) hr.u32();
    let defDuration = track?.trex?.duration ?? 0;
    let defSize = track?.trex?.size ?? 0;
    let defFlags = track?.trex?.flags ?? 0;
    if (tff & 0x8) defDuration = hr.u32();
    if (tff & 0x10) defSize = hr.u32();
    if (tff & 0x20) defFlags = hr.u32();

    let dts = 0;
    const tfdt = findBox(b, ts, te, 'tfdt');
    if (tfdt) {
      const r = new Reader(b, ...body(tfdt));
      const { version } = r.fullBox();
      dts = version === 1 ? r.u64() : r.u32();
      baseDecodeTimes.set(trackId, dts);
    }

    let firstTrun = true;
    let nextDataOffset = baseOffset;
    for (const trun of findBoxes(b, ts, te, 'trun')) {
      const r = new Reader(b, ...body(trun));
      const { version, flags } = r.fullBox();
      const count = r.u32();
      if (count > 1_000_000) throw new Mp4ParseError('implausible sample count');
      let dataOffset: number;
      if (flags & 0x1) dataOffset = baseOffset + r.i32();
      else dataOffset = firstTrun ? baseOffset : nextDataOffset;
      firstTrun = false;
      const firstFlags = flags & 0x4 ? r.u32() : undefined;
      for (let i = 0; i < count; i++) {
        const duration = flags & 0x100 ? r.u32() : defDuration;
        const size = flags & 0x200 ? r.u32() : defSize;
        let sflags = flags & 0x400 ? r.u32() : defFlags;
        if (i === 0 && firstFlags !== undefined) sflags = firstFlags;
        const cto = flags & 0x800 ? (version === 0 ? r.u32() : r.i32()) : 0;
        if (dataOffset < 0 || dataOffset + size > b.length) {
          throw new Mp4ParseError(`sample data out of range (track ${trackId})`);
        }
        samples.push({
          trackId,
          dts,
          pts: dts + cto,
          duration,
          cto,
          isSync: flagsIsSync(sflags),
          flags: sflags,
          data: b.subarray(dataOffset, dataOffset + size),
        });
        dts += duration;
        dataOffset += size;
      }
      nextDataOffset = dataOffset;
    }
    prevTrafEnd = nextDataOffset;
  }
  return { sequenceNumber, baseDecodeTimes, samples };
}

// ------------------------------------------------------------ streaming parse

export type StreamEvent =
  | { type: 'init'; info: InitSegmentInfo; raw: Uint8Array }
  | { type: 'fragment'; fragment: Fragment; raw: Uint8Array }
  | { type: 'other'; boxType: string; raw: Uint8Array };

/**
 * Incremental fMP4 parser for MSE byte streams: accepts arbitrarily chunked
 * appends and emits complete init segments and moof+mdat pairs.
 */
export class Fmp4StreamParser {
  private pending: Uint8Array = new Uint8Array(0);
  private init: InitSegmentInfo | undefined;
  private readonly maxPending: number;

  constructor(opts: { maxPendingBytes?: number } = {}) {
    this.maxPending = opts.maxPendingBytes ?? 64 * 1024 * 1024;
  }

  get initInfo(): InitSegmentInfo | undefined {
    return this.init;
  }

  /** Reset partial-box state (MSE abort / segment parser reset). */
  resetParser(): void {
    this.pending = new Uint8Array(0);
  }

  pendingBytes(): number {
    return this.pending.length;
  }

  /** Remove and return bytes of any incomplete trailing box. */
  takePending(): Uint8Array {
    const p = this.pending.slice();
    this.pending = new Uint8Array(0);
    return p;
  }

  push(chunk: Uint8Array): StreamEvent[] {
    const buf = this.pending.length ? concatBytes([this.pending, chunk]) : chunk.slice();
    const events: StreamEvent[] = [];
    let o = 0;
    while (o < buf.length) {
      const h = readBoxHeader(buf, o, buf.length, true);
      if (!h) break;
      if (h.type === 'moov') {
        this.init = parseMoov(buf, h);
        events.push({ type: 'init', info: this.init, raw: buf.subarray(o, h.end) });
        o = h.end;
      } else if (h.type === 'moof') {
        // Need the following mdat as well.
        const m = readBoxHeader(buf, h.end, buf.length, true);
        if (!m) break;
        if (m.type !== 'mdat') throw new Mp4ParseError(`expected mdat after moof, got ${m.type}`);
        if (!this.init) throw new Mp4ParseError('media segment before init segment');
        const frag = parseMoof(buf, h, this.init);
        events.push({ type: 'fragment', fragment: frag, raw: buf.subarray(o, m.end) });
        o = m.end;
      } else {
        events.push({ type: 'other', boxType: h.type, raw: buf.subarray(o, h.end) });
        o = h.end;
      }
    }
    this.pending = buf.subarray(o);
    if (this.pending.length > this.maxPending) {
      throw new Mp4ParseError('incomplete box exceeds buffer limit');
    }
    return events;
  }
}

// --------------------------------------------------------- progressive files

export interface ProgressiveFile {
  info: InitSegmentInfo;
  samples: Map<number, Sample[]>;
}

/** Demux a complete non-fragmented MP4 (e.g. a Protect export). */
export function demuxProgressive(b: Uint8Array): ProgressiveFile {
  const moov = findBox(b, 0, b.length, 'moov');
  if (!moov) throw new Mp4ParseError('no moov box');
  const info = parseMoov(b, moov);
  const samples = new Map<number, Sample[]>();
  for (const t of info.tracks) {
    const trak = findBoxes(b, moov.start + moov.headerSize, moov.end, 'trak').find((tr) => {
      const tk = findBox(b, tr.start + tr.headerSize, tr.end, 'tkhd');
      if (!tk) return false;
      const r = new Reader(b, tk.start + tk.headerSize, tk.end);
      const { version } = r.fullBox();
      r.skip(version === 1 ? 16 : 8);
      return r.u32() === t.id;
    });
    const stbl = trak && findPath(b, trak, ['mdia', 'minf', 'stbl']);
    if (!stbl) continue;
    samples.set(t.id, readSampleTable(b, stbl, t.id));
  }
  return { info, samples };
}

function readSampleTable(b: Uint8Array, stbl: BoxHeader, trackId: number): Sample[] {
  const [s, e] = body(stbl);
  const get = (t: string) => findBox(b, s, e, t);
  const stsz = get('stsz') ?? get('stz2');
  const stts = get('stts');
  const stsc = get('stsc');
  const stco = get('stco') ?? get('co64');
  if (!stsz || !stts || !stsc || !stco) return [];

  // sizes
  const sizes: number[] = [];
  {
    const r = new Reader(b, ...body(stsz));
    r.fullBox();
    if (stsz.type === 'stsz') {
      const fixed = r.u32();
      const count = r.u32();
      if (count > 10_000_000) throw new Mp4ParseError('implausible sample count');
      for (let i = 0; i < count; i++) sizes.push(fixed || r.u32());
    } else {
      r.skip(3);
      const fieldSize = r.u8();
      const count = r.u32();
      for (let i = 0; i < count; i++) {
        if (fieldSize === 16) sizes.push(r.u16());
        else if (fieldSize === 8) sizes.push(r.u8());
        else {
          const v = r.u8();
          sizes.push(v >> 4);
          if (++i < count) sizes.push(v & 15);
        }
      }
    }
  }
  const n = sizes.length;
  // durations
  const durations: number[] = [];
  {
    const r = new Reader(b, ...body(stts));
    r.fullBox();
    const entries = r.u32();
    for (let i = 0; i < entries && durations.length < n; i++) {
      const count = r.u32();
      const delta = r.u32();
      for (let j = 0; j < count && durations.length < n; j++) durations.push(delta);
    }
    while (durations.length < n) durations.push(durations[durations.length - 1] ?? 0);
  }
  // composition offsets
  const ctos = new Array<number>(n).fill(0);
  const ctts = get('ctts');
  if (ctts) {
    const r = new Reader(b, ...body(ctts));
    const { version } = r.fullBox();
    const entries = r.u32();
    let k = 0;
    for (let i = 0; i < entries && k < n; i++) {
      const count = r.u32();
      const off = version === 0 ? r.u32() : r.i32();
      for (let j = 0; j < count && k < n; j++) ctos[k++] = off;
    }
  }
  // sync samples
  let sync: Set<number> | undefined;
  const stss = get('stss');
  if (stss) {
    sync = new Set();
    const r = new Reader(b, ...body(stss));
    r.fullBox();
    const entries = r.u32();
    for (let i = 0; i < entries; i++) sync.add(r.u32() - 1);
  }
  // chunk offsets
  const chunkOffsets: number[] = [];
  {
    const r = new Reader(b, ...body(stco));
    r.fullBox();
    const entries = r.u32();
    for (let i = 0; i < entries; i++) chunkOffsets.push(stco.type === 'co64' ? r.u64() : r.u32());
  }
  // sample-to-chunk
  const stscEntries: { firstChunk: number; perChunk: number }[] = [];
  {
    const r = new Reader(b, ...body(stsc));
    r.fullBox();
    const entries = r.u32();
    for (let i = 0; i < entries; i++) {
      const firstChunk = r.u32();
      const perChunk = r.u32();
      r.u32();
      stscEntries.push({ firstChunk, perChunk });
    }
  }
  const out: Sample[] = [];
  let sampleIdx = 0;
  let dts = 0;
  for (let ci = 0; ci < chunkOffsets.length && sampleIdx < n; ci++) {
    const chunkNo = ci + 1;
    let perChunk = 0;
    for (const en of stscEntries) if (en.firstChunk <= chunkNo) perChunk = en.perChunk;
    let off = chunkOffsets[ci]!;
    for (let k = 0; k < perChunk && sampleIdx < n; k++) {
      const size = sizes[sampleIdx]!;
      if (off + size > b.length) throw new Mp4ParseError('sample data out of range');
      const isSync = sync ? sync.has(sampleIdx) : true;
      const cto = ctos[sampleIdx]!;
      out.push({
        trackId,
        dts,
        pts: dts + cto,
        duration: durations[sampleIdx]!,
        cto,
        isSync,
        flags: isSync ? SYNC_SAMPLE_FLAGS : NON_SYNC_SAMPLE_FLAGS,
        data: b.subarray(off, off + size),
      });
      dts += durations[sampleIdx]!;
      off += size;
      sampleIdx++;
    }
  }
  return out;
}

// ------------------------------------------------------------------ NAL utils

/** Split a length-prefixed sample into NAL unit views. */
export function splitLengthPrefixed(sample: Uint8Array, lengthSize: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  let o = 0;
  while (o + lengthSize <= sample.length) {
    let len = 0;
    for (let i = 0; i < lengthSize; i++) len = len * 256 + sample[o + i]!;
    o += lengthSize;
    if (len === 0) continue;
    if (o + len > sample.length) throw new Mp4ParseError('NAL length exceeds sample');
    out.push(sample.subarray(o, o + len));
    o += len;
  }
  return out;
}

/** Split an Annex-B byte stream into NAL units (start codes removed). */
export function splitAnnexB(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let i = 0;
  let start = -1;
  const n = b.length;
  while (i + 2 < n) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
      if (start >= 0) {
        let end = i;
        if (end > start && b[end - 1] === 0) end--; // 4-byte start code
        out.push(b.subarray(start, end));
      }
      i += 3;
      start = i;
    } else i++;
  }
  if (start >= 0 && start < n) out.push(b.subarray(start, n));
  return out.filter((x) => x.length > 0);
}

export function hevcNalType(nal: Uint8Array): number {
  return (nal[0]! >> 1) & 0x3f;
}

/** IRAP pictures (BLA/IDR/CRA, types 16..23) are random access points. */
export function hevcIsIrap(nalType: number): boolean {
  return nalType >= 16 && nalType <= 23;
}
