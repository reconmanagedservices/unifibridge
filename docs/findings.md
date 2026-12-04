# Findings: proof of concept and validation status

This report answers user story §17: the transport review, the decoder evaluation, the standalone proof of concept, the demonstration without native HEVC, integration with the player, and the findings, limitations and benchmarks.

> **Most important limitation:** no real UniFi Protect console was available during development. Everything below was verified against a mock player built from public information about Protect's transport (§1), in a Chromium build with no native HEVC support. That was enough to prove the decoding and integration approach. Before anyone calls this production-ready, it must still be confirmed on real Protect installations (§6).

## 1. Protect media transport: what is known

Sources: the open-source `unifi-protect` client library (v5.7.2; `src/livestream/session.ts`, `src/transport/media-endpoint.ts`), Ubiquiti community threads and help articles. Research was done in December 2026.

| Aspect | Finding | Confidence |
|---|---|---|
| Live view transport | An authenticated `GET /proxy/protect/api/ws/livestream` returns a WebSocket URL through the UniFi OS proxy, with an optional direct media-server URL. Its parameters include `type=fmp4`, `camera`, `channel`, `fragmentDurationMillis` and `progressive`. The stream is **fragmented MP4** (init segment, then moof/mdat), framed with a 4-byte header. | High: the library reverse-engineered this from the web UI |
| Web UI playback | Fed into **MSE** (`MediaSource` / `SourceBuffer`) | Likely: implied by the fMP4 framing and by how the library was built; not confirmed from Ubiquiti sources |
| Codec with Enhanced Encoding | HEVC in fMP4 (`hvc1`/`hev1`). Older library versions report the codec string `hev,mp4`. | High |
| Recorded playback / timeline | The `/proxy/protect/api/video/export` MP4 is documented and used by third-party clients. How the web UI's timeline scrubbing is transported (WebSocket fMP4 vs export) is unknown. | Unverified |
| Compatibility detection | Community reports say Protect autoplays a hidden HEVC video to detect support. A false negative occurs, for example, when macOS Low Power Mode blocks autoplay. Exact error text: "Unable to Stream — Your browser doesn't support Enhanced encoding. Please use mobile app or change Encoding settings." | Medium |
| Server-side fallback | None found. The error tells users to switch encoding or use the mobile app. | Medium |
| Remote access (unifi.ui.com) | Field trace (Protect UI 7.3.31, Firefox 161 on Windows, December 2026): a WebSocket to `/mqtt`, then an `RTCPeerConnection` whose offer and answer contain **only a data channel** (no video section). A hidden progressive `.mp4` from the UI bundle is played, then `canPlayType(av01)` is called, then `RTCRtpReceiver.getCapabilities('video')` (Firefox answers VP8, VP9, H264, AV1). About 85 ms later Protect shows "This browser cannot play this video. Open it in the Protect app, or change Encoding settings." Protect **never asked MSE** and never created a SourceBuffer. | High for this version: Protect gates Enhanced Encoding live view on **WebRTC H.265 receive support**. How it then delivers video (WebRTC media track, or fMP4 over the data channel) is the open question; the `experimentalWebRtc` setting and the extended trace exist to answer it. |

**Update from the second field test (same setup): playback works.** The hidden `.mp4` the Protect UI plays at startup is an HEVC compatibility probe (320×180). Once progressive rescue was allowed to fetch it from the UI asset host, Protect concluded HEVC works and used its normal path: **fMP4 over WebRTC data channels into MSE**. The channels are named after tunnelled endpoints: `tcp:/proxy/protect/api/tcp/livestream?…type=fmp4…`, `…/tcp/playback?…format=FMP4…` and `…/tcp/timelapse?…`. The bridge transcoded live and recorded streams without the experimental WebRTC setting. Playback was slow to start and jittery because Firefox's H.264 encoder holds frames back: the bridge waited its 2-second safety timeout for every 100 ms fragment and then flushed the encoder. The encoder wrapper now waits only while output is still arriving and never flushes mid-stream.

**Third field test:** start-up is fast (bridge self-test 2,051 → 71 ms), but recorded playback fragmented and "rubber-banded". The report showed 12,028 of 14,585 recording frames thrown away. The bridge suspended streams whose element was hidden or whose tab was in the background (for example while diagnostics was open). That is meant for off-screen live tiles, but Protect downloads recordings far ahead (67 s buffered), so suspending left permanent holes, and the gap-jumping recovery then moved the playhead. Changes:
- Only *live-like* streams are suspended: under 3 s buffered ahead, MediaSource still open, hidden for at least 2 s.
- Gap jumping only happens within 10 s after the bridge's own resume.
- Frames the encoder still holds are discarded on seek (`abort()`) and suspension.
- A `timestampOffset` change takes effect only after those frames are drained.
- Diagnostics now log the page's first use of each SourceBuffer operation, `<video>` errors, `endOfStream(error)` and more error texts.

**Fourth field test:** frame drops and live latency persisted. Earlier reports showed Firefox's H.264 encoder running 17–30 frames behind the decoder (0.6–1 s at 30 fps). The encoder wrapper now measures its own latency, held frames, reordered output and unrequested key frames. When frames are held, it probes a per-segment flush and keeps it only while each flush stays under 30 ms and adds no key frames. If the encoder reorders output, or keeps holding frames and flushing is not usable, the stream switches once to a Constrained Baseline encoder. Diagnostics show these per stream, and a report opened outside the Protect tab now includes the most recent Protect tab.

**Fifth field test (9-camera live grid, 720p):** playback improved. Firefox's High-profile encoder produced reordered (B-frame) output, and the bridge switched to Constrained Baseline as designed. Every stream still held exactly **16 frames** (encoder latency 330–550 ms), and appends took about 1 s, because Protect batched its data while each append was slow. This matches Firefox's Windows H.264 *batch encoding* (bug 1978232, Firefox 144; pref `dom.media.webcodecs.batch-encoding-size`). The per-segment flush that releases a partial batch had been switched off by two over-strict checks:
- Flush duration (it includes encoding the released frames).
- Any unrequested key frame (the encoder's own periodic key frames).

Now flushing stops only if the flush averages over 150 ms or if most first-after-flush frames are key frames. Baseline also gets about 1.35× the bitrate to make up for its lower coding efficiency.

**Update from the first field test:** Protect 7.3.31 decides via `RTCRtpReceiver.getCapabilities`, not MSE, so the MSE bridge alone does not engage on that version (at least through unifi.ui.com). If Protect then delivers video as a WebRTC media track, supporting it needs a WebRTC bridge: intercepting H.265 frames before the browser's decoder and supplying H.264 (or decoded frames) in their place. That is a separate, larger piece of work. If it carries fMP4 over the data channel or a WebSocket into MSE, the existing bridge applies once the capability check is answered.

**Original design consequence:** the bridge intercepts at the **MSE boundary** (every HEVC `SourceBuffer`) rather than at the WebSocket or any Protect endpoint. That makes it independent of the transport and of Protect's private APIs, and keeps the Protect player, timeline and controls intact. Progressive MP4 playback, such as the hidden probe video or an export opened in the browser, is handled separately by *progressive rescue*.

## 2. Decoder evaluation

See [`decoder-evaluation.md`](decoder-evaluation.md). In summary:

- **hevc.js** (MIT) is the primary software decoder: bit-exact on our fixtures and about 1.8× faster.
- **libde265** (LGPL, built from pinned source) is an independent fallback.
- **WebCodecs** is preferred whenever a verified probe shows platform or hardware HEVC decoding works.

ffmpeg.wasm, libav.js and h265web.js were rejected over size, API fit or licensing.

## 3. Standalone proof of concept

| Claim | Evidence |
|---|---|
| WASM decoders produce correct pictures | `tests/unit/libde265-wasm.test.ts`: frame-by-frame MD5 equality with ffmpeg for I/P, B-frame, Main 10 and low-latency modes. `tests/unit/transcoder.test.ts`: bit-exact pictures reach the encoder for **both** decoders. |
| Timestamps survive transcoding | Every output video sample keeps its input PTS, duration and sync flag. B-frame streams map the reordered output to the correct PTS. Audio samples are byte-identical. |
| Container handling | Fragmented and progressive MP4, hvc1 and hev1 (in-band parameter sets), arbitrary chunking of appends, malformed-input rejection. |
| Live latency | Each I/P picture is output for the sample that carried it, with no frame held across appends (tested for both decoders). |

## 4. Demonstration without native HEVC

`tests/e2e/bridge.spec.ts` runs in Chromium 158 where `MediaSource.isTypeSupported('video/mp4; codecs="hvc1…"')` is **false**. The first test asserts this precondition.

| Scenario | Without extension | With extension |
|---|---|---|
| Live HEVC feed in an MSE player | "doesn't support Enhanced encoding" error | Plays in the page's own `<video>`: real decoded content (luminance and colour checks against the test pattern), 640×360, original 4 s timeline |
| Recording with AAC audio | Error | Duration correct (4.0 s), seeking to 2.5 s continues playback, audio decoded by the browser |
| Progressive HEVC MP4 (export or probe) | `MEDIA_ERR_SRC_NOT_SUPPORTED` | Plays; the page sees no error |
| 4 cameras, one off-screen | Error | 3 visible tiles play; the off-screen tile is suspended (decoder released) |
| Unauthorized origin or non-Protect page | n/a | Not active: no script on unauthorized origins, no patching on non-Protect pages |
| Extension disabled | n/a | Native behaviour fully restored |
| Foreign site embedding the engine frame | n/a | Receives no engine ports |
| Diagnostics compatibility test | n/a | Reports "Supported" based on actually decoded and encoded frames |
| Popup and diagnostics metrics | n/a | Live per-stream decoder, resolution, FPS and dropped-frame figures |

Performance and soak results are in [`benchmarks.md`](benchmarks.md):

- 1080p30 plays at 30 fps.
- First frame in 0.5–1.2 s.
- 4 × 720p plays at about 24 fps on a 4-vCPU 2.1 GHz machine.
- Memory stays flat after warm-up over a 21.5-minute, 4-camera soak.

## 5. Acceptance criteria (§15) status

✅ verified here · 🟡 implemented, but not verifiable here or only partly met · ❌ not done

| Criterion | Status | Notes |
|---|---|---|
| Installable in Chrome, Firefox, Edge | 🟡 | Chrome: loaded and tested. Edge: the build is produced (same Chromium engine) but was not installed. Firefox: user-tested on Firefox 161 on Windows, where the compatibility test passes (no native HEVC; hevc.js decode plus Firefox's own H.264 encoder, 30/30 frames shown). That first test found that enabling a site from the popup did not stick in Firefox, which closes the popup while the permission prompt is open; this is fixed. Live Protect playback in Firefox is not yet confirmed, and the AMO linter was not run. |
| Shared codebase, browser-specific builds | ✅ | WXT: `build:chrome`, `build:edge`, `build:firefox`; CI packages all three. |
| Authorized local and remote Protect access | 🟡 | Local consoles via per-origin runtime grants or policy; `unifi.ui.com` by default. The remote media path (WebRTC?) is unverified. |
| Detects Enhanced Encoding automatically | 🟡 | Detects HEVC SourceBuffers and progressive HEVC on Protect-like pages. Real Protect versions are unverified. |
| Corrects false incompatibility | 🟡 | Capability checks (`isTypeSupported`, `canPlayType`, `decodingInfo`) report HEVC as playable whenever the bridge, or a verified WebCodecs decoder, can play it. The autoplay-blocked probe case (macOS Low Power Mode) is not specifically handled. |
| Actual software decoding without native HEVC | ✅ | hevc.js and libde265 WASM, verified bit-exact. |
| Live feeds | ✅ (mock) | |
| Historical recordings and events | 🟡 | MSE recordings and progressive files work in the mock. The real Protect timeline transport is unverified. |
| Timeline navigation and controls preserved | ✅ (mock) | Protect's own `<video>` element is kept; seeking is tested. |
| Audio and fullscreen | ✅ / 🟡 | Audio passes through untouched (tested). Fullscreen uses the native element and was not explicitly tested. |
| No camera encoding changes | ✅ | |
| Prefers hardware acceleration | 🟡 | WebCodecs first when verified, and H.264 encoding uses the browser (hardware where available). No HEVC hardware was available to test with. |
| Adaptive multi-camera | 🟡 | Visibility suspension, decoder slots, worker pool and performance profiles. Measured on 4 tiles; 9, 16 and 32 not measured. |
| Recovers from decoder failures and network interruptions | ✅ (unit) | Decoder fallback; key-frame resync after seek, suspend or discontinuity. |
| Continuous playback and memory leak testing | 🟡 | Soak harness plus a 21.5-minute run (memory flat after warm-up). The 24-hour run is outstanding. |
| Local processing only | ✅ | |
| Preserves authentication and permissions | ✅ | The extension never touches credentials and makes no requests of its own. |
| No external transmission of footage | ✅ | |
| Restricted, explicitly authorized permissions | ✅ | Runtime per-origin registration; no static content scripts (tested). |
| Terminates when authorization expires | ✅ | No independent session, cache or request capability. |
| Compatibility diagnostics | ✅ | |
| Per-site settings | ✅ | |
| Enterprise-managed configuration | ✅ / 🟡 | Schema accepted by Chromium. Policy precedence and locks are unit-tested. Delivery through real GPO, Intune or `policies.json` was not exercised. |
| User and developer documentation | ✅ | `README.md`, `docs/` |
| Dependency, security, licensing reviews | 🟡 | Documented in [`security.md`](security.md) and [`licensing.md`](licensing.md). `npm audit` runs in CI. HEVC patent counsel review and an external penetration test are pending. |
| §6.9 export conversion to H.264 MP4 (optional) | ❌ | Not built. Exports opened in the browser play through progressive rescue, but there is no "save as H.264 MP4" tool with progress and cancel. The transcoder and muxer can support one. |

## 6. Required validation on real Protect installations (next steps)

These need a real console, ideally on several Protect versions:

1. **Transport check.** Open a camera with Enhanced Encoding on Linux Chrome or Firefox. Then check:
   - The popup shows "Bridging 1".
   - The diagnostics log shows `bridging video/mp4; codecs="hvc1…"`, or `hev1`.
   - If nothing is bridged, Protect is not using MSE for that view. Diagnostics reports "Protect still showed an Enhanced Encoding error", and a version adapter is needed.
2. **Timeline and recordings.** Scrub, jump between events, use 2×/4× playback and play a clip from the event list. Check for gaps and frozen frames, and watch the diagnostics' dropped-frame counts.
3. **Remote access** through `unifi.ui.com` from outside the LAN. Determine whether media arrives via MSE or WebRTC. WebRTC HEVC is out of scope for this MSE bridge and would need a different approach.
4. **Multi-camera grids** at 4, 9 and 16 tiles on the reference hardware. Tune the Balanced, Performance and Security Workstation profiles from the measured results.
5. **24-hour soak** on a real live view: `PVB_SOAK_MIN=1440`, run against a real console with the same sampling.
6. **Firefox and Edge.** Install the built packages and repeat checks 1–4. Run Mozilla's add-on linter before AMO submission.
7. **Hardware HEVC machines** (Windows with HEVC Video Extensions, macOS). Confirm the bridge stays inactive when native playback works, and that the verified WebCodecs path is used when MSE support is missing.
