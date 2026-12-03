import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Libde265Decoder } from '../../src/codecs/wasm/libde265-decoder';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const fixture = (name: string) => new Uint8Array(readFileSync(`${ROOT}fixtures/${name}`));
export const publicFile = (name: string) => new Uint8Array(readFileSync(`${ROOT}src/public/${name}`));

export async function newDecoder(simd = true) {
  const mod = new WebAssembly.Module(publicFile(simd ? 'wasm/libde265-simd.wasm' : 'wasm/libde265.wasm'));
  return Libde265Decoder.create(mod);
}

export function md5(b: Uint8Array) {
  return createHash('md5').update(b).digest('hex');
}

/** Per-frame MD5s from an ffmpeg framemd5 file, in output order. */
export function readFrameMd5(name: string): string[] {
  return readFileSync(`${ROOT}fixtures/${name}`, 'utf8')
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(',').pop()!.trim());
}
