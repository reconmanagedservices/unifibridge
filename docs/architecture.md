# Architecture

## The core idea

UniFi Protect's web player is understood to feed fragmented MP4 into Media Source Extensions (MSE). The extension places itself at the MSE boundary:

- When the page asks for an HEVC `SourceBuffer` and the browser cannot decode HEVC, the page gets a **bridged SourceBuffer** instead.
- The bridged SourceBuffer accepts the same HEVC fMP4 bytes. A worker transcodes them to H.264 fMP4 with the original timestamps.
- The result is appended to a real H.264 `SourceBuffer` on the **same** `MediaSource`.

The page's own `<video>` element, timeline, seeking, controls, fullscreen and audio therefore work unchanged. Nothing in Protect's UI is replaced or overlaid. The approach does not depend on how the bytes reach the page (WebSocket, fetch or anything else), only on the page using MSE.

```
 Protect page (MAIN world)                         Extension origin (hidden iframe)
 ┌──────────────────────────────────────┐          ┌───────────────────────────────┐
 │ Protect player                        │          │ engine-host.html              │
 │   MediaSource.isTypeSupported(hvc1) ──┼─ true    │   ┌──────────┐ ┌──────────┐   │
 │   ms.addSourceBuffer(hvc1) ───────────┼──────┐   │   │ worker 1 │ │ worker n │   │
 │   sb.appendBuffer(HEVC fMP4) ─────────┼──┐   │   │   │ EngineCore (per stream: │   │
 │                                       │  │   │   │   │ demux → decode → encode │   │
 │ BridgedSourceBuffer  ◄────────────────┼──┘   │   │   │ → mux)                  │   │
 │   │ MessagePort (validated protocol) ─┼──────┼──►│   └──────────┘ └──────────┘   │
 │   ▼  H.264 fMP4 (same timestamps)     │      │   └───────────────────────────────┘
 │ real SourceBuffer(avc1) ◄─────────────┼──────┘
 │   ▼
 │ <video> (Protect's own element, timeline, controls)
 └──────────────────────────────────────┘
        ▲ CustomEvents (config / status)
 ┌──────┴───────────────────────────────┐      runtime messages      ┌──────────────┐
 │ Isolated-world content script        │ ◄────────────────────────► │ Background   │
 │ settings → page config; status relay │                            │ site registry│
 └──────────────────────────────────────┘                            │ badge, status│
                                                                      └──────────────┘
```

## Components

| Area | Path | Responsibility |
|---|---|---|
| Background | `src/entrypoints/background.ts`, `src/background/site-registry.ts` | Registers content scripts **at runtime**, only for authorized origins that hold host permission. Re-syncs on permission and settings changes. Keeps per-tab status in memory and sets the toolbar badge. |
| MAIN-world bridge | `src/content-scripts/main-world.ts`, `src/protect/player-integration/mse-bridge.ts` | Patches `MediaSource.isTypeSupported`, `addSourceBuffer`, `removeSourceBuffer`, `endOfStream`, `HTMLMediaElement.canPlayType`, `MediaCapabilities.decodingInfo` and `URL.createObjectURL`. Implements `BridgedSourceBuffer` (full SourceBuffer semantics: `updating`, events, `abort`, `remove`, `timestampOffset`, append windows, `buffered`). |
| Progressive rescue | `src/protect/player-integration/progressive-rescue.ts` | For non-MSE HEVC MP4 (exports, or a hidden probe video): stops the `MEDIA_ERR_SRC_NOT_SUPPORTED` error in the capture phase, fetches the same-origin, blob or data file, remuxes it to fMP4 and plays it through the bridge. |
| Detection | `src/protect/detection/protect-detection.ts` | Several Protect signals (path, title, assets, manifest) and an optional version. Watches for the "Enhanced encoding" error text, which means something escaped the bridge; it is reported in diagnostics. |
| Isolated world | `src/content-scripts/isolated-world.ts` | Turns stored and managed settings into the page config. Creates the engine iframe inside a closed shadow root. Relays throttled status to the background. |
| Engine host | `src/entrypoints/engine-host/`, `src/entrypoints/engine-worker.ts` | An extension-origin page with N workers. It hands one `MessagePort` per worker to the page, authenticated by a random per-page token and an origin check. WASM runs here, unaffected by the page's CSP. |
| Engine | `src/workers/engine-core.ts`, `src/shared/engine-protocol.ts` | Per-stream transcoders, software-decoder slot accounting, capability probe and stats. Every inbound message is validated. |
| Transcoder | `src/codecs/transcoding/transcoder.ts` | Incremental fMP4 parse; HEVC → decoder → H.264 encoder → fMP4. Preserves the track timescale, sample timestamps, durations and sync flags. Copies audio and other tracks byte-for-byte. Handles key-frame waits after discontinuities, decoder fallback, suspension, and pass-through of non-HEVC streams. |
| Decoders | `src/codecs/webcodecs/webcodecs-backend.ts`, `src/codecs/wasm/hevcjs-backend.ts`, `src/codecs/wasm/wasm-backend.ts` | WebCodecs (platform or hardware), hevc.js (WASM) and libde265 (WASM). Selected in `decoder-factory.ts`. |
| Encoder | `src/codecs/webcodecs/avc-encoder.ts` | WebCodecs H.264 (High → Main → Baseline, realtime). Optional downscale for performance profiles. |
| Container | `src/media/demuxing/*`, `src/media/muxing/*` | Bounds-checked MP4 box reader, fMP4 stream parser, progressive demuxer, and fMP4 init/media segment writer. |
| Capabilities | `src/codecs/detection/capabilities.ts` | Reported support (MSE, `canPlayType`, MediaCapabilities, WebCodecs) **and** verified support from transcoding a bundled sample. The result is cached per browser version. |
| UI | `src/entrypoints/{popup,options,diagnostics}/` | React pages showing live per-stream metrics, settings with managed locks, and diagnostics with a sanitized report export. |

## Decision flow per SourceBuffer

1. Is the bridge active? Requires: enabled, an authorized origin, and (if `autoDetect` is on) the page looks like Protect.
2. Is the MIME type HEVC, and does the browser lack native support for it? If not, defer to the native implementation.
3. If so, create a real `avc1` SourceBuffer (plus the original audio codecs) and wrap it.
4. On the first append, the engine selects a decoder:
   - **WebCodecs**, if a verified probe succeeded.
   - **hevc.js**, if a software slot is free.
   - **libde265**, as a fallback.
   - If no slot is free, the stream waits as "waiting-for-slot" and drops frames until the next key frame once a slot frees up.
5. Off-screen or hidden-tab videos are suspended: the decoder is released and input is dropped. On resume, decoding restarts from the next key frame, and a gap-jumper skips the hole.

## Why each piece is where it is

- **MAIN world at `document_start`.** The patch has to be in place before Protect's scripts check codec support.
- **Engine in an extension-origin iframe.** Protect's CSP may forbid WebAssembly (`wasm-unsafe-eval`) or workers from the page's origin. The extension page has its own CSP, and transferable `MessagePort`s give zero-copy transfers. If the frame cannot load, an in-page engine on the main thread is used as a fallback.
- **One decoder per worker, several workers.** WASM threads need cross-origin isolation, which an iframe inside the Protect page cannot have. Spreading cameras across workers uses multiple cores instead. The pool size is `clamp(cores − 1, 1, 6)`.
- **Transcode to H.264 rather than render to a canvas.** Keeping Protect's `<video>` element means its timeline, seeking, playback rate, fullscreen, picture-in-picture and audio sync all keep working.

## Version adapters and failing safely

- Everything Protect-specific is confined to detection heuristics and the MSE boundary. There are no hard-coded selectors, endpoints or private APIs.
- If a future Protect version stops using MSE, the bridge does nothing, and native behaviour (including Protect's own error message) is preserved. The diagnostics page reports "Protect still showed an Enhanced Encoding error", so a new adapter can be added.
- Any failure inside a bridged stream raises the standard `error` event on that SourceBuffer, just like a native decode error, so Protect's own recovery logic runs. The failure is also logged.
