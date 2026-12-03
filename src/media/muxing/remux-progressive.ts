// Convert a progressive (moov + sample tables) MP4 into a fragmented MP4 byte
// stream without touching sample data, so it can be fed through the same
// MSE transcoding path as live streams.

import { fourccBytes, iterBoxes, readBoxHeader } from '../demuxing/mp4-boxes';
import type { ProgressiveFile, Sample } from '../demuxing/mp4-demuxer';
import { type OutTrackRun, buildMediaSegment } from './fmp4-muxer';

const CONTAINERS = new Set(['trak', 'mdia', 'minf', 'stbl']);
const EMPTY_TABLES: Record<string, number[]> = {
  stts: [0, 0, 0, 0, 0, 0, 0, 0],
  stsc: [0, 0, 0, 0, 0, 0, 0, 0],
  stsz: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  stco: [0, 0, 0, 0, 0, 0, 0, 0],
};

function box(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(fourccBytes(type), 4);
  out.set(body, 8);
  return out;
}

function cat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Rebuild a trak box with empty sample tables (stsd kept). */
export function stripSampleTables(trak: Uint8Array): Uint8Array {
  const h = readBoxHeader(trak, 0, trak.length, true);
  if (!h) throw new Error('bad trak');
  const rebuild = (type: string, start: number, end: number): Uint8Array => {
    const parts: Uint8Array[] = [];
    for (const c of iterBoxes(trak, start, end)) {
      if (type === 'stbl') {
        if (c.type === 'stsd') parts.push(trak.slice(c.start, c.end));
        continue;
      }
      if (CONTAINERS.has(c.type)) parts.push(rebuild(c.type, c.start + c.headerSize, c.end));
      else parts.push(trak.slice(c.start, c.end));
    }
    if (type === 'stbl') for (const [t, body] of Object.entries(EMPTY_TABLES)) parts.push(box(t, new Uint8Array(body)));
    return box(type, cat(parts));
  };
  return rebuild('trak', h.start + h.headerSize, h.end);
}

function u32(v: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0);
  return b;
}

export function buildPassthroughInit(file: ProgressiveFile): Uint8Array {
  const ftyp = box('ftyp', cat([new Uint8Array(fourccBytes('iso6')), u32(0), new Uint8Array([...fourccBytes('iso6'), ...fourccBytes('isom'), ...fourccBytes('mp41')])]));
  const mvhdBody = new Uint8Array(100);
  const dv = new DataView(mvhdBody.buffer);
  dv.setUint32(12, file.info.movieTimescale);
  dv.setUint32(20, 0x00010000);
  dv.setUint16(24, 0x0100);
  const matrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
  matrix.forEach((m, i) => dv.setUint32(36 + i * 4, m));
  dv.setUint32(96, Math.max(...file.info.tracks.map((t) => t.id)) + 1);
  const traks = file.info.tracks.filter((t) => t.kind !== 'other').map((t) => stripSampleTables(t.trakBox));
  const trexes = file.info.tracks
    .filter((t) => t.kind !== 'other')
    .map((t) => box('trex', cat([u32(0), u32(t.id), u32(1), u32(0), u32(0), u32(0)])));
  const moov = box('moov', cat([box('mvhd', mvhdBody), ...traks, box('mvex', cat(trexes))]));
  return cat([ftyp, moov]);
}

/**
 * Yield fragments of roughly one video GOP (or `maxSeconds`) each, with the
 * audio that overlaps the same time range.
 */
export function* progressiveFragments(file: ProgressiveFile, maxSeconds = 2): Generator<Uint8Array> {
  const tracks = file.info.tracks.filter((t) => t.kind !== 'other');
  const video = tracks.find((t) => t.kind === 'video');
  const lead = video ?? tracks[0];
  if (!lead) return;
  const leadSamples = file.samples.get(lead.id) ?? [];
  const others = tracks.filter((t) => t !== lead).map((t) => ({ t, s: file.samples.get(t.id) ?? [], i: 0 }));
  let seq = 1;
  let i = 0;
  while (i < leadSamples.length) {
    const start = i;
    const t0 = leadSamples[i]!.dts;
    i++;
    while (
      i < leadSamples.length &&
      !(leadSamples[i]!.isSync && (leadSamples[i]!.dts - t0) / lead.timescale >= 0.5) &&
      (leadSamples[i]!.dts - t0) / lead.timescale < maxSeconds
    )
      i++;
    const chunk = leadSamples.slice(start, i);
    const endSec = i < leadSamples.length ? leadSamples[i]!.dts / lead.timescale : Infinity;
    const runs: OutTrackRun[] = [run(lead.id, chunk)];
    for (const o of others) {
      const begin = o.i;
      while (o.i < o.s.length && o.s[o.i]!.dts / o.t.timescale < endSec) o.i++;
      if (o.i > begin) runs.push(run(o.t.id, o.s.slice(begin, o.i)));
    }
    yield buildMediaSegment(seq++, runs);
  }
}

function run(trackId: number, samples: Sample[]): OutTrackRun {
  return {
    trackId,
    baseDecodeTime: samples[0]?.dts ?? 0,
    samples: samples.map((s) => ({ duration: s.duration, cto: s.cto, flags: s.flags, data: s.data })),
  };
}
