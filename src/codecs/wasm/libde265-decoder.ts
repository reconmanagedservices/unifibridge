// JavaScript driver for the libde265 WASM build (native/libde265-wasm).
//
// One instance = one decoder = one linear memory. Instances are cheap enough
// to create per stream and are isolated from each other, so a malformed
// stream can at worst trap its own instance.

export interface YuvPicture {
  width: number;
  height: number;
  /** 8..16; samples above 8 bits are stored as little-endian uint16. */
  bitDepth: number;
  /** 0=mono, 1=4:2:0, 2=4:2:2, 3=4:4:4 */
  chroma: number;
  fullRange: boolean;
  /** Presentation timestamp passed in with the NAL units. */
  pts: number;
  /** Tightly packed I420 (8-bit) planes, Y then U then V. */
  data: Uint8Array;
  /** Plane layout inside `data` (offset/stride), suitable for VideoFrame. */
  layout: { offset: number; stride: number }[];
}

interface Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  ub_malloc(n: number): number;
  ub_free(p: number): void;
  ub_version(): number;
  ub_new(): number;
  ub_delete(ctx: number): void;
  ub_push_nal(ctx: number, ptr: number, len: number, pts: number): number;
  ub_end_of_frame(ctx: number): void;
  ub_flush(ctx: number): number;
  ub_reset(ctx: number): void;
  ub_decode(ctx: number): number;
  ub_warning(ctx: number): number;
  ub_peek(ctx: number): number;
  ub_release(ctx: number): void;
  ub_img_width(img: number, c: number): number;
  ub_img_height(img: number, c: number): number;
  ub_img_bpp(img: number, c: number): number;
  ub_img_chroma(img: number): number;
  ub_img_plane(img: number, c: number): number;
  ub_img_stride(img: number, c: number): number;
  ub_img_pts(img: number): number;
  ub_img_full_range(img: number): number;
}

export class WasmDecoderError extends Error {
  override name = 'WasmDecoderError';
}

const ENOSYS = 52;

function wasiStubs(getMemory: () => WebAssembly.Memory) {
  return {
    wasi_snapshot_preview1: {
      fd_close: () => 0,
      fd_seek: () => ENOSYS,
      fd_fdstat_get: () => ENOSYS,
      // libde265 is built with logging disabled; swallow any stray writes but
      // report the byte count so libc does not retry forever.
      fd_write: (_fd: number, iovs: number, iovsLen: number, nwritten: number) => {
        const dv = new DataView(getMemory().buffer);
        let total = 0;
        for (let i = 0; i < iovsLen; i++) total += dv.getUint32(iovs + i * 8 + 4, true);
        dv.setUint32(nwritten, total, true);
        return 0;
      },
      proc_exit: (code: number) => {
        throw new WasmDecoderError(`decoder exited with code ${code}`);
      },
    },
  };
}

/** Pick the SIMD build when the engine supports WebAssembly SIMD. */
export function wasmSimdSupported(): boolean {
  try {
    return WebAssembly.validate(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]),
    );
  } catch {
    return false;
  }
}

export class Libde265Decoder {
  private ex: Exports;
  private ctx: number;
  private inPtr = 0;
  private inCap = 0;
  private closed = false;
  /** Decoder-reported warning codes seen so far (diagnostics only). */
  warnings = 0;

  private constructor(instance: WebAssembly.Instance) {
    this.ex = instance.exports as unknown as Exports;
    this.ex._initialize();
    this.ctx = this.ex.ub_new();
    if (!this.ctx) throw new WasmDecoderError('failed to create decoder context');
  }

  static async create(module: WebAssembly.Module): Promise<Libde265Decoder> {
    let mem: WebAssembly.Memory | undefined;
    const instance = await WebAssembly.instantiate(module, wasiStubs(() => mem!));
    mem = (instance.exports as unknown as Exports).memory;
    return new Libde265Decoder(instance);
  }

  version(): string {
    const p = this.ex.ub_version();
    const b = new Uint8Array(this.ex.memory.buffer, p, 32);
    const end = b.indexOf(0);
    return new TextDecoder().decode(b.subarray(0, end < 0 ? 32 : end));
  }

  private ensureInput(n: number) {
    if (n <= this.inCap) return;
    if (this.inPtr) this.ex.ub_free(this.inPtr);
    this.inCap = Math.max(n, 256 * 1024);
    this.inPtr = this.ex.ub_malloc(this.inCap);
    if (!this.inPtr) throw new WasmDecoderError('out of memory');
  }

  /**
   * Push one access unit given as separate NAL units (no start codes).
   *
   * `endOfFrame` tells libde265 the picture is complete so it is decoded and
   * output immediately, *bypassing the reorder buffer*. Only use it for
   * streams without frame reordering (all composition offsets zero, as in
   * typical I/P-only surveillance streams); otherwise output order breaks.
   * Without it a picture is emitted once the next access unit starts.
   */
  pushAccessUnit(nals: readonly Uint8Array[], pts: number, endOfFrame = false): void {
    this.assertOpen();
    for (const nal of nals) {
      this.ensureInput(nal.length);
      new Uint8Array(this.ex.memory.buffer, this.inPtr, nal.length).set(nal);
      const err = this.ex.ub_push_nal(this.ctx, this.inPtr, nal.length, pts);
      if (err !== 0) throw new WasmDecoderError(`push_NAL failed (${err})`);
    }
    if (endOfFrame) this.ex.ub_end_of_frame(this.ctx);
  }

  /** Push parameter sets or other standalone NAL units. */
  pushNals(nals: readonly Uint8Array[], pts = 0): void {
    this.assertOpen();
    for (const nal of nals) {
      this.ensureInput(nal.length);
      new Uint8Array(this.ex.memory.buffer, this.inPtr, nal.length).set(nal);
      const err = this.ex.ub_push_nal(this.ctx, this.inPtr, nal.length, pts);
      if (err !== 0) throw new WasmDecoderError(`push_NAL failed (${err})`);
    }
  }

  /** Decode everything pushed so far and return the pictures that are ready. */
  decode(): YuvPicture[] {
    this.assertOpen();
    const out: YuvPicture[] = [];
    for (;;) {
      const r = this.ex.ub_decode(this.ctx);
      if (r < 0) throw new WasmDecoderError(`decode failed (${-r})`);
      if (this.ex.ub_warning(this.ctx)) this.warnings++;
      if (r === 0) break;
      out.push(this.takePicture());
    }
    return out;
  }

  /** Signal end of stream and return all remaining pictures. */
  flush(): YuvPicture[] {
    this.assertOpen();
    this.ex.ub_flush(this.ctx);
    return this.decode();
  }

  /** Drop all decoder state (e.g. after a seek). Next input must be IRAP. */
  reset(): void {
    this.assertOpen();
    this.ex.ub_reset(this.ctx);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.inPtr) this.ex.ub_free(this.inPtr);
    this.ex.ub_delete(this.ctx);
  }

  private assertOpen() {
    if (this.closed) throw new WasmDecoderError('decoder is closed');
  }

  private takePicture(): YuvPicture {
    const ex = this.ex;
    const img = ex.ub_peek(this.ctx);
    if (!img) throw new WasmDecoderError('no picture');
    const chroma = ex.ub_img_chroma(img);
    const bitDepth = ex.ub_img_bpp(img, 0);
    const width = ex.ub_img_width(img, 0);
    const height = ex.ub_img_height(img, 0);
    const planes = chroma === 0 ? 1 : 3;
    const bps = bitDepth > 8 ? 2 : 1;
    // Output is always 8-bit I420 (what H.264 encoders and VideoFrame accept
    // everywhere). Higher bit depths are rounded down; 4:2:2 / 4:4:4 chroma
    // is subsampled to 4:2:0.
    const cw = (width + 1) >> 1;
    const ch = (height + 1) >> 1;
    const data = new Uint8Array(width * height + 2 * cw * ch);
    const layout = [
      { offset: 0, stride: width },
      { offset: width * height, stride: cw },
      { offset: width * height + cw * ch, stride: cw },
    ];
    const mem = new Uint8Array(ex.memory.buffer);
    for (let c = 0; c < 3; c++) {
      const dst = layout[c]!;
      const dw = c === 0 ? width : cw;
      const dh = c === 0 ? height : ch;
      if (c > 0 && planes === 1) {
        data.fill(128, dst.offset, dst.offset + dw * dh);
        continue;
      }
      const ptr = ex.ub_img_plane(img, c);
      const stride = ex.ub_img_stride(img, c); // in samples
      const sw = ex.ub_img_width(img, c);
      const sh = ex.ub_img_height(img, c);
      const sx = c === 0 ? 1 : Math.max(1, Math.round(sw / dw));
      const sy = c === 0 ? 1 : Math.max(1, Math.round(sh / dh));
      const shift = ex.ub_img_bpp(img, c) - 8;
      if (bps === 1 && sx === 1 && sy === 1) {
        for (let y = 0; y < dh; y++) {
          data.set(mem.subarray(ptr + y * stride, ptr + y * stride + dw), dst.offset + y * dst.stride);
        }
      } else {
        const rowBytes = stride * bps;
        for (let y = 0; y < dh; y++) {
          const row = ptr + y * sy * rowBytes;
          const o = dst.offset + y * dst.stride;
          for (let x = 0; x < dw; x++) {
            const i = row + x * sx * bps;
            const v = bps === 2 ? mem[i]! | (mem[i + 1]! << 8) : mem[i]!;
            data[o + x] = shift > 0 ? Math.min(255, (v + (1 << (shift - 1))) >> shift) : v;
          }
        }
      }
    }
    const pic: YuvPicture = {
      width,
      height,
      bitDepth,
      chroma,
      fullRange: ex.ub_img_full_range(img) === 1,
      pts: ex.ub_img_pts(img),
      data,
      layout,
    };
    ex.ub_release(this.ctx);
    return pic;
  }
}
