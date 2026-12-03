// Hidden extension-origin frame embedded in authorized Protect pages. It owns
// the decoding workers (extension CSP allows WebAssembly regardless of the
// page's CSP) and hands the page one MessagePort per worker.
import { browser } from 'wxt/browser';
import { ENGINE_PORTS_MESSAGE } from '../../shared/messages';
import { capabilityIsFresh, loadCapability, saveCapability } from '../../shared/storage';
import { EngineClient } from '../../protect/player-integration/engine-client';

function createWorker(): Worker {
  return new Worker(browser.runtime.getURL('/engine-worker.js'));
}

async function main() {
  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get('token') ?? '';
  const count = Math.max(1, Math.min(8, Number(params.get('workers')) || 2));
  if (!/^[a-f0-9]{32}$/.test(token) || window.parent === window) return;

  const pagePorts: MessagePort[] = [];
  for (let i = 0; i < count; i++) {
    const w = createWorker();
    const ch = new MessageChannel();
    w.postMessage({ t: 'connect' }, [ch.port1]);
    pagePorts.push(ch.port2);
  }
  window.parent.postMessage({ type: ENGINE_PORTS_MESSAGE, token }, '*', pagePorts);

  // Keep a verified capability report cached (used to decide whether the
  // bridge can work at all on this browser, and shown in diagnostics).
  const cached = await loadCapability();
  if (!capabilityIsFresh(cached)) {
    const w = createWorker();
    const ch = new MessageChannel();
    w.postMessage({ t: 'connect' }, [ch.port1]);
    const client = new EngineClient([ch.port2]);
    try {
      const report = await client.probe(browser.runtime.getURL('/samples/compat-hevc-320x180.mp4'));
      await saveCapability(report);
    } finally {
      w.terminate();
    }
  }
}

void main();
