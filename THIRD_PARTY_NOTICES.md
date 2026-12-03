# Third-party notices

Protect Video Bridge is licensed under the GNU General Public License v3.0 or later (see `LICENSE`).
The packaged extension includes the third-party components listed below. Each keeps its own license.

## Bundled components

| Component | Version | License | Where it ends up in the package |
|---|---|---|---|
| [libde265](https://github.com/strukturag/libde265) | v1.0.16 (`7ba65889d3d6d8a0d99b5360b028243ba843be3a`) | LGPL-3.0-or-later | `wasm/libde265.wasm`, `wasm/libde265-simd.wasm` |
| [hevc.js](https://github.com/lid-labs/hevc.js) (`@hevcjs/core`) | 1.9.1 | MIT | `wasm/hevcjs.wasm`, plus its JS wrapper and Emscripten glue in the engine bundles |
| [React](https://react.dev) / react-dom / scheduler | 19.3.1 / 19.3.1 / 0.28.0 | MIT | popup, options and diagnostics page bundles |
| [@wxt-dev/browser](https://github.com/wxt-dev/wxt) | 0.3.9 | MIT | extension API shim in all bundles |

Development-only tools are not shipped in the extension. They include WXT, Vite, TypeScript, Vitest, Playwright, clang/WASI and ffmpeg.

## libde265 (LGPL-3.0-or-later)

libde265 is an open-source H.265 decoder: Copyright (c) 2013-2014 struktur AG, Dirk Farin, and the libde265 contributors (see the upstream AUTHORS file).

How this project meets the LGPL:

- **Separate, replaceable module.** libde265 is compiled into standalone WebAssembly modules, `wasm/libde265*.wasm`. The extension loads them at runtime through a small, documented C ABI (`native/libde265-wasm/bridge.cc`). Anyone can rebuild them from modified libde265 sources and replace them in an unpacked extension.
- **Complete corresponding source.** The exact upstream tag and commit are pinned in `native/libde265-wasm/build.sh`. The build fails if the checked-out commit does not match. Our wrapper and compatibility shims are in `native/libde265-wasm/`, and `wasm/libde265.SOURCE.txt` in the package records where the source comes from.
- **Reproducible build.** `npm run build:wasm` rebuilds both variants with stock clang and the WASI sysroot. CI rebuilds them and fails if the committed binaries differ.
- No modifications are made to libde265 source files. Threading and exception support are supplied through header shims (`native/libde265-wasm/stub/`).

Full license text: <https://www.gnu.org/licenses/lgpl-3.0.txt>. The LGPL is supplemental to the GPL-3.0 included in `LICENSE`.

## hevc.js (MIT)

```
MIT License

Copyright (c) 2025 Thibaut Lion
Copyright (c) 2026 Lion informatique et Développement (LID)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The WASM binary is copied unmodified from the published npm package. `package-lock.json` pins its integrity hash.

## React, react-dom, scheduler (MIT)

Copyright (c) Meta Platforms, Inc. and affiliates. Licensed under the MIT License, with the same text as above.

## @wxt-dev/browser (MIT)

Copyright (c) 2023 Aaron. Licensed under the MIT License, with the same text as above.

## Test footage

All test footage in `fixtures/` and `src/public/samples/` is synthetic. It is generated with ffmpeg's `testsrc2` and `sine` sources by `scripts/make-fixtures.sh`, contains no third-party or surveillance content, and is dedicated to the public domain (CC0-1.0).

## Trademarks

UniFi, UniFi Protect and Ubiquiti are trademarks of Ubiquiti Inc. This project is independent and is not affiliated with, endorsed by or sponsored by Ubiquiti Inc. The names are used only to describe the software that this extension works with.

## Codec patents

H.265/HEVC is covered by patents that are licensed through patent pools and individual licensors. Software licenses such as the LGPL and MIT do not grant patent rights. See [`docs/licensing.md`](docs/licensing.md) before distributing this extension.
