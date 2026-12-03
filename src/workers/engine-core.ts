// The decoding engine: owns one Transcoder per bridged SourceBuffer and
// serves requests from any number of connected ports (one per page / frame).
// Runs inside a dedicated Web Worker so decoding never blocks the page.

import { probeCapabilities } from '../codecs/detection/capabilities';
import { defaultDecoderFactory, setDecoderPolicy } from '../codecs/transcoding/decoder-factory';
import { Transcoder } from '../codecs/transcoding/transcoder';
import { WebCodecsAvcEncoder, defaultBitrate } from '../codecs/webcodecs/avc-encoder';
import { autoMaxSoftwareDecoders } from '../performance/resources';
import { type EngineResponse, type EnginePrefs, validateRequest } from '../shared/engine-protocol';

export const ENGINE_VERSION = '1';

interface Stream {
  tx: Transcoder;
  prefs: EnginePrefs;
  /** Serialises operations: MSE semantics are strictly ordered. */
  chain: Promise<void>;
  port: MessagePort | PortLike;
}

export interface PortLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
}

export class EngineCore {
  private streams = new Map<string, Stream>();
  private softwareSlots = 0;
  private maxSoftware = 0; // 0 = automatic
  private nextPortId = 1;

  constructor() {
    setDecoderPolicy({
      acquireSoftwareSlot: () => {
        const max = this.maxSoftware || autoMaxSoftwareDecoders();
        if (this.softwareSlots >= max) return false;
        this.softwareSlots++;
        return true;
      },
      releaseSoftwareSlot: () => {
        this.softwareSlots = Math.max(0, this.softwareSlots - 1);
      },
    });
  }

  /** Attach a port; returns a function that detaches it and frees its streams. */
  attach(port: MessagePort): () => void {
    const pid = this.nextPortId++;
    port.onmessage = (e: MessageEvent) => this.handle(pid, port, e.data);
    port.start?.();
    port.postMessage({ t: 'ready', version: ENGINE_VERSION } satisfies EngineResponse);
    return () => this.detach(pid);
  }

  detach(pid: number): void {
    for (const [key, s] of this.streams) {
      if (key.startsWith(`${pid}:`)) {
        s.tx.close();
        this.streams.delete(key);
      }
    }
  }

  activeStreams(): number {
    return this.streams.size;
  }

  handle(pid: number, port: PortLike, raw: unknown): void {
    const msg = validateRequest(raw);
    if (!msg) {
      port.postMessage({ t: 'error', id: 0, seq: 0, message: 'invalid request', fatal: false } satisfies EngineResponse);
      return;
    }
    const send = (r: EngineResponse, transfer: Transferable[] = []) => port.postMessage(r, transfer);
    if (msg.t === 'probe') {
      void (async () => {
        let sampleBytes: Uint8Array | undefined;
        // validateRequest already limits sampleUrl to bundled samples; in the
        // extension's own workers also require our own origin.
        const sameOrigin = !/-extension:$/.test(self.location.protocol) || new URL(msg.sampleUrl ?? '', self.location.href).origin === self.location.origin;
        if (msg.sampleUrl && sameOrigin) {
          try {
            sampleBytes = new Uint8Array(await (await fetch(msg.sampleUrl)).arrayBuffer());
          } catch {
            /* report without the bridge test */
          }
        }
        const report = await probeCapabilities({ sampleBytes });
        setDecoderPolicy({ webCodecsHevcVerified: report.webCodecsHevcVerified });
        send({ t: 'probe-result', seq: msg.seq, report });
      })();
      return;
    }
    if (msg.t === 'stats') {
      const streams = [...this.streams.entries()]
        .filter(([k]) => k.startsWith(`${pid}:`))
        .map(([k, s]) => ({ id: Number(k.split(':')[1]), stats: { ...s.tx.stats } }));
      send({ t: 'stats-result', seq: msg.seq, streams });
      return;
    }
    const key = `${pid}:${msg.id}`;
    if (msg.t === 'open') {
      this.streams.get(key)?.tx.close();
      this.maxSoftware = msg.prefs.maxSoftwareDecoders;
      setDecoderPolicy({ softwareFallback: msg.prefs.softwareFallback });
      const prefs = msg.prefs;
      const tx = new Transcoder({
        decoderFactory: defaultDecoderFactory,
        encoderFactory: (o) =>
          WebCodecsAvcEncoder.create({ ...o, bitrate: Math.round(defaultBitrate(o.width, o.height, o.fps) * prefs.bitrateScale) }),
        preferHardware: prefs.preferHardware,
        maxHeight: prefs.maxHeight,
      });
      this.streams.set(key, { tx, prefs, chain: Promise.resolve(), port });
      return;
    }
    const s = this.streams.get(key);
    if (!s) {
      if (msg.t !== 'close') {
        const seq = 'seq' in msg ? msg.seq : 0;
        send({ t: 'error', id: msg.id, seq, message: 'unknown stream', fatal: true });
      }
      return;
    }
    const enqueue = (fn: () => Promise<void>) => {
      s.chain = s.chain.then(fn, fn);
    };
    switch (msg.t) {
      case 'append':
        enqueue(async () => {
          try {
            const out = await s.tx.append(new Uint8Array(msg.data));
            const bufs = out.map(toTransferable);
            send({ t: 'appended', id: msg.id, seq: msg.seq, out: bufs }, bufs);
          } catch (e) {
            s.tx.stats.errors++;
            s.tx.stats.lastError = (e as Error).message;
            s.tx.stats.state = 'failed';
            send({ t: 'error', id: msg.id, seq: msg.seq, message: (e as Error).message, fatal: true });
          }
        });
        break;
      case 'flush':
        enqueue(async () => {
          try {
            const out = await s.tx.flush();
            const bufs = out.map(toTransferable);
            send({ t: 'flushed', id: msg.id, seq: msg.seq, out: bufs }, bufs);
          } catch (e) {
            send({ t: 'error', id: msg.id, seq: msg.seq, message: (e as Error).message, fatal: false });
          }
        });
        break;
      case 'abort':
        // Takes effect after in-flight work, matching MSE abort ordering.
        enqueue(async () => s.tx.resetParser());
        break;
      case 'discontinuity':
        enqueue(() => s.tx.discontinuity());
        break;
      case 'suspend':
        enqueue(() => s.tx.setSuspended(msg.suspended));
        break;
      case 'close':
        enqueue(async () => {
          s.tx.close();
          this.streams.delete(key);
        });
        break;
    }
  }
}

function toTransferable(b: Uint8Array): ArrayBuffer {
  if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength && b.buffer instanceof ArrayBuffer) return b.buffer;
  return b.slice().buffer as ArrayBuffer;
}

