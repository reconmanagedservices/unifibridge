// Serves the hevc.js Emscripten glue (a UMD script inside an ESM package) as
// an ES module with a default export, for both the extension bundle and the
// Node unit tests. The glue's Node-only file loading is stubbed: we always
// hand it a precompiled module via `instantiateWasm`, so it never reads files.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

export const HEVCJS_DIR = resolve(import.meta.dirname, '../node_modules/@hevcjs/core');
export const HEVCJS_WASM = resolve(HEVCJS_DIR, 'wasm/hevc-decode.wasm');
const ID = 'hevcjs-glue';
const RESOLVED = '\0hevcjs-glue';

export function hevcJsGlue(): Plugin {
  return {
    name: 'hevcjs-glue',
    enforce: 'pre',
    resolveId: (id) => (id === ID ? RESOLVED : null),
    load(id) {
      if (id !== RESOLVED) return null;
      const src = readFileSync(resolve(HEVCJS_DIR, 'wasm/hevc-decode.js'), 'utf8');
      return [
        'const require = () => ({ readFileSync() { throw new Error("hevc.js: file loading disabled"); } });',
        'const __dirname = "";',
        'const __filename = "";',
        // Keep the UMD footer from touching a host-provided CommonJS scope.
        'const exports = undefined, module = undefined, define = undefined;',
        src,
        'export default HEVCDecoderModule;',
      ].join('\n');
    },
  };
}
