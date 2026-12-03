// Codec string and decoder configuration record helpers (RFC 6381,
// ISO/IEC 14496-15). Pure functions shared by page, worker and UI code.

import { Mp4ParseError, Reader } from '../../media/demuxing/mp4-boxes';

export interface ParsedMime {
  /** e.g. "video/mp4" (lower-cased, no parameters). */
  container: string;
  /** Individual codec strings from the codecs="..." parameter. */
  codecs: string[];
}

export function parseMime(type: string): ParsedMime {
  const [base = '', ...params] = String(type).split(';');
  const container = base.trim().toLowerCase();
  let codecs: string[] = [];
  for (const p of params) {
    const m = /^\s*codecs\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;]*))\s*$/i.exec(p);
    if (m) {
      const list = m[1] ?? m[2] ?? m[3] ?? '';
      codecs = list
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
    }
  }
  return { container, codecs };
}

export function formatMime(p: ParsedMime): string {
  return p.codecs.length ? `${p.container}; codecs="${p.codecs.join(',')}"` : p.container;
}

export function isHevcCodec(codec: string): boolean {
  return /^(hvc1|hev1|hvc2|hev2|dvh1|dvhe)(\.|$)/i.test(codec.trim());
}

export function isAvcCodec(codec: string): boolean {
  return /^(avc1|avc3)(\.|$)/i.test(codec.trim());
}

export function isAv1Codec(codec: string): boolean {
  return /^av01(\.|$)/i.test(codec.trim());
}

/** True when a MIME type names an HEVC video codec. */
export function mimeHasHevc(type: string): boolean {
  return parseMime(type).codecs.some(isHevcCodec);
}

export type VideoCodecFamily = 'hevc' | 'avc' | 'av1' | 'vp9' | 'other';

export function codecFamily(codec: string): VideoCodecFamily {
  if (isHevcCodec(codec)) return 'hevc';
  if (isAvcCodec(codec)) return 'avc';
  if (isAv1Codec(codec)) return 'av1';
  if (/^vp0?9/i.test(codec)) return 'vp9';
  return 'other';
}

// ---------------------------------------------------------------- HEVC (hvcC)

export interface HevcConfig {
  profileSpace: number;
  tierFlag: number;
  profileIdc: number;
  profileCompatibilityFlags: number;
  constraintIndicatorFlags: Uint8Array; // 6 bytes
  levelIdc: number;
  chromaFormatIdc: number;
  bitDepthLuma: number;
  bitDepthChroma: number;
  /** NAL length field size in bytes (1, 2 or 4). */
  lengthSize: number;
  /** Parameter set NAL units (VPS, SPS, PPS, SEI) in hvcC order. */
  parameterSets: Uint8Array[];
}

export function parseHvcC(body: Uint8Array): HevcConfig {
  const r = new Reader(body);
  const version = r.u8();
  if (version !== 1) throw new Mp4ParseError(`unsupported hvcC version ${version}`);
  const b1 = r.u8();
  const profileSpace = b1 >> 6;
  const tierFlag = (b1 >> 5) & 1;
  const profileIdc = b1 & 0x1f;
  const profileCompatibilityFlags = r.u32();
  const constraintIndicatorFlags = r.bytesView(6).slice();
  const levelIdc = r.u8();
  r.u16(); // min_spatial_segmentation_idc
  r.u8(); // parallelismType
  const chromaFormatIdc = r.u8() & 3;
  const bitDepthLuma = (r.u8() & 7) + 8;
  const bitDepthChroma = (r.u8() & 7) + 8;
  r.u16(); // avgFrameRate
  const b2 = r.u8();
  const lengthSize = (b2 & 3) + 1;
  if (lengthSize === 3) throw new Mp4ParseError('invalid hvcC NAL length size 3');
  const numArrays = r.u8();
  const parameterSets: Uint8Array[] = [];
  for (let i = 0; i < numArrays; i++) {
    r.u8(); // array_completeness | reserved | NAL_unit_type
    const numNalus = r.u16();
    for (let j = 0; j < numNalus; j++) {
      const len = r.u16();
      parameterSets.push(r.bytesView(len).slice());
    }
  }
  return {
    profileSpace,
    tierFlag,
    profileIdc,
    profileCompatibilityFlags,
    constraintIndicatorFlags,
    levelIdc,
    chromaFormatIdc,
    bitDepthLuma,
    bitDepthChroma,
    lengthSize,
    parameterSets,
  };
}

function reverseBits32(v: number): number {
  let r = 0;
  for (let i = 0; i < 32; i++) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  return r >>> 0;
}

/** RFC 6381 / ISO 14496-15 Annex E codec string, e.g. "hvc1.1.6.L93.B0". */
export function hevcCodecString(sampleEntry: string, c: HevcConfig): string {
  const space = ['', 'A', 'B', 'C'][c.profileSpace] ?? '';
  const compat = reverseBits32(c.profileCompatibilityFlags).toString(16).toUpperCase();
  const tier = c.tierFlag ? 'H' : 'L';
  const cons = Array.from(c.constraintIndicatorFlags);
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  const consStr = cons.map((b) => '.' + b.toString(16).toUpperCase()).join('');
  return `${sampleEntry}.${space}${c.profileIdc}.${compat}.${tier}${c.levelIdc}${consStr}`;
}

export function hevcProfileName(c: Pick<HevcConfig, 'profileIdc' | 'profileCompatibilityFlags'>): string {
  const p = c.profileIdc;
  const compat = (bit: number) => (c.profileCompatibilityFlags >>> (31 - bit)) & 1;
  if (p === 1 || compat(1)) return 'Main';
  if (p === 2 || compat(2)) return 'Main 10';
  if (p === 3 || compat(3)) return 'Main Still Picture';
  if (p === 4) return 'Range Extensions';
  return `Profile ${p}`;
}

// ---------------------------------------------------------------- AVC (avcC)

export function avcCodecStringFromAvcC(avcC: Uint8Array, sampleEntry = 'avc1'): string {
  if (avcC.length < 4 || avcC[0] !== 1) throw new Mp4ParseError('invalid avcC');
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
  return `${sampleEntry}.${hex(avcC[1]!)}${hex(avcC[2]!)}${hex(avcC[3]!)}`;
}

/** Smallest H.264 level that fits a coded size and frame rate (Table A-1). */
export function avcLevelFor(width: number, height: number, fps: number): number {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbps = mbs * Math.max(1, fps);
  const table: [number, number, number][] = [
    // level, max frame size (MBs), max MB/s
    [30, 1620, 40500],
    [31, 3600, 108000],
    [32, 5120, 216000],
    [40, 8192, 245760],
    [42, 8704, 522240],
    [50, 22080, 589824],
    [51, 36864, 983040],
    [52, 36864, 2073600],
    [60, 139264, 4177920],
    [61, 139264, 8355840],
    [62, 139264, 16711680],
  ];
  for (const [level, maxFs, maxMbps] of table) if (mbs <= maxFs && mbps <= maxMbps) return level;
  return 62;
}

/** Candidate H.264 codec strings, best first: High, Main, Constrained Baseline. */
export function avcCandidates(width: number, height: number, fps: number): string[] {
  const lvl = avcLevelFor(width, height, fps).toString(16).padStart(2, '0').toUpperCase();
  return [`avc1.6400${lvl}`, `avc1.4D00${lvl}`, `avc1.42E0${lvl}`];
}
