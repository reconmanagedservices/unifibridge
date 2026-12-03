# Benchmarks

All numbers were measured on the development container. No real Protect console was available, so the footage is synthetic but camera-like: a moving test pattern with temporal sensor-style noise, encoded with x265 `preset fast` at a 1-second GOP and no B-frames, at bitrates typical of Protect high-quality streams.

**Reference machine:**

| Item | Value |
|---|---|
| CPU | Intel Xeon @ 2.10 GHz (cloud vCPU), 4 vCPUs |
| GPU | None (software everything) |
| OS | Ubuntu 24.04, Node 22.23 |
| Browser | Playwright Chromium 158 (headless), no native HEVC |

This machine is slower per core than a typical current desktop or laptop CPU (3.5–5 GHz boost). Treat these numbers as a lower bound for modern client hardware.

Reproduce: `npm run bench` (decoders and encoder), then `PVB_BENCH=1 npx playwright test perf --trace off` (end-to-end), and `PVB_SOAK_MIN=<minutes> npx playwright test soak --trace off` (soak).

## 1. Software HEVC decode (single thread = one engine worker)

`scripts/bench/wasm-decode.bench.ts`. The hevc.js row goes through `HevcJsBackend`, so it includes conversion to I420.

| Clip | Decoder | fps | ms / frame |
|---|---|---|---|
| 1080p30, 4 Mbps | **hevc.js** | **58.4** | 17.1 |
| | libde265 (SIMD build) | 31.8 | 31.4 |
| | libde265 (baseline) | 34.8 | 28.7 |
| 4K (3840×2160) 15 fps, 8 Mbps | **hevc.js** | **16.1** | 62.1 |
| | libde265 (SIMD build) | 11.7 | 85.7 |
| | libde265 (baseline) | 10.5 | 94.9 |

The hevc.js decoder alone, without conversion, measured 68.5 fps at 1080p and 17.5 fps at 4K. The difference between the libde265 SIMD and baseline builds is within noise at 1080p (see [`decoder-evaluation.md`](decoder-evaluation.md)).

## 2. H.264 re-encode (WebCodecs, browser-provided)

`scripts/bench/avc-encode.bench.mjs`: realtime latency mode, about 0.12 bits per pixel. The input is simple synthetic frames, so these figures are optimistic. Real footage costs more, and hardware encoders (where present) change the picture entirely.

| Resolution | fps | ms / frame |
|---|---|---|
| 1280×720 | 196.9 | 5.1 |
| 1920×1080 | 107.0 | 9.3 |
| 3840×2160 | 22.4 | 44.7 |

## 3. End-to-end live playback in the browser

`tests/e2e/perf.spec.ts`. The real extension runs in Chromium without HEVC support. A live-style fMP4 feed (100 ms fragments) arrives at real-time rate into an MSE player, and the bridge transcodes it into the page's own `<video>`. The steady-state window is 6 s.

| Scenario | First frame | Presented fps (per tile) | Dropped in window | Engine time per 100 ms fragment |
|---|---|---|---|---|
| 1 × 1080p30 | 0.53 s | 30.0 | 4 of ~180 (2.2 %) | 46 ms |
| 1 × 720p30 | 0.81 s | 30.7 | 0 | 22 ms |
| 4 × 720p30 | 1.18 s | 23.5–24 | 20–32 of ~145 each | 43–48 ms |

"First frame" is measured from navigation start to the first presented frame on every tile. In every run the engine itself dropped no frames. The drops in the table are compositor drops, from the 4 vCPUs being saturated by decode, encode and headless rendering all at once.

## 4. Continuous playback and memory

`tests/e2e/soak.spec.ts`. Looping live feeds run as one continuous timeline, and the player trims old media the way a live player bounds its buffer. The test samples the RSS of every browser process (via CDP `SystemInfo.getProcessInfo` and `/proc`) and the page JS heap. It fails if any tile stalls, an engine error occurs, or memory keeps growing over the second half of the run.

| Run | Load | Result |
|---|---|---|
| 3 min (smoke) | 2 × 640×360 30 fps | Pass. RSS 1232 → 1257 MB, page heap 2.6–3.3 MB, ~29.4 fps per tile, ~1.4 % compositor drops, 0 errors |
| 21.5 min (stopped by a container restart; planned 45) | 4 × 640×360 30 fps | Pass for the whole run. RSS rose during warm-up (1324 → ~1450 MB by minute 5.5), then held flat at 1447–1499 MB through minute 21.5. Page heap 4.2–4.8 MB. Every tile kept advancing (~29.4 fps each), ~1.3 % compositor drops, 0 engine errors |

## 5. Against the user story targets (§14)

| Metric | Target | Measured here | Status |
|---|---|---|---|
| Compatibility detection | < 1 s | MSE patch at `document_start`. The verified decode probe for the diagnostics test takes ~2 s and runs once, then is cached. | ✅ (per page) |
| Initial live playback | < 3 s | 0.5–1.2 s | ✅ |
| Added latency, software decoding | < 1 s | One fragment of pipeline time (22–48 ms per 100 ms fragment) plus the player's own buffering; no frame is held across appends | ✅ |
| Added latency, native decoding | < 250 ms | WebCodecs path not measurable here (no HEVC hardware) | ⚠️ not measured |
| Single camera 1080p30 | 30 fps on reference hardware | 30 fps presented, 2.2 % compositor drops on a 2.1 GHz vCPU | ✅ fps / ⚠️ drops |
| 4K | Where resources permit | Decode alone reaches 16 fps here, so 4K30 needs WebCodecs/hardware or a faster CPU. Use "Balanced" or "Performance" to cap the output. | ⚠️ |
| Multi-camera 4 / 9 / 16 / 32 | Adaptive | 4 × 720p at ~24 fps on 4 vCPUs. Off-screen tiles are suspended and the decoder slot limit applies. Larger grids should use Protect's lower-resolution channels. | ⚠️ partial |
| Dropped frames | < 1 % | 0 % at 720p; 2.2 % at 1080p on this vCPU | ⚠️ hardware-dependent |
| Continuous playback | 24 h | 21.5 min here; the harness supports any duration | ⚠️ 24 h not run |
| Memory | Bounded, no leaks | Flat after warm-up for 16 min (section 4). Per-process sampling: page renderer 387–391 MB, engine process 224–270 MB (GC cycles), all others constant | ✅ for the tested duration |
| External video transmission | Zero | No network code in the engine. The page CSP and manifest forbid remote code. | ✅ |

**Bottom line.** On this low-clock cloud vCPU, software decoding sustains one 1080p30 or several 720p cameras. A current desktop CPU should have roughly 1.5–2× the per-core headroom, which is enough for about 2–3 1080p streams or a 4–9 tile grid on Protect's medium-quality channels. That is an estimate that still needs checking on the reference hardware. 4K and large grids at full resolution need platform (hardware) HEVC decoding, which the extension prefers automatically wherever it works.
