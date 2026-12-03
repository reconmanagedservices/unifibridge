// Decoding engine worker (extension origin). Receives MessagePorts and serves
// the engine protocol on each.
import { setHevcJsBaseUrl } from '../codecs/wasm/hevcjs-backend';
import { setWasmBaseUrl } from '../codecs/wasm/wasm-backend';
import { EngineCore } from '../workers/engine-core';

export default defineUnlistedScript(() => {
  const wasmBase = new URL('/wasm/', self.location.href).href;
  setWasmBaseUrl(wasmBase);
  setHevcJsBaseUrl(wasmBase);
  const core = new EngineCore();
  self.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { t?: string } | null;
    if (d?.t === 'connect' && e.ports[0]) core.attach(e.ports[0]);
  });
});
