# Licensing, patents and distribution review

User story §10.4 requires reviewing these licensing and patent questions before the decoder is distributed. This document records what was reviewed, the decisions that follow from it, and what still needs a lawyer.

> This is an engineering review, not legal advice. Get qualified counsel to review HEVC patent exposure before any public distribution.

## 1. Copyright licenses

| Component | License | Obligation | How it is met |
|---|---|---|---|
| This project | GPL-3.0-or-later | Source available under the same terms | Repository; Firefox "sources" zip from `npm run zip:all` |
| libde265 v1.0.16 | LGPL-3.0-or-later | Provide the library's source, allow the user to replace or relink the library, and keep notices | Separate, replaceable `.wasm` modules; pinned source and reproducible build (`native/libde265-wasm/build.sh`, checked in CI); `THIRD_PARTY_NOTICES.md` |
| hevc.js (`@hevcjs/core` 1.9.1) | MIT | Keep the copyright and permission notice | `THIRD_PARTY_NOTICES.md` (verbatim); unmodified binary, integrity pinned in `package-lock.json` |
| React, react-dom, scheduler | MIT | Keep notices | `THIRD_PARTY_NOTICES.md` |
| @wxt-dev/browser | MIT | Keep notices | `THIRD_PARTY_NOTICES.md` |

All bundled licenses are compatible with GPL-3.0-or-later.

Two candidate decoders were rejected partly on license grounds; see [`decoder-evaluation.md`](decoder-evaluation.md):

- **ffmpeg.wasm** core is GPL-2.0-or-later. That is compatible, but the package is about 32 MB and has a file-oriented API.
- **h265web.js** uses a custom non-OSI agreement and ships a closed decoder binary. That is incompatible in practice and would not pass store review.

## 2. HEVC patents

HEVC/H.265 is covered by a large number of essential patents. They are licensed through patent pools (Access Advance and Via LA) and by individual patent holders. Copyright licenses such as LGPL and MIT do not grant patent rights.

What matters for this extension:

- **Decoding.** The extension ships two software HEVC decoders, libde265 and hevc.js. Distributing a software HEVC decoder can create patent licensing exposure in some jurisdictions. Royalty terms and caps vary by pool and change over time; check the current terms with each pool.
- **Encoding.** The extension does not ship an H.264 encoder. It uses the browser's built-in WebCodecs `VideoEncoder`, which the browser vendor or the operating system provides and licenses.
- **Platform decoders first.** When the browser or OS has a working HEVC decoder (hardware, or a licensed OS codec such as Microsoft's HEVC Video Extensions), the extension either does nothing (Protect already plays) or uses WebCodecs. The software decoders run only when no platform decoder works.
- **Options that reduce exposure:**
  1. Ship builds with software decoding off by default. Set `softwareFallback: false` through managed policy, or change the default.
  2. Distribute only privately inside an organization under its own patent position, for example as a self-hosted enterprise extension (see [`enterprise.md`](enterprise.md)), rather than publicly in a store.
  3. Drop the software decoders entirely and rely on platform decoders. This removes the main value of the extension on Linux and Firefox.

**Decision needed before public release:** counsel should review patent exposure for public store distribution of a free extension that contains software HEVC decoders, in the target markets.

## 3. Browser store policies

| Store | Relevant policy | Status |
|---|---|---|
| Chrome Web Store / Edge Add-ons | No remotely hosted code. All JS and WASM ship in the package; nothing is fetched or evaluated from the network. | Compliant: CSP is `script-src 'self' 'wasm-unsafe-eval'`, which a test checks |
| | Single purpose, with a justification for each permission | Single purpose (play Protect video). Permissions: `storage`, `scripting`, `activeTab`; host access to `unifi.ui.com` plus origins the user grants at runtime. Justifications are in [`security.md`](security.md) |
| | Trademarks in the name and listing | "Protect Video Bridge" uses "Protect" descriptively. A store reviewer could still object; consider a name without the trademark, such as "NVR HEVC Bridge" |
| Firefox Add-ons (AMO) | Source code for bundled or minified code | `wxt zip -b firefox` produces a sources zip. The README documents the build. |
| | Third-party binaries must be verifiable | libde265 builds from the pinned source. The hevc.js WASM is the unmodified npm artifact (version and integrity pinned); reviewers can compare it against the npm tarball. |
| | `data_collection_permissions` | Declared as `none`. The extension collects and transmits nothing. |

## 4. Ubiquiti terms and trademarks

- The extension uses no Ubiquiti code, assets or private keys, and does not modify Protect.
- It runs inside the user's own authenticated browser session. It never handles credentials or tokens and makes no requests of its own to Protect.
- It processes media that the Protect web application already fetched for that user, in the user's browser. Review the current Ubiquiti end-user terms for any clause on client modification or interoperability before public release; this repository does not reproduce those terms.
- Every extension page shows a disclaimer that the extension is not affiliated with Ubiquiti, and so does the store description. "UniFi" and "UniFi Protect" are used only to identify what the extension works with (nominative use).

## 5. Evidentiary use

The bridge re-encodes video for display. Displayed frames are a lossy H.264 derivative of the original HEVC recording. Recordings stored on the console are never modified, and Protect's own export function is unaffected and still produces the original footage. When footage matters as evidence, export it from Protect and preserve the original file. Do not screen-capture the bridged playback.
