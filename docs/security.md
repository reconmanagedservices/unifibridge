# Security and privacy review

This review covers user story §10 (security and privacy) and the §15 "Security and Privacy" acceptance criteria.

## Data handling

| Question | Answer |
|---|---|
| Where is video processed? | Only in the user's browser: extension workers, or the page's main thread as a fallback. |
| Is any video, metadata or telemetry sent anywhere? | No. The extension code has no network calls except one: loading its own bundled WASM modules and sample clip from the extension package. A test (`tests/security`) asserts the manifest CSP allows no remote script origins. Firefox's `data_collection_permissions` is set to `none`. |
| Does it see credentials? | No. It never reads cookies, storage or auth headers, and makes no requests of its own to Protect. Protect fetches media with its own session, and the bridge only receives the bytes the page passes to `SourceBuffer.appendBuffer`. |
| What is stored? | In `storage.local`: settings, authorized origins, and the cached capability report (browser and decoder support, with no page data). Per-tab status is held only in the background's memory. |
| Is anything kept after playback? | No. Transcoded media exists only in the page's MSE buffers, which the player manages. Nothing is cached to disk. |
| What happens when authorization ends? | The bridge holds no session state, so playback stops when Protect stops receiving media. Removing a site's authorization or its host permission unregisters the content scripts. Already-open tabs stop at the next reload. |

## Permissions (least privilege)

| Permission | Why |
|---|---|
| `storage` | Settings, authorized sites and the capability cache. |
| `scripting` | Register content scripts at runtime, **only** for origins the user or administrator authorized. The manifest has no static `content_scripts`, which a test checks. |
| `activeTab` | Lets the popup check whether the current tab looks like Protect *before* the user grants the site. |
| Host `https://unifi.ui.com/*` | The default Protect cloud origin. |
| Optional host `*://*/*` | Requested **per origin** at runtime, from a user click in the popup or options page, for a local console such as `https://192.168.1.1` or a custom hostname. |

The **enterprise build** (`PVB_ENTERPRISE=1`) instead declares `*://*/*` as a granted host permission. Optional permissions cannot be pre-granted by policy, and force-installed fleets need no prompts. Activation is still limited at runtime to policy-listed origins (`allowedOrigins`, optionally with `restrictToAllowedOrigins`). See [`enterprise.md`](enterprise.md).

## Trust boundaries and validation

| Boundary | Threat | Mitigation |
|---|---|---|
| Web page → MAIN-world bridge | The page sees the same objects the bridge patches | The bridge exposes nothing privileged. It only transforms the page's own media and can do nothing the page could not already do. |
| MAIN world ↔ isolated content script (DOM `CustomEvent`s) | Page scripts can read and forge these events | Config is the only privileged direction, and the page can read it (it holds no secrets). Status coming from the page is size-limited (256 KB), truncated and type-checked (`parsePageStatus`). Config is parsed defensively, and the engine base must be an extension URL (`parsePageConfig`). |
| Page ↔ engine (`MessagePort`) | Malformed or hostile messages, oversized buffers | Every request and response is validated (`validateRequest` / `validateResponse`). Appends are capped at 64 MB, IDs and enum values are checked, and unknown messages are rejected. The MP4 parser is bounds-checked and rejects boxes over 256 MiB, with tests covering malformed input. |
| Other sites embedding `engine-host.html` (it must be web-accessible) | Using the extension's engine, or the extension origin's network access, as a confused deputy | The frame hands out ports only after redeeming a **single-use, 30-second grant** that the extension's content script registered with the background from an authorized origin and the same tab. Ports are posted only to that origin, never to `'*'`. The probe's sample URL must be one of the extension's own `/samples/*.mp4` files. An e2e test confirms that a foreign page embedding the frame gets no ports. |
| Malicious bitstreams → decoders | Memory-safety bugs in C/C++ decoders | Each decoder runs in its own WASM linear memory inside a worker. The worst case is a trap in that instance, which the transcoder catches, after which it falls back to the other decoder or reports failure. Neither can reach the page or the extension's privileged APIs. |
| Extension pages → background | Messages that spoof the popup or diagnostics pages | Privileged messages (`get-tab-status`, `sync-registrations`, `claim-engine-grant`) require the sender to be an extension page (`fromExtensionPage`). Page status and grants are accepted only from content scripts in a tab. |
| Storage and managed policy | Corrupt or hostile values | `sanitizeSettings` / `sanitizePolicy` keep only known keys with valid types and ranges. Origins are normalized, and only `http(s)` is accepted. |
| Supply chain | Remote code, unpinned dependencies | No remote code (MV3 CSP `script-src 'self' 'wasm-unsafe-eval'`). `package-lock.json` pins every dependency with integrity hashes. libde265 is pinned by commit and rebuilt reproducibly in CI. The hevc.js WASM is the unmodified npm artifact. |

## Diagnostics sanitization

The exportable report (`src/diagnostics/report.ts`):

- Redacts token-like query parameters (`token`, `auth`, `session`, `key`, `secret`, `password`, `cookie`).
- Redacts long hexadecimal identifiers, such as camera IDs.
- By default also redacts IPv4 and IPv6 addresses and URL hosts.
- Contains no footage, frames or thumbnails.

Including addresses is an explicit opt-in. Secrets are redacted either way. Administrators can disable report export with `disableDiagnosticsExport`. Tests cover each of these.

## Known limitations and residual risk

- The MAIN-world patch runs in the page's JavaScript realm. A compromised Protect page could tamper with the bridge, but such a page already controls its own video, so this grants no new capability.
- The isolated-world message format is readable by the page. It contains no secrets.
- `wasm-unsafe-eval` is needed to instantiate WebAssembly in extension pages. It does not allow JavaScript `eval`.
- Software HEVC decoders are large C/C++ code bases. WASM sandboxing limits the impact of a bug; keep both dependencies up to date. Dependabot or Renovate is recommended.
- CI runs `npm audit --audit-level=high` (0 known vulnerabilities at the time of writing). Not done: a third-party penetration test, which is recommended before public release.
