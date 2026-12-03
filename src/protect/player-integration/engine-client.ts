// Page-side client for the decoding engine. Holds one MessagePort per engine
// worker and spreads streams across them (least-loaded first), so several
// cameras decode in parallel on separate threads.

import type { TranscoderStats } from '../../codecs/transcoding/types';
import type { CapabilityReport } from '../../codecs/detection/capabilities';
import { type EnginePrefs, type EngineResponse, validateResponse } from '../../shared/engine-protocol';

type Pending = { resolve: (r: EngineResponse) => void; reject: (e: Error) => void };

class PortConn {
  private pending = new Map<string, Pending>();
  streams = 0;
  ready: Promise<void>;
  private markReady!: () => void;
  constructor(readonly port: MessagePort) {
    this.ready = new Promise((r) => (this.markReady = r));
    port.onmessage = (e) => this.onMessage(e.data);
    port.start();
  }
  private onMessage(raw: unknown) {
    const msg = validateResponse(raw);
    if (!msg) return;
    if (msg.t === 'ready') {
      this.markReady();
      return;
    }
    const key = 'id' in msg ? `${msg.t === 'error' ? '*' : msg.t}:${msg.id}:${msg.seq}` : `${msg.t}:${msg.seq}`;
    if (msg.t === 'error') {
      // Errors are routed by id+seq regardless of the request type.
      for (const [k, p] of this.pending) {
        const [, id, seq] = k.split(':');
        if (Number(id) === msg.id && Number(seq) === msg.seq) {
          this.pending.delete(k);
          p.resolve(msg);
          return;
        }
      }
      return;
    }
    const p = this.pending.get(key);
    if (p) {
      this.pending.delete(key);
      p.resolve(msg);
    }
  }
  request(kind: string, idSeq: string, msg: unknown, transfer: Transferable[] = []): Promise<EngineResponse> {
    return new Promise((resolve, reject) => {
      this.pending.set(`${kind}:${idSeq}`, { resolve, reject });
      this.port.postMessage(msg, transfer);
    });
  }
  send(msg: unknown) {
    this.port.postMessage(msg);
  }
  failAll(err: Error) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

export class EngineStream {
  private seq = 0;
  constructor(
    private conn: PortConn,
    readonly id: number,
    private onClose: () => void,
  ) {}

  async append(data: ArrayBuffer): Promise<ArrayBuffer[]> {
    const seq = ++this.seq;
    const r = await this.conn.request('appended', `${this.id}:${seq}`, { t: 'append', id: this.id, seq, data }, [data]);
    if (r.t === 'error') throw Object.assign(new Error(r.message), { fatal: r.fatal });
    return r.t === 'appended' ? r.out : [];
  }

  async flush(): Promise<ArrayBuffer[]> {
    const seq = ++this.seq;
    const r = await this.conn.request('flushed', `${this.id}:${seq}`, { t: 'flush', id: this.id, seq });
    if (r.t === 'error') throw new Error(r.message);
    return r.t === 'flushed' ? r.out : [];
  }

  abort() {
    this.conn.send({ t: 'abort', id: this.id });
  }
  discontinuity() {
    this.conn.send({ t: 'discontinuity', id: this.id });
  }
  suspend(suspended: boolean) {
    this.conn.send({ t: 'suspend', id: this.id, suspended });
  }
  close() {
    this.conn.send({ t: 'close', id: this.id });
    this.onClose();
  }
}

export class EngineClient {
  private conns: PortConn[] = [];
  private nextId = 1;
  private seq = 0;

  constructor(ports: MessagePort[]) {
    if (!ports.length) throw new Error('engine client needs at least one port');
    this.conns = ports.map((p) => new PortConn(p));
  }

  get workerCount() {
    return this.conns.length;
  }

  async open(mime: string, prefs: EnginePrefs): Promise<EngineStream> {
    const conn = this.conns.reduce((a, b) => (b.streams < a.streams ? b : a));
    await conn.ready;
    conn.streams++;
    const id = this.nextId++;
    // Software decoder budget is split across workers.
    const perWorker = prefs.maxSoftwareDecoders ? Math.max(1, Math.ceil(prefs.maxSoftwareDecoders / this.conns.length)) : 0;
    conn.send({ t: 'open', id, mime, prefs: { ...prefs, maxSoftwareDecoders: perWorker } });
    let closed = false;
    return new EngineStream(conn, id, () => {
      if (!closed) {
        closed = true;
        conn.streams--;
      }
    });
  }

  async probe(sampleUrl?: string): Promise<CapabilityReport> {
    const conn = this.conns[0]!;
    await conn.ready;
    const seq = ++this.seq;
    const r = await conn.request('probe-result', `${seq}`, { t: 'probe', seq, sampleUrl });
    if (r.t !== 'probe-result') throw new Error('probe failed');
    return r.report;
  }

  async stats(): Promise<{ id: number; stats: TranscoderStats }[]> {
    const all = await Promise.all(
      this.conns.map(async (c) => {
        const seq = ++this.seq;
        const r = await c.request('stats-result', `${seq}`, { t: 'stats', seq });
        return r.t === 'stats-result' ? r.streams : [];
      }),
    );
    return all.flat();
  }
}
