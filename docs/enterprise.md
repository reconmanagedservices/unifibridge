# Enterprise and MSP deployment

This guide covers user story §9 (MSP and enterprise features). The extension reads **managed storage**, which browser policy delivers. Managed values are applied as defaults beneath the user's own choices, unless they are **locked**, in which case they always win. Every setting can also be overridden per site.

## 1. Choose a build

| Build | Command | Host access | Use when |
|---|---|---|---|
| Standard | `npm run zip:all` | `unifi.ui.com`, plus origins each user grants at runtime | Store installs; users enable their own consoles |
| Enterprise | `PVB_ENTERPRISE=1 npm run zip:all` | `*://*/*` granted at install, but activation is still limited to authorized origins at runtime | Force-installed fleets, so users see no per-site permission prompts |

With the enterprise build, use `restrictToAllowedOrigins: true` plus `allowedOrigins` so the bridge only ever runs on your consoles. You can also bound host access in the browser with `ExtensionSettings` → `runtime_allowed_hosts` / `runtime_blocked_hosts` (Chrome and Edge).

## 2. Policy schema

The schema is `src/public/managed-schema.json`, referenced from the Chrome and Edge manifest. These are the keys:

| Key | Type | Meaning |
|---|---|---|
| `allowedOrigins` | string[] | Origins where the bridge may activate, e.g. `https://192.168.1.1` or `https://nvr.example.com:7443`. `https://unifi.ui.com` is implicit unless restricted. |
| `restrictToAllowedOrigins` | boolean | Only `allowedOrigins` apply. Users cannot add sites, and `unifi.ui.com` is not implicit. |
| `defaults` | object | Default values for any setting (below). |
| `sites` | object | Per-origin setting overrides: `{ "https://nvr-a.example.com": { "performanceProfile": "performance" } }` |
| `locked` | string[] | Setting names users cannot change. The managed value wins, and the UI shows them as locked. |
| `disableDiagnosticsExport` | boolean | Hide the diagnostic report export. |

**Settings** (usable in `defaults` and `sites`):

| Setting | Type |
|---|---|
| `enabled` | boolean |
| `autoDetect` | boolean |
| `preferHardware` | boolean |
| `softwareFallback` | boolean |
| `correctCapabilityChecks` | boolean |
| `progressiveRescue` | boolean |
| `performanceProfile` | `automatic`, `maximum-quality`, `balanced`, `performance`, `security-workstation` or `custom` |
| `maxResolution` | `automatic`, `2160p`, `1440p`, `1080p`, `720p` or `480p` |
| `maxConcurrentDecoders` | integer 0–64 (0 = automatic) |
| `bitrateScale` | 0.25–4 |
| `backgroundPlayback` | boolean |
| `debugLogging` | boolean |
| `experimentalWebRtc` | boolean (testing only; leave off) |

**Precedence, from lowest to highest:** built-in defaults < managed `defaults` < user global < managed `sites[origin]` < user per-site. A `locked` key always takes the managed value.

### Example (MSP with three client consoles)

```json
{
  "allowedOrigins": ["https://10.10.0.1", "https://nvr.client-b.example", "https://unifi.ui.com"],
  "restrictToAllowedOrigins": true,
  "defaults": { "enabled": true, "preferHardware": true, "softwareFallback": true, "performanceProfile": "balanced" },
  "sites": {
    "https://nvr.client-b.example": { "performanceProfile": "security-workstation", "backgroundPlayback": true }
  },
  "locked": ["enabled", "softwareFallback"],
  "disableDiagnosticsExport": false
}
```

## 3. Deliver the policy

Replace `<extension-id>` with the ID from your store listing, or from your self-hosted package (pin it with a manifest `key` for self-hosting). The Firefox ID is `protect-video-bridge@reconms.invalid`. Change it before publishing to AMO under your own namespace.

### Chrome

- **Windows (GPO / Intune ADMX or OMA-URI):** registry key `HKLM\Software\Policies\Google\Chrome\3rdparty\extensions\<extension-id>\policy`. Each top-level key above is a value under it (REG_SZ JSON for objects and arrays, REG_DWORD for booleans).
- **macOS:** a configuration profile with payload domain `com.google.Chrome.extensions.<extension-id>`.
- **Linux:** `/etc/opt/chrome/policies/managed/protect-video-bridge.json`:
  ```json
  { "3rdparty": { "extensions": { "<extension-id>": { "allowedOrigins": ["https://10.10.0.1"], "restrictToAllowedOrigins": true } } } }
  ```
- **Force install:** `ExtensionSettings` → `"<extension-id>": { "installation_mode": "force_installed", "update_url": "https://clients2.google.com/service/update2/crx" }`. For self-hosting, point `update_url` at your own update manifest.
- Check the result at `chrome://policy`. The extension's options page shows managed values as locked.

### Microsoft Edge

The same structure applies, under `HKLM\SOFTWARE\Policies\Microsoft\Edge\3rdparty\extensions\<extension-id>\policy`. On macOS the payload domain is `com.microsoft.Edge.extensions.<extension-id>`. Force install with `ExtensionInstallForcelist` or `ExtensionSettings`; the update URL for Edge Add-ons is `https://edge.microsoft.com/extensionwebstorebase/v1/crx`. Check at `edge://policy`.

### Firefox

Use `policies.json` (in the `distribution/` folder of the install directory), or the equivalent ADMX or macOS profile keys:

```json
{
  "policies": {
    "ExtensionSettings": {
      "protect-video-bridge@reconms.invalid": {
        "installation_mode": "force_installed",
        "install_url": "https://addons.mozilla.org/firefox/downloads/latest/<amo-slug>/latest.xpi"
      }
    },
    "3rdparty": {
      "Extensions": {
        "protect-video-bridge@reconms.invalid": {
          "allowedOrigins": ["https://10.10.0.1"],
          "restrictToAllowedOrigins": true,
          "locked": ["enabled"]
        }
      }
    }
  }
}
```

Check at `about:policies`.

## 4. Portable settings (without policy)

**Options → Portable settings** exports and imports the user's settings and authorized sites as JSON. This is useful for MSP technicians who move between workstations that are not under management. Imported data is sanitized exactly like stored data. Imported sites keep their overrides but are **not** authorized: the user re-enables each one on the new computer, which also grants its host permission. Importing never grants access by itself.

## 5. Rollout checklist

1. Install on a pilot machine and open **Diagnostics → Run compatibility test**. It reports "native", "bridge works (decoder)" or "not supported", based on real decoded frames.
2. Open Protect on each console origin and confirm the popup shows **Bridging N**, with per-stream FPS and dropped frames.
3. Pick a performance profile per site. Use "Performance" or "Security Workstation" for multi-camera walls on modest hardware. See [`benchmarks.md`](benchmarks.md).
4. Lock the settings your security policy requires (`enabled`, `softwareFallback`) and decide on `disableDiagnosticsExport`.
5. Read [`licensing.md`](licensing.md) on HEVC patents before distributing outside a private deployment.
