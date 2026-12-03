# HEVC decoder evaluation

User story §17.2 asks for an evaluation of existing open-source HEVC decoders before writing one from scratch. This is that evaluation. Research and measurements are as of December 2026.

## Requirements

- **Runs in a browser extension.** WebAssembly or JavaScript, with no remote code. It must work in a dedicated worker and, as a fallback, on a page's main thread.
- **Streaming API.** Feed one access unit at a time and get pictures back with low latency, not whole files.
- **Correct.** Handles Main and Main 10, B-frames and bit-exact reconstruction.
- **License compatible with GPL-3.0 and acceptable to browser stores.** No closed binaries.
- **Small enough to ship.** Under about 1 MB per decoder.
- **Fast enough.** 1080p30 on ordinary desktops is the user story target.

## Candidates

| Project | License | Maintained | Streaming API | Size | Verdict |
|---|---|---|---|---|---|
| **hevc.js** (`@hevcjs/core`, [lid-labs/hevc.js](https://github.com/lid-labs/hevc.js)) | MIT | Active, weekly releases (1.9.1, Nov 2026) | `feed()` Annex-B / `drain()` / `flush()` | 345 KB wasm + 48 KB glue | **Adopted: primary software decoder** |
| **libde265** ([strukturag/libde265](https://github.com/strukturag/libde265)) | LGPL-3.0+ | Active | `push_NAL` / `decode` / `get_next_picture` | 296 KB (our build) | **Adopted: fallback decoder** |
| libde265.js | LGPL-3.0 | Dead (2015) | asm.js, old libde265 | n/a | Rejected: we build current libde265 ourselves |
| ffmpeg.wasm (`@ffmpeg/core`) | GPL-2.0+ | Stale (Jan 2025) | CLI `exec()` over a virtual filesystem | ~32 MB | Rejected: size and file-oriented API |
| libav.js | LGPL-2.1 | Active | Frame-level decode | Several MB | Rejected: no published HEVC variant; a custom build would carry ffmpeg's size |
| h265web.js | Custom "CYL_Free-1.0" agreement; closed decoder binary | Active | Full player SDK | ~3.7 MB | Rejected: license and closed binary |
| WasmVideoPlayer | n/a | Dead (2020) | Demo | n/a | Rejected |
| Commercial SDKs (MainConcept etc.) | Commercial | n/a | n/a | n/a | Out of scope |

## What we did

1. **Built libde265 to WASM ourselves** (`native/libde265-wasm/`). We used plain clang and the WASI sysroot, so no Emscripten toolchain is needed. The upstream commit is pinned and the build is reproducible: CI rebuilds it and diffs the result against the committed binaries. A small C ABI (`bridge.cc`) adds timestamped NAL input and plane access.
2. **Verified conformance** against ffmpeg's reference MD5s on synthetic footage (`tests/unit/libde265-wasm.test.ts`):
   - I/P and B-frame streams are bit-exact.
   - Main 10 is decoded and rounded to 8-bit.
   - Low-latency (end-of-frame) mode is bit-exact.
3. **Evaluated hevc.js** after it was suggested in the user story.
   - Same footage: bit-exact on the I/P and B-frame fixtures.
   - Our benchmark: about 1.8× faster than our libde265 build at 1080p and 1.4–1.5× faster at 4K (see [`benchmarks.md`](benchmarks.md)).
   - The upstream README claims bit-exactness on all 147 JCT-VC v1 conformance streams. We did not re-run that suite.
4. **Integrated both** behind the `VideoDecoderBackend` interface (`src/codecs/transcoding/types.ts`).

## Decision

Decoder order, in `src/codecs/transcoding/decoder-factory.ts`:

1. **WebCodecs `VideoDecoder`** (platform or hardware HEVC). Used only after a probe has actually decoded bundled sample footage with it; an `isConfigSupported()` that reports support is not enough on its own.
2. **hevc.js**, the fastest software decoder, MIT-licensed.
3. **libde265**, an independent second implementation. If hevc.js throws on a stream, the transcoder excludes it for that stream and switches to libde265, resuming from the first key frame in the failing segment or else the next one (`Transcoder` decoder fallback).

Using two independent decoders costs about 300 KB of package size. In return, a decoder bug triggered by an unusual camera bitstream does not end playback for that camera.

## Integration notes for hevc.js

- The package exports the decoder (`@hevcjs/core/decoder`) but not its Emscripten glue. `build/hevcjs-glue-plugin.ts` serves the glue to Vite as an ES module. It stubs out the glue's Node-only file loading, because we always pass in a precompiled `WebAssembly.Module` through `instantiateWasm`. That makes the glue fetch nothing itself, which also keeps it working under strict page CSPs in the in-page fallback.
- hevc.js outputs pictures in display order with POC but no timestamps. `HevcJsBackend` assigns each output picture the smallest pending sample PTS. That is correct within a coded video sequence because display order equals PTS order. Suppressed pictures (`takeSuppressedPictures()`) consume a PTS slot. A B-frame fMP4 fixture verifies this for both decoders.
- `drain()` holds the most recently decoded picture until the next picture arrives, which adds one frame of latency. Without reordering (no composition offsets), the backend calls `flush()` after each access unit instead. hevc.js's `flush()` only bumps pending output and keeps reference pictures, so every live frame is output immediately and none is carried across MSE appends. This is tested for both decoders.
- Output planes are `Uint16Array` (no stride). They are converted to 8-bit I420 for `VideoFrame` and the H.264 encoder. At 1080p this conversion costs about 2–3 ms per frame.

## Not pursued, and why

- **Writing a decoder from scratch.** Two good open decoders exist.
- **WASM threads.** SharedArrayBuffer needs cross-origin isolation. Our engine runs in workers inside an extension iframe embedded in the Protect page, which cannot be cross-origin isolated. Parallelism therefore comes from running one decoder per camera across several workers (`src/performance/resources.ts`), not from threads within one decoder.
- **WASM SIMD for libde265.** libde265 has no WASM SIMD kernels; `-msimd128` only auto-vectorizes, with marginal gain (see the benchmarks). Both variants are still built, and the SIMD build is used when supported.
