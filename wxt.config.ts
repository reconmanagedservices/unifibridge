import { defineConfig } from 'wxt';

// Enterprise builds move the broad host permission from optional to granted so
// that force-installed deployments can activate on policy-listed origins
// without a per-origin prompt. Activation is still limited to authorized
// origins at runtime (see src/background/site-registry.ts).
const ENTERPRISE = process.env.PVB_ENTERPRISE === '1';

export default defineConfig({
  srcDir: 'src',
  entrypointsDir: 'entrypoints',
  publicDir: 'src/public',
  outDir: process.env.PVB_OUT_DIR ?? '.output',
  modules: ['@wxt-dev/module-react'],
  manifestVersion: 3,
  manifest: ({ browser }) => ({
    name: 'Protect Video Bridge',
    short_name: 'Protect Bridge',
    description:
      'Independent extension that plays UniFi Protect H.265 (Enhanced Encoding) video locally in browsers without native HEVC support. Not affiliated with Ubiquiti.',
    permissions: ['storage', 'scripting', 'activeTab'],
    host_permissions: ENTERPRISE ? ['*://*/*'] : ['https://unifi.ui.com/*'],
    optional_host_permissions: ENTERPRISE ? [] : ['*://*/*'],
    web_accessible_resources: [
      {
        resources: ['engine-host.html', 'wasm/*.wasm', 'samples/*.mp4'],
        matches: ['<all_urls>'],
      },
    ],
    content_security_policy: {
      extension_pages:
        "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'",
    },
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: {
              id: 'protect-video-bridge@reconms.invalid',
              strict_min_version: '128.0',
              data_collection_permissions: { required: ['none'] },
            },
          },
        }
      : {
          storage: { managed_schema: 'managed-schema.json' },
          minimum_chrome_version: '116',
        }),
  }),
});
