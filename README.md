# Protect Video Bridge

A browser extension for Chrome, Edge and Firefox. It plays UniFi Protect **H.265/HEVC (Enhanced Encoding)** video inside the normal Protect web interface on browsers and computers that cannot decode HEVC themselves. All processing happens locally in your browser.

> **Independent project.** Not affiliated with, endorsed by or sponsored by Ubiquiti Inc. UniFi and UniFi Protect are trademarks of Ubiquiti Inc.

**Status: proof of concept, validated against a mock player.** The decoding and player integration are proven end-to-end in a Chromium build with no HEVC support. It has **not** yet been tested against a real Protect console. Read [`docs/findings.md`](docs/findings.md) before relying on it.

## How it works

Without HEVC support, Protect shows *"Your browser doesn't support Enhanced encoding."* With the extension, the HEVC video that Protect receives is decoded locally, using hardware decoding if the browser has a working one and WebAssembly software decoders otherwise. It is then re-encoded to H.264 with the browser's own encoder and handed back to **Protect's own video player**. The timeline, seeking, controls, fullscreen and audio keep working, and camera settings do not need to change.

- Nothing is uploaded. Footage never leaves your computer.
- The extension never sees your Protect credentials.
- It runs only on sites you (or your administrator) enable.

Details: [`docs/architecture.md`](docs/architecture.md).

---

## User guide

### Install

Store listings are not published yet. Build the extension (see the developer guide), then:

- **Chrome / Edge:** open `chrome://extensions` or `edge://extensions`, turn on *Developer mode*, choose *Load unpacked*, and select `.output/chrome-mv3` or `.output/edge-mv3`.
- **Firefox 130+:** open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on…*, and select `.output/firefox-mv3/manifest.json`.

After installing, the diagnostics page opens. Click **Run compatibility test**. It tells you whether your browser plays HEVC natively, whether the bridge works (and which decoder it uses), or whether neither is possible.

### Enable it for your console

- **unifi.ui.com** (remote access) is enabled by default.
- **Local consoles** (for example `https://192.168.1.1` or `https://nvr.example.com`): open Protect, click the extension icon, and choose **Enable on …**. The browser asks for permission for that one site. Reload the page.

### Day to day

The toolbar badge shows how many cameras are being bridged; `!` means a stream failed. The popup shows:

- Whether Protect was detected, and its version if known.
- Each bridged camera: decoder (hardware, hevc.js or libde265), resolution, FPS and dropped frames.
- Quick switches: on/off, prefer hardware, performance mode.

### Performance modes

| Mode | Use for |
|---|---|
| Automatic | Original resolution; decoder count sized to your computer |
| Maximum Quality | Investigations: original resolution, double re-encode bitrate |
| Balanced | Output capped at 1080p |
| Performance | Modest hardware: 720p cap, lower bitrate |
| Security Workstation | Continuous multi-camera walls: 720p cap; background tiles keep decoding |
| Custom | Set maximum resolution, concurrent decoders, bitrate and background playback yourself |

You can set modes per site (**Settings → Sites**). On slower computers, use Protect's lower-quality stream for large grids. Off-screen camera tiles pause automatically to save CPU.

### Troubleshooting

1. **Diagnostics → Run compatibility test.** It decodes a bundled sample and reports real frame counts.
2. **Diagnostics → Active Protect tab** shows every stream's state, decoder, FPS, drops and the last error, plus a log.
3. **Diagnostics → Report** exports a sanitized JSON report for support. Tokens, IDs and addresses are removed, and it contains no footage.
4. If the diagnostics page says *"Protect still showed an Enhanced Encoding error"*, your Protect version plays video in a way the bridge does not yet handle. Please export a report.
5. **Firefox on Windows, live view lags about half a second:** Firefox 144 and later collects H.264 encoder input into batches (`dom.media.webcodecs.batch-encoding-size`). The bridge forces each batch out after every chunk of video, which normally keeps the delay low. If the diagnostics "H.264 encoder" column still shows many frames held, set that preference to `1` in `about:config` and restart Firefox.

### Important for evidence

The bridged picture is a re-encoded copy for viewing. Your recordings are never modified. For evidence, use Protect's own **Export**, which still gives you the original footage.

---

## Developer guide

### Requirements

- Node.js 22 and npm.
- Optional:
  - ffmpeg with libx265, to regenerate test fixtures or benchmark clips.
  - clang 18 with the WASI sysroot, to rebuild libde265 (`apt-get install clang lld wasi-libc libc++-18-dev-wasm32 libc++abi-18-dev-wasm32 libclang-rt-18-dev-wasm32`).

### Commands

| Command | What it does |
|---|---|
| `npm ci` | Install (also runs `wxt prepare`) |
| `npm run dev` / `npm run dev:firefox` | Development build with reload |
| `npm run build:all` | Production builds into `.output/{chrome,edge,firefox}-mv3` |
| `npm run zip:all` | Store packages, plus the Firefox sources zip |
| `PVB_ENTERPRISE=1 npm run build` | Enterprise build (see [`docs/enterprise.md`](docs/enterprise.md)) |
| `npm run typecheck` | TypeScript, strict mode |
| `npm test` | Build, then unit and security tests (Vitest) |
| `npm run test:e2e` | Build an e2e variant and run the Playwright suite in Chromium without HEVC |
| `npm run bench` | Decoder and encoder throughput ([`docs/benchmarks.md`](docs/benchmarks.md)) |
| `PVB_BENCH=1 npx playwright test perf` | End-to-end playback benchmark (after `npm run bench`) |
| `PVB_SOAK_MIN=60 npx playwright test soak` | Continuous playback and memory soak |
| `npm run build:wasm` | Rebuild libde265 WASM from the pinned source |
| `npm run fixtures` | Regenerate synthetic test footage |

### Layout

```
src/
  entrypoints/          WXT entrypoints: background, content scripts, popup, options,
                        diagnostics, engine-host (extension-origin frame), engine-worker
  protect/              Protect detection and player integration (MSE bridge, progressive rescue)
  codecs/               detection, transcoding pipeline, WebCodecs and WASM decoder backends
  media/                MP4/fMP4 demuxing and muxing
  workers/              engine core (per-stream transcoders, slots, probe)
  shared/               settings model, storage, message contracts, shared UI
  diagnostics/          sanitized report builder
  performance/          resource sizing
  public/               icons, managed-policy schema, WASM decoders, bundled sample
native/libde265-wasm/   C ABI wrapper and reproducible WASM build for libde265
build/                  build helpers (hevc.js glue loader)
tests/unit|security|e2e unit, security and Playwright end-to-end tests (+ mock Protect site)
scripts/                fixture generation and benchmarks
docs/                   findings, architecture, decoders, benchmarks, security, licensing, enterprise
```

### Testing approach

- **Unit tests** check against ffmpeg reference MD5s: bit-exact decoding, timestamp preservation, B-frame PTS mapping, chunking independence and malformed input.
- **Security tests** cover message validation, settings and policy precedence, report redaction and manifest permissions.
- **E2E tests** load the real built extension into Chromium through CDP and drive a mock MSE player modelled on Protect, asserting real decoded pixels rather than just "no error message".

### CI

`.github/workflows/ci.yml` runs:

- Typecheck plus unit and security tests.
- A reproducible libde265 rebuild, which fails if the committed binaries differ.
- The Playwright E2E suite.
- Packaging for Chrome, Edge and Firefox.

## Documentation

- [`docs/findings.md`](docs/findings.md): proof-of-concept results, Protect transport review, acceptance status, next validation steps
- [`docs/architecture.md`](docs/architecture.md): how the bridge works
- [`docs/decoder-evaluation.md`](docs/decoder-evaluation.md): hevc.js, libde265 and the alternatives
- [`docs/benchmarks.md`](docs/benchmarks.md): measured performance against the targets
- [`docs/security.md`](docs/security.md): privacy, permissions, threat model
- [`docs/licensing.md`](docs/licensing.md): licenses, HEVC patents, store policies (**read before distributing**)
- [`docs/enterprise.md`](docs/enterprise.md): managed policy, GPO/Intune/plist/`policies.json`, MSP setup
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)

## License

GPL-3.0-or-later (see [`LICENSE`](LICENSE)). Bundled third-party components keep their own licenses; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
