// ISO BMFF (MP4) box reading primitives.
//
// Every read is bounds-checked: media arrives from the network and must be
// treated as untrusted input. Malformed boxes throw Mp4ParseError instead of
// reading out of range or looping forever.

export class Mp4ParseError extends Error {
  override name = 'Mp4ParseError';
}

/** Upper bound for any single box we are willing to buffer (256 MiB). */
export const MAX_BOX_SIZE = 256 * 1024 * 1024;

export interface BoxHeader {
  type: string;
  /** Offset of the first byte of the box (its size field). */
  start: number;
  /** Size of the header (8, 16, or 24/32 with uuid). */
  headerSize: number;
  /** Total box size including header. */
  size: number;
  /** Offset one past the last byte of the box. */
  end: number;
}

export function fourcc(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);
}

export function fourccBytes(type: string): number[] {
  if (type.length !== 4) throw new Error(`bad fourcc ${type}`);
  return [type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)];
}

/**
 * Read a box header at `offset`. Returns null when fewer bytes than the header
 * (or, if `requireComplete`, the whole box) are available in `[offset, limit)`.
 */
export function readBoxHeader(
  b: Uint8Array,
  offset: number,
  limit: number = b.length,
  requireComplete = true,
): BoxHeader | null {
  if (limit - offset < 8) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let size = dv.getUint32(offset);
  const type = fourcc(b, offset + 4);
  let headerSize = 8;
  if (size === 1) {
    if (limit - offset < 16) return null;
    const hi = dv.getUint32(offset + 8);
    const lo = dv.getUint32(offset + 12);
    if (hi > 0x1fffff) throw new Mp4ParseError(`box ${type} too large`);
    size = hi * 0x100000000 + lo;
    headerSize = 16;
  } else if (size === 0) {
    // Box extends to the end of the enclosing container / file.
    size = limit - offset;
  }
  if (type === 'uuid') headerSize += 16;
  if (size < headerSize) throw new Mp4ParseError(`box ${JSON.stringify(type)} has invalid size ${size}`);
  if (size > MAX_BOX_SIZE) throw new Mp4ParseError(`box ${type} exceeds size limit (${size})`);
  const end = offset + size;
  if (requireComplete && end > limit) return null;
  return { type, start: offset, headerSize, size, end };
}

/** Iterate child boxes in `[start, end)`. Throws on truncated children. */
export function* iterBoxes(b: Uint8Array, start: number, end: number): Generator<BoxHeader> {
  let o = start;
  let guard = 0;
  while (o + 8 <= end) {
    const h = readBoxHeader(b, o, end, false);
    if (!h) break;
    if (h.end > end) throw new Mp4ParseError(`box ${h.type} overruns its container`);
    yield h;
    o = h.end;
    if (++guard > 100000) throw new Mp4ParseError('too many boxes');
  }
}

export function findBox(b: Uint8Array, start: number, end: number, type: string): BoxHeader | undefined {
  for (const h of iterBoxes(b, start, end)) if (h.type === type) return h;
  return undefined;
}

export function findBoxes(b: Uint8Array, start: number, end: number, type: string): BoxHeader[] {
  const out: BoxHeader[] = [];
  for (const h of iterBoxes(b, start, end)) if (h.type === type) out.push(h);
  return out;
}

/** Follow a path of nested container boxes, e.g. ['mdia','minf','stbl']. */
export function findPath(b: Uint8Array, parent: BoxHeader, path: string[]): BoxHeader | undefined {
  let cur: BoxHeader | undefined = parent;
  for (const t of path) {
    if (!cur) return undefined;
    cur = findBox(b, cur.start + cur.headerSize, cur.end, t);
  }
  return cur;
}

/** Bounds-checked big-endian reader over a byte range. */
export class Reader {
  private dv: DataView;
  pos: number;
  constructor(
    readonly bytes: Uint8Array,
    start = 0,
    readonly end = bytes.length,
  ) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = start;
  }
  private need(n: number): void {
    if (this.pos + n > this.end || n < 0) {
      throw new Mp4ParseError(`read of ${n} bytes at ${this.pos} past end ${this.end}`);
    }
  }
  remaining(): number {
    return this.end - this.pos;
  }
  u8(): number {
    this.need(1);
    return this.dv.getUint8(this.pos++);
  }
  u16(): number {
    this.need(2);
    const v = this.dv.getUint16(this.pos);
    this.pos += 2;
    return v;
  }
  u24(): number {
    this.need(3);
    const v = (this.dv.getUint16(this.pos) << 8) | this.dv.getUint8(this.pos + 2);
    this.pos += 3;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.dv.getUint32(this.pos);
    this.pos += 4;
    return v;
  }
  i32(): number {
    this.need(4);
    const v = this.dv.getInt32(this.pos);
    this.pos += 4;
    return v;
  }
  /** 64-bit unsigned as a JS number; throws above 2^53. */
  u64(): number {
    const hi = this.u32();
    const lo = this.u32();
    if (hi > 0x1fffff) throw new Mp4ParseError('64-bit value exceeds safe integer range');
    return hi * 0x100000000 + lo;
  }
  skip(n: number): void {
    this.need(n);
    this.pos += n;
  }
  bytesView(n: number): Uint8Array {
    this.need(n);
    const v = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
  /** Read version + flags of a full box. */
  fullBox(): { version: number; flags: number } {
    const version = this.u8();
    const flags = this.u24();
    return { version, flags };
  }
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function toUint8(data: BufferSource): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data);
}
