import { describe, expect, it } from 'vitest';
import {
  avcCandidates,
  avcLevelFor,
  hevcProfileName,
  isHevcCodec,
  mimeHasHevc,
  parseMime,
} from '../../src/codecs/detection/codec-strings';
import { Mp4ParseError, readBoxHeader } from '../../src/media/demuxing/mp4-boxes';
import { Fmp4StreamParser, type Sample, demuxProgressive, splitLengthPrefixed } from '../../src/media/demuxing/mp4-demuxer';
import { buildInitSegment, buildMediaSegment } from '../../src/media/muxing/fmp4-muxer';
import { fixture } from './helpers';

function parseAll(bytes: Uint8Array, chunk = Infinity) {
  const p = new Fmp4StreamParser();
  const events = [];
  for (let o = 0; o < bytes.length; o += chunk) {
    events.push(...p.push(bytes.subarray(o, Math.min(bytes.length, o + chunk))));
  }
  return { events, pending: p.pendingBytes() };
}

describe('codec strings', () => {
  it('parses MIME codecs parameters', () => {
    expect(parseMime('video/mp4; codecs="hvc1.1.6.L93.B0, mp4a.40.2"')).toEqual({
      container: 'video/mp4',
      codecs: ['hvc1.1.6.L93.B0', 'mp4a.40.2'],
    });
    expect(parseMime("video/mp4;codecs='hev1.1.6.L120.90'").codecs).toEqual(['hev1.1.6.L120.90']);
    expect(mimeHasHevc('video/mp4; codecs="avc1.640028"')).toBe(false);
    expect(mimeHasHevc('video/mp4; codecs="hev1.2.4.L153.B0"')).toBe(true);
    expect(isHevcCodec('HVC1')).toBe(true);
    expect(isHevcCodec('hvc')).toBe(false);
  });

  it('picks H.264 levels that fit the resolution', () => {
    expect(avcLevelFor(640, 360, 30)).toBe(30);
    expect(avcLevelFor(1920, 1080, 30)).toBe(40);
    expect(avcLevelFor(3840, 2160, 30)).toBe(51);
    expect(avcCandidates(1920, 1080, 30)).toEqual(['avc1.640028', 'avc1.4D0028', 'avc1.42E028']);
  });
});

describe('fMP4 demuxer', () => {
  it('reads tracks, HEVC config and codec strings from the init segment', () => {
    const { events } = parseAll(fixture('av-hvc1-640x360.mp4'));
    const init = events.find((e) => e.type === 'init');
    expect(init?.type).toBe('init');
    if (init?.type !== 'init') return;
    const [v, a] = init.info.tracks;
    expect(v!.kind).toBe('video');
    expect(v!.sampleEntry).toBe('hvc1');
    expect(v!.codec).toMatch(/^hvc1\.1\.6\.L\d+\.[0-9A-F]+/);
    expect(hevcProfileName(v!.hevc!)).toBe('Main');
    expect([v!.width, v!.height]).toEqual([640, 360]);
    expect(v!.hevc!.lengthSize).toBe(4);
    expect(v!.hevc!.parameterSets.length).toBeGreaterThanOrEqual(3);
    expect(a!.kind).toBe('audio');
    expect(a!.codec).toBe('mp4a.40.2');
    expect(a!.audio).toEqual({ channels: 1, sampleRate: 48000 });
  });

  it('extracts all samples with consistent timestamps, independent of chunking', () => {
    const bytes = fixture('av-hvc1-640x360.mp4');
    const whole = parseAll(bytes);
    const frags = whole.events.flatMap((e) => (e.type === 'fragment' ? e.fragment.samples : []));
    const video = frags.filter((s) => s.trackId === 1);
    expect(video).toHaveLength(120); // 4 s @ 30 fps
    expect(video[0]!.isSync).toBe(true);
    expect(video.filter((s) => s.isSync)).toHaveLength(4); // keyint=30
    for (let i = 1; i < video.length; i++) expect(video[i]!.dts).toBe(video[i - 1]!.dts + video[i - 1]!.duration);
    for (const chunk of [1, 7, 1000, 65536]) {
      const r = parseAll(bytes, chunk);
      const s = r.events.flatMap((e) => (e.type === 'fragment' ? e.fragment.samples : []));
      expect(s.map((x) => [x.trackId, x.pts, x.data.length])).toEqual(frags.map((x) => [x.trackId, x.pts, x.data.length]));
      expect(r.pending).toBe(0);
    }
  });

  it('splits length-prefixed samples into NAL units', () => {
    const { events } = parseAll(fixture('live-hvc1-640x360.mp4'));
    const s = events.flatMap((e) => (e.type === 'fragment' ? e.fragment.samples : []))[0]!;
    const nals = splitLengthPrefixed(s.data, 4);
    expect(nals.length).toBeGreaterThan(0);
    const total = nals.reduce((a, n) => a + n.length + 4, 0);
    expect(total).toBe(s.data.length);
  });

  it('demuxes progressive (export-style) MP4 files', () => {
    const f = demuxProgressive(fixture('export-hvc1-640x360.mp4'));
    expect(f.info.fragmented).toBe(false);
    const v = f.samples.get(1)!;
    expect(v).toHaveLength(60);
    expect(v.filter((s) => s.isSync).length).toBe(2);
  });

  it('rejects malformed boxes instead of over-reading', () => {
    const bad = new Uint8Array([0, 0, 0, 4, 0x6d, 0x6f, 0x6f, 0x76]);
    expect(() => readBoxHeader(bad, 0)).toThrow(Mp4ParseError);
    const huge = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x6d, 0x64, 0x61, 0x74]);
    expect(() => readBoxHeader(huge, 0)).toThrow(/size limit/);
    // moof whose trun points outside the buffer
    const bytes = fixture('live-hvc1-640x360.mp4').slice();
    const p = new Fmp4StreamParser();
    const firstMoof = findType(bytes, 'moof');
    p.push(bytes.subarray(0, firstMoof));
    const trun = findType(bytes, 'trun', firstMoof);
    // point the first trun's data_offset (hdr 8 + ver/flags 4 + count 4) far outside the buffer
    expect(bytes[trun + 11]! & 1).toBe(1); // data-offset-present
    new DataView(bytes.buffer).setInt32(trun + 16, 0x7ffffff0);
    expect(() => p.push(bytes.subarray(firstMoof))).toThrow(Mp4ParseError);
  });
});

function findType(b: Uint8Array, type: string, from = 0) {
  for (let i = from; i < b.length - 4; i++) {
    if (String.fromCharCode(b[i]!, b[i + 1]!, b[i + 2]!, b[i + 3]!) === type) return i - 4;
  }
  throw new Error(`no ${type}`);
}

describe('fMP4 muxer', () => {
  it('round-trips through the demuxer with an avc1 track and pass-through audio', () => {
    const src = parseAll(fixture('av-hvc1-640x360.mp4')).events;
    const init = src.find((e) => e.type === 'init');
    if (init?.type !== 'init') throw new Error('no init');
    const audio = init.info.tracks.filter((t) => t.kind === 'audio');
    const avcC = new Uint8Array([1, 0x64, 0, 0x1e, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x1e, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80]);
    const initOut = buildInitSegment(1000, { trackId: 1, timescale: 15360, width: 640, height: 360, avcC }, audio);
    const audioSamples = src
      .flatMap((e) => (e.type === 'fragment' ? e.fragment.samples : []))
      .filter((s) => s.trackId === 2)
      .slice(0, 10);
    const media = buildMediaSegment(7, [
      {
        trackId: 1,
        baseDecodeTime: 512,
        samples: [
          { duration: 512, cto: 0, flags: 0x02000000, data: new Uint8Array([0, 0, 0, 1, 0x65]) },
          { duration: 512, cto: 0, flags: 0x01010000, data: new Uint8Array([0, 0, 0, 2, 0x41, 9]) },
        ],
      },
      {
        trackId: 2,
        baseDecodeTime: audioSamples[0]!.dts,
        samples: audioSamples.map((s) => ({ duration: s.duration, cto: s.cto, flags: s.flags, data: s.data })),
      },
    ]);
    const { events } = parseAll(new Uint8Array([...initOut, ...media]));
    const i2 = events.find((e) => e.type === 'init');
    if (i2?.type !== 'init') throw new Error('no init');
    expect(i2.info.tracks.map((t) => [t.id, t.codec])).toEqual([
      [1, 'avc1.64001E'],
      [2, 'mp4a.40.2'],
    ]);
    const frag = events.find((e) => e.type === 'fragment');
    if (frag?.type !== 'fragment') throw new Error('no fragment');
    expect(frag.fragment.sequenceNumber).toBe(7);
    const v: Sample[] = frag.fragment.samples.filter((s) => s.trackId === 1);
    expect(v.map((s) => [s.pts, s.isSync, s.data.length])).toEqual([
      [512, true, 5],
      [1024, false, 6],
    ]);
    const a = frag.fragment.samples.filter((s) => s.trackId === 2);
    expect(a.map((s) => Array.from(s.data))).toEqual(audioSamples.map((s) => Array.from(s.data)));
    expect(a.map((s) => s.pts)).toEqual(audioSamples.map((s) => s.pts));
  });
});

describe('transport trace', async () => {
  const { sdpVideoCodecs } = await import('../../src/protect/detection/transport-trace');
  it('extracts video codec names from SDP, ignoring audio and repair codecs', () => {
    const sdp = [
      'v=0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=rtpmap:111 opus/48000/2',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
      'a=rtpmap:96 H265/90000',
      'a=rtpmap:97 rtx/90000',
      'a=rtpmap:98 H264/90000',
      '',
    ].join('\r\n');
    expect(sdpVideoCodecs(sdp)).toEqual(['H265', 'H264']);
    expect(sdpVideoCodecs('v=0\r\nm=audio 9 RTP 0\r\na=rtpmap:0 PCMU/8000\r\n')).toEqual([]);
  });
});

describe('transport trace helpers', async () => {
  const { sdpSections, findMp4Signature } = await import('../../src/protect/detection/transport-trace');
  it('lists SDP media sections', () => {
    expect(sdpSections('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nm=video 9 RTP 96\r\n')).toEqual(['application', 'video']);
  });
  it('finds MP4 boxes behind a small framing header', () => {
    const b = new Uint8Array(32);
    b.set([0, 0, 0, 1], 0); // 4-byte frame header
    b.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70], 4); // size + 'ftyp'
    expect(findMp4Signature(b)).toBe('ftyp at byte 8');
    expect(findMp4Signature(new Uint8Array([0x30, 0x10, 0, 4, 77, 81, 84, 84]))).toBeNull(); // MQTT CONNECT
  });
});
