// Isolated-world content script: delivers settings to the MAIN-world bridge,
// hosts the extension-origin engine frame and relays status to the
// background. Never touches media data itself.
import { startBridgeIsolated } from '../content-scripts/isolated-world';

export default defineContentScript({
  matches: ['https://unifi.ui.com/*'],
  registration: 'runtime',
  runAt: 'document_start',
  allFrames: true,
  main() {
    void startBridgeIsolated();
  },
});
