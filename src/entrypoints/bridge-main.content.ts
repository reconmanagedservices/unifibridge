// MAIN-world content script: patches MSE / media capability APIs before the
// page's scripts run. Registered at runtime only for authorized origins.
import { startBridgeMain } from '../content-scripts/main-world';

export default defineContentScript({
  matches: ['https://unifi.ui.com/*'],
  registration: 'runtime',
  world: 'MAIN',
  runAt: 'document_start',
  allFrames: true,
  main() {
    startBridgeMain();
  },
});
