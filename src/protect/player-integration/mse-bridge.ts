// Media Source Extensions bridge (runs in the page's MAIN world).
//
// When the page creates a SourceBuffer for HEVC that the browser cannot
// decode, we hand it a BridgedSourceBuffer instead. It implements the
// SourceBuffer interface, sends appended bytes through the decoding engine
// (HEVC → H.264, timestamps preserved) and appends the result to a real
// H.264 SourceBuffer on the *same* MediaSource. The page's own player, its
// <video> element, timeline, seeking, controls and fullscreen keep working,
// because the browser is still playing a normal MSE stream.
//
// Nothing here depends on Protect internals: any player that feeds HEVC fMP4
// into MSE is bridged the same way. Protect-specific behaviour lives in
// src/protect/version-compatibility.

import { avcCandidates, formatMime, isHevcCodec, mimeHasHevc, parseMime } from '../../codecs/detection/codec-strings';
import type { TranscoderStats } from '../../codecs/transcoding/types';
import type { EnginePrefs } from '../../shared/engine-protocol';
import type { EngineClient, EngineStream } from './engine-client';

export interface BridgeConfig {
  enabled: boolean;
  /** Report HEVC as supported to page capability checks when bridgeable. */
  correctCapabilityChecks: boolean;
  /** Decode streams for elements that are not visible. */
  backgroundPlayback: boolean;
  prefs: EnginePrefs;
  debug: boolean;
}

export interface BridgedStreamInfo {
  key: number;
  mime: string;
  outputMime: string;
  visible: boolean;
  suspended: boolean;
  failed: string | null;
  engine: TranscoderStats | null;
  video: {
    width: number;
    height: number;
    totalFrames: number;
    droppedFrames: number;
    bufferedAheadSec: number;
    paused: boolean;
  } | null;
}

export interface BridgeHost {
  config(): BridgeConfig;
  /** Lazily connect to the engine (first bridged stream triggers it). */
  engine(): Promise<EngineClient>;
  /** True once the engine reported that it cannot bridge at all. */
  bridgeKnownUnavailable(): boolean;
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string): void;
  onStreamFailure(info: { mime: string; error: string; video: HTMLVideoElement | null }): void;
}

interface Natives {
  isTypeSupported: (type: string) => boolean;
  addSourceBuffer: (this: MediaSource, type: string) => SourceBuffer;
  removeSourceBuffer: (this: MediaSource, sb: SourceBuffer) => void;
  endOfStream: (this: MediaSource, err?: EndOfStreamError) => void;
  canPlayType: (this: HTMLMediaElement, type: string) => CanPlayTypeResult;
  createObjectURL: (obj: Blob | MediaSource) => string;
  decodingInfo?: (this: MediaCapabilities, cfg: MediaDecodingConfiguration) => Promise<MediaCapabilitiesDecodingInfo>;
}

let natives: Natives | undefined;

/** Unpatched browser functions (captured before any patching). */
export function getNatives(): Natives {
  if (natives) return natives;
  natives = {
    isTypeSupported: MediaSource.isTypeSupported.bind(MediaSource),
    addSourceBuffer: MediaSource.prototype.addSourceBuffer,
    removeSourceBuffer: MediaSource.prototype.removeSourceBuffer,
    endOfStream: MediaSource.prototype.endOfStream,
    canPlayType: HTMLMediaElement.prototype.canPlayType,
    createObjectURL: URL.createObjectURL.bind(URL),
    decodingInfo: navigator.mediaCapabilities?.decodingInfo,
  };
  return natives;
}

const domErr = (name: string, msg: string) => new DOMException(msg, name);

/** Codec string list the real SourceBuffer is created with. */
export function outputMimeFor(mime: string, nativeSupports: (t: string) => boolean): string | null {
  const p = parseMime(mime);
  const rest = p.codecs.filter((c) => !isHevcCodec(c));
  // Without codec parameters we do not know the resolution; assume up to 4K.
  for (const avc of [...avcCandidates(3840, 2160, 30), 'avc1.640028', 'avc1.42E01E']) {
    const candidate = formatMime({ container: 'video/mp4', codecs: [avc, ...rest] });
    if (nativeSupports(candidate)) return candidate;
  }
  return null;
}

let streamKeys = 0;

class BridgedSourceBuffer extends EventTarget {
  readonly key = ++streamKeys;
  private _updating = false;
  private gen = 0;
  private stream: Promise<EngineStream>;
  private removed = false;
  failed: string | null = null;
  suspended = false;
  private pendingOffset: number | undefined;
  private opsSeen = new Set<string>();
  onupdatestart: ((this: SourceBuffer, ev: Event) => unknown) | null = null;
  onupdate: ((this: SourceBuffer, ev: Event) => unknown) | null = null;
  onupdateend: ((this: SourceBuffer, ev: Event) => unknown) | null = null;
  onerror: ((this: SourceBuffer, ev: Event) => unknown) | null = null;
  onabort: ((this: SourceBuffer, ev: Event) => unknown) | null = null;

  constructor(
    readonly ms: MediaSource,
    readonly mime: string,
    readonly outputMime: string,
    readonly real: SourceBuffer,
    private host: BridgeHost,
  ) {
    super();
    this.stream = host.engine().then((c) => c.open(mime, host.config().prefs));
    this.stream.catch((e) => this.fail(`engine unavailable: ${(e as Error).message}`));
  }

  // ---- SourceBuffer attributes ------------------------------------------
  get updating() {
    return this._updating;
  }
  get mode() {
    return this.real.mode;
  }
  set mode(v: AppendMode) {
    if (this._updating) throw domErr('InvalidStateError', 'SourceBuffer is updating');
    this.noteOp(`set mode=${String(v)}`);
    this.real.mode = v;
  }
  get buffered() {
    return this.real.buffered;
  }
  get timestampOffset() {
    return this.pendingOffset ?? this.real.timestampOffset;
  }
  set timestampOffset(v: number) {
    if (this._updating) throw domErr('InvalidStateError', 'SourceBuffer is updating');
    this.noteOp('set timestampOffset');
    // Frames the encoder still holds belong to the old timeline: the change is
    // applied to the real buffer just before the next append, after draining.
    const n = Number(v);
    if (n === (this.pendingOffset ?? this.real.timestampOffset)) return;
    this.pendingOffset = n;
  }
  get appendWindowStart() {
    return this.real.appendWindowStart;
  }
  set appendWindowStart(v: number) {
    if (this._updating) throw domErr('InvalidStateError', 'SourceBuffer is updating');
    this.real.appendWindowStart = v;
  }
  get appendWindowEnd() {
    return this.real.appendWindowEnd;
  }
  set appendWindowEnd(v: number) {
    if (this._updating) throw domErr('InvalidStateError', 'SourceBuffer is updating');
    this.real.appendWindowEnd = v;
  }
  get audioTracks() {
    return (this.real as unknown as { audioTracks: unknown }).audioTracks;
  }
  get videoTracks() {
    return (this.real as unknown as { videoTracks: unknown }).videoTracks;
  }
  get textTracks() {
    return (this.real as unknown as { textTracks: unknown }).textTracks;
  }

  // ---- methods ------------------------------------------------------------
  appendBuffer(data: BufferSource): void {
    this.checkUsable();
    if (this._updating) throw domErr('InvalidStateError', 'SourceBuffer is updating');
    // Copy now: the caller may reuse its buffer after appendBuffer returns.
    const bytes = ArrayBuffer.isView(data)
      ? (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
      : (data as ArrayBuffer).slice(0);
    this.begin();
    const gen = this.gen;
    void (async () => {
      try {
        const stream = await this.stream;
        if (this.pendingOffset !== undefined) {
          const offset = this.pendingOffset;
          for (const b of await stream.flush()) {
            if (gen !== this.gen) return;
            await this.appendReal(b);
          }
          if (gen !== this.gen) return;
          this.real.timestampOffset = offset;
          if (this.pendingOffset === offset) this.pendingOffset = undefined;
        }
        const out = await stream.append(bytes);
        if (gen !== this.gen) return;
        for (const b of out) {
          if (gen !== this.gen) return;
          await this.appendReal(b);
        }
        if (gen !== this.gen) return;
        this.end();
      } catch (e) {
        if (gen !== this.gen) return;
        this.fail((e as Error).message);
        this._updating = false;
        this.fire('error');
        this.fire('updateend');
      }
    })();
  }

  remove(start: number, end: number): void {
    this.checkUsable();
    this.noteOp('remove()');
    if (this._updating) throw domErr('InvalidStateError', 'SourceBuffer is updating');
    this.begin();
    const gen = this.gen;
    void this.waitReal(() => this.real.remove(start, end)).then(
      () => gen === this.gen && this.end(),
      () => {
        if (gen !== this.gen) return;
        this._updating = false;
        this.fire('error');
        this.fire('updateend');
      },
    );
  }

  abort(): void {
    if (this.removed) throw domErr('InvalidStateError', 'SourceBuffer was removed');
    if (this.ms.readyState !== 'open') throw domErr('InvalidStateError', 'MediaSource is not open');
    this.noteOp('abort()');
    this.gen++;
    void this.stream.then((s) => s.discontinuity(), () => {});
    if (this.real.updating) {
      try {
        this.real.abort();
      } catch {
        /* ignore */
      }
    }
    if (this.pendingOffset !== undefined) {
      // The discontinuity discards anything held from the old timeline, so
      // the new offset can apply right away (the next append would anyway).
      try {
        this.real.timestampOffset = this.pendingOffset;
        this.pendingOffset = undefined;
      } catch {
        /* still updating: applied before the next append */
      }
    }
    if (this._updating) {
      this._updating = false;
      this.fire('abort');
      this.fire('updateend');
    }
  }

  changeType(type: string): void {
    this.checkUsable();
    if (this._updating) throw domErr('InvalidStateError', 'SourceBuffer is updating');
    if (mimeHasHevc(type)) {
      // Still HEVC: keep bridging; parameters may differ, so restart cleanly.
      void this.stream.then((s) => s.discontinuity(), () => {});
      return;
    }
    // Leaving HEVC: the page now appends natively playable data. Close the
    // engine stream and pass data straight through.
    this.real.changeType(type);
    void this.stream.then((s) => s.close(), () => {});
    this.stream = Promise.resolve(passthroughStream());
  }

  // ---- bridge internals ---------------------------------------------------
  /** Record (once per kind) which SourceBuffer operations the page uses. */
  private noteOp(op: string) {
    if (this.opsSeen.has(op)) return;
    this.opsSeen.add(op);
    this.host.log('info', `page SourceBuffer #${this.key}: first ${op}`);
  }

  engineStream(): Promise<EngineStream> {
    return this.stream;
  }

  setSuspended(s: boolean) {
    if (s === this.suspended) return;
    this.suspended = s;
    void this.stream.then((st) => st.suspend(s), () => {});
  }

  async flushEngine(): Promise<void> {
    const out = await (await this.stream).flush();
    for (const b of out) await this.appendReal(b);
  }

  detach() {
    this.removed = true;
    this.gen++;
    void this.stream.then((s) => s.close(), () => {});
  }

  private checkUsable() {
    if (this.removed) throw domErr('InvalidStateError', 'SourceBuffer was removed');
    if (this.ms.readyState === 'closed') throw domErr('InvalidStateError', 'MediaSource is closed');
  }

  private begin() {
    this._updating = true;
    queueMicrotask(() => this.fire('updatestart'));
  }

  private end() {
    this._updating = false;
    this.fire('update');
    this.fire('updateend');
  }

  private fire(type: string) {
    const ev = new Event(type);
    const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
    if (typeof handler === 'function') {
      try {
        handler.call(this, ev);
      } catch (e) {
        queueMicrotask(() => {
          throw e;
        });
      }
    }
    this.dispatchEvent(ev);
  }

  private fail(reason: string) {
    if (this.failed) return;
    this.failed = reason;
    this.host.log('error', `bridge stream failed: ${reason}`);
    this.host.onStreamFailure({ mime: this.mime, error: reason, video: videoForMediaSource(this.ms) });
  }

  /** Run an operation on the real SourceBuffer and wait for its updateend. */
  private waitReal(op: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => {
        this.real.removeEventListener('updateend', done);
        this.real.removeEventListener('error', err);
        resolve();
      };
      const err = () => {
        this.real.removeEventListener('updateend', done);
        this.real.removeEventListener('error', err);
        reject(new Error('real SourceBuffer error'));
      };
      this.real.addEventListener('updateend', done);
      this.real.addEventListener('error', err);
      try {
        op();
      } catch (e) {
        this.real.removeEventListener('updateend', done);
        this.real.removeEventListener('error', err);
        reject(e);
      }
    });
  }

  private async appendReal(buf: ArrayBuffer): Promise<void> {
    if (this.ms.readyState === 'closed') throw new Error('MediaSource closed');
    try {
      await this.waitReal(() => this.real.appendBuffer(buf));
    } catch (e) {
      if ((e as DOMException).name !== 'QuotaExceededError') throw e;
      // The page cannot see this quota error synchronously (its append
      // already returned), so evict old media behind the playhead and retry.
      const v = videoForMediaSource(this.ms);
      const keepFrom = v ? v.currentTime - 10 : 0;
      const b = this.real.buffered;
      if (b.length && keepFrom > b.start(0)) {
        await this.waitReal(() => this.real.remove(0, keepFrom));
        await this.waitReal(() => this.real.appendBuffer(buf));
      } else throw e;
    }
  }
}

function passthroughStream(): EngineStream {
  return {
    append: async (d: ArrayBuffer) => [d],
    flush: async () => [],
    abort() {},
    discontinuity() {},
    suspend() {},
    close() {},
  } as unknown as EngineStream;
}

// --------------------------------------------------------------- registries

const bridgedByMs = new WeakMap<MediaSource, Set<BridgedSourceBuffer>>();
const allBridged = new Set<BridgedSourceBuffer>();
const msByUrl = new Map<string, WeakRef<MediaSource>>();
const videoByMs = new WeakMap<MediaSource, WeakRef<HTMLVideoElement>>();
const bridgedVideos = new Set<WeakRef<HTMLVideoElement>>();

export function isKnownMediaSourceUrl(url: string): boolean {
  return msByUrl.has(url);
}

export function videoForMediaSource(ms: MediaSource): HTMLVideoElement | null {
  return videoByMs.get(ms)?.deref() ?? null;
}

export function bridgedStreams(): BridgedSourceBuffer[] {
  return [...allBridged];
}

// ------------------------------------------------------------------ install

export interface InstalledBridge {
  collectInfo(): Promise<BridgedStreamInfo[]>;
  /** Re-evaluate visibility for all bridged elements. */
  refreshVisibility(): void;
  activeCount(): number;
}

/** A stream buffered less than this far ahead counts as live. */
const LIVE_AHEAD_SEC = 3;
/** How long a live stream must stay hidden before it is suspended. */
const SUSPEND_AFTER_MS = 2000;

export function installMseBridge(host: BridgeHost): InstalledBridge {
  const N = getNatives();
  const MSproto = MediaSource.prototype;

  const canBridge = (type: string): boolean => {
    const cfg = host.config();
    if (!cfg.enabled || host.bridgeKnownUnavailable()) return false;
    if (!mimeHasHevc(type) || N.isTypeSupported(type)) return false;
    if (typeof VideoEncoder === 'undefined' || typeof WebAssembly !== 'object') return false;
    return outputMimeFor(type, N.isTypeSupported) !== null;
  };

  // -- capability checks (false-incompatibility correction) ------------------
  define(MediaSource, 'isTypeSupported', function isTypeSupported(type: string) {
    if (N.isTypeSupported(type)) return true;
    return host.config().correctCapabilityChecks && canBridge(String(type));
  });

  define(HTMLMediaElement.prototype, 'canPlayType', function canPlayType(this: HTMLMediaElement, type: string) {
    const r = N.canPlayType.call(this, type);
    if (r || !host.config().correctCapabilityChecks) return r;
    // Progressive (non-MSE) HEVC is handled by the progressive rescue path.
    return canBridge(String(type)) ? 'maybe' : r;
  });

  if (N.decodingInfo && typeof MediaCapabilities !== 'undefined') {
    define(MediaCapabilities.prototype, 'decodingInfo', async function decodingInfo(this: MediaCapabilities, cfg: MediaDecodingConfiguration) {
      const r = await N.decodingInfo!.call(this, cfg);
      const ct = cfg?.video?.contentType;
      if (!r.supported && ct && host.config().correctCapabilityChecks && canBridge(ct)) {
        // Honest about cost: bridged playback is neither smooth-guaranteed
        // nor power efficient.
        return { ...r, supported: true, smooth: false, powerEfficient: false };
      }
      return r;
    });
  }

  // -- SourceBuffer creation --------------------------------------------------
  define(MSproto, 'addSourceBuffer', function addSourceBuffer(this: MediaSource, type: string) {
    if (!canBridge(String(type))) return N.addSourceBuffer.call(this, type);
    const outMime = outputMimeFor(type, N.isTypeSupported)!;
    const real = N.addSourceBuffer.call(this, outMime);
    const sb = new BridgedSourceBuffer(this, String(type), outMime, real, host);
    let set = bridgedByMs.get(this);
    if (!set) bridgedByMs.set(this, (set = new Set()));
    set.add(sb);
    allBridged.add(sb);
    host.log('info', `bridging ${type} → ${outMime}`);
    const cleanup = () => {
      for (const b of bridgedByMs.get(this) ?? []) {
        b.detach();
        allBridged.delete(b);
      }
      bridgedByMs.delete(this);
    };
    this.addEventListener('sourceclose', cleanup, { once: true });
    queueMicrotask(() => applyVisibility(this));
    return sb as unknown as SourceBuffer;
  });

  define(MSproto, 'removeSourceBuffer', function removeSourceBuffer(this: MediaSource, sb: SourceBuffer) {
    const bridged = sb as unknown as BridgedSourceBuffer;
    if (allBridged.has(bridged)) {
      bridged.detach();
      allBridged.delete(bridged);
      bridgedByMs.get(this)?.delete(bridged);
      return N.removeSourceBuffer.call(this, bridged.real);
    }
    return N.removeSourceBuffer.call(this, sb);
  });

  define(MSproto, 'endOfStream', function endOfStream(this: MediaSource, err?: EndOfStreamError) {
    const set = bridgedByMs.get(this);
    if (!set?.size || err) return N.endOfStream.call(this, err);
    for (const b of set) if (b.updating) throw domErr('InvalidStateError', 'a SourceBuffer is updating');
    if (this.readyState !== 'open') throw domErr('InvalidStateError', 'MediaSource is not open');
    // Drain frames still held by decoders/encoders before ending the stream.
    void Promise.all([...set].map((b) => b.flushEngine().catch(() => {}))).then(() => {
      if (this.readyState === 'open') N.endOfStream.call(this);
    });
  });

  // -- MediaSource ↔ <video> association (for visibility & metrics) ----------
  define(URL, 'createObjectURL', function createObjectURL(obj: Blob | MediaSource) {
    const url = N.createObjectURL(obj);
    if (typeof MediaSource !== 'undefined' && obj instanceof MediaSource) msByUrl.set(url, new WeakRef(obj));
    return url;
  });

  const associate = (e: Event) => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement)) return;
    const src = v.currentSrc || v.src;
    const ms = msByUrl.get(src)?.deref() ?? (v.srcObject instanceof MediaSource ? v.srcObject : undefined);
    if (!ms) return;
    videoByMs.set(ms, new WeakRef(v));
    observeVideo(v);
  };
  document.addEventListener('loadstart', associate, true);
  document.addEventListener('loadedmetadata', associate, true);

  // -- visibility-based suspension (multi-camera resource management) --------
  const visible = new WeakMap<HTMLVideoElement, boolean>();
  const io =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          for (const en of entries) {
            const v = en.target as HTMLVideoElement;
            visible.set(v, en.isIntersecting && en.intersectionRect.width > 1 && en.intersectionRect.height > 1);
            const ms = msForVideo(v);
            if (ms) applyVisibility(ms);
          }
        })
      : null;
  const observed = new WeakSet<HTMLVideoElement>();
  function observeVideo(v: HTMLVideoElement) {
    if (observed.has(v)) return;
    observed.add(v);
    bridgedVideos.add(new WeakRef(v));
    io?.observe(v);
    v.addEventListener('waiting', () => jumpSmallGap(v));
  }
  function msForVideo(v: HTMLVideoElement): MediaSource | undefined {
    const src = v.currentSrc || v.src;
    return msByUrl.get(src)?.deref() ?? (v.srcObject instanceof MediaSource ? v.srcObject : undefined);
  }
  /**
   * Whether the element plays media that arrives just in time (a live feed).
   * Only such streams may be suspended: a recording that the page buffers
   * ahead must never lose frames, or it plays with holes later. Nothing
   * buffered yet counts as not live (the page may be preloading).
   */
  function isLiveLike(v: HTMLVideoElement): boolean {
    const b = v.buffered;
    if (!b.length) return false;
    return b.end(b.length - 1) - v.currentTime < LIVE_AHEAD_SEC;
  }
  function wantsDecoding(ms: MediaSource): boolean {
    if (host.config().backgroundPlayback) return true;
    const v = videoForMediaSource(ms);
    if (!v) return true; // unknown element: never starve it
    const shown = document.visibilityState !== 'hidden' && (visible.get(v) ?? true);
    // An ended MediaSource receives no more data, so there is nothing to save.
    return shown || ms.readyState !== 'open' || !isLiveLike(v);
  }
  const hiddenSince = new WeakMap<MediaSource, number>();
  const resumedAt = new WeakMap<HTMLVideoElement, number>();
  function applyVisibility(ms: MediaSource) {
    const want = wantsDecoding(ms);
    if (want) hiddenSince.delete(ms);
    else if (!hiddenSince.has(ms)) hiddenSince.set(ms, performance.now());
    // Suspend only after staying hidden for a while: layout changes (opening
    // a camera, switching views) briefly report elements as not visible.
    const suspend = !want && performance.now() - (hiddenSince.get(ms) ?? Infinity) >= SUSPEND_AFTER_MS;
    for (const b of bridgedByMs.get(ms) ?? []) {
      const was = b.suspended;
      b.setSuspended(suspend);
      if (was && !suspend) {
        const v = videoForMediaSource(ms);
        if (v) {
          resumedAt.set(v, performance.now());
          setTimeout(() => jumpSmallGap(v), 500);
        }
      }
    }
  }
  document.addEventListener('visibilitychange', () => {
    for (const b of allBridged) applyVisibility(b.ms);
  });
  // Re-evaluate periodically: buffering and the hidden-for timer change
  // without any visibility event.
  setInterval(() => {
    for (const b of allBridged) applyVisibility(b.ms);
  }, 1000);

  /**
   * After resuming a suspended live stream the buffer can contain a gap;
   * hop over it. Only right after our own resume: the page's own stalls and
   * seeks are left to the page's player.
   */
  function jumpSmallGap(v: HTMLVideoElement) {
    const since = resumedAt.get(v);
    if (since === undefined || performance.now() - since > 10_000) return;
    const ms = msForVideo(v);
    if (!ms || !bridgedByMs.get(ms)?.size) return;
    const b = v.buffered;
    const t = v.currentTime;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) > t && b.start(i) - t < 5) {
        const inRange = i > 0 && b.end(i - 1) > t + 0.1;
        if (!inRange) {
          host.log('debug', `jumping buffered gap ${t.toFixed(2)} → ${b.start(i).toFixed(2)}`);
          v.currentTime = b.start(i) + 0.01;
        }
        return;
      }
    }
  }

  return {
    activeCount: () => allBridged.size,
    refreshVisibility: () => {
      for (const b of allBridged) applyVisibility(b.ms);
    },
    async collectInfo() {
      let engineStats: Map<number, TranscoderStats> = new Map();
      if (allBridged.size) {
        try {
          const client = await host.engine();
          // Engine ids are assigned in open() order per client; map by key.
          const list = await client.stats();
          engineStats = new Map(list.map((s) => [s.id, s.stats]));
        } catch {
          /* engine not available */
        }
      }
      const out: BridgedStreamInfo[] = [];
      for (const b of allBridged) {
        const v = videoForMediaSource(b.ms);
        let ahead = 0;
        if (v) {
          const br = v.buffered;
          for (let i = 0; i < br.length; i++) if (br.start(i) <= v.currentTime && br.end(i) >= v.currentTime) ahead = br.end(i) - v.currentTime;
        }
        const q = v?.getVideoPlaybackQuality?.();
        const stream = await b.engineStream().catch(() => null);
        out.push({
          key: b.key,
          mime: b.mime,
          outputMime: b.outputMime,
          visible: !b.suspended,
          suspended: b.suspended,
          failed: b.failed,
          engine: stream ? engineStats.get(stream.id) ?? null : null,
          video: v
            ? {
                width: v.videoWidth,
                height: v.videoHeight,
                totalFrames: q?.totalVideoFrames ?? 0,
                droppedFrames: q?.droppedVideoFrames ?? 0,
                bufferedAheadSec: Math.round(ahead * 10) / 10,
                paused: v.paused,
              }
            : null,
        });
      }
      return out;
    },
  };
}

/**
 * Replace a method while keeping it looking native-ish (name/length) and
 * non-enumerable, like the original.
 */
export function define<T extends object>(target: T, key: string, fn: (...args: never[]) => unknown) {
  const orig = (target as Record<string, unknown>)[key] as { length?: number } | undefined;
  try {
    Object.defineProperty(fn, 'name', { value: key });
    if (orig && typeof orig.length === 'number') Object.defineProperty(fn, 'length', { value: orig.length });
  } catch {
    /* ignore */
  }
  Object.defineProperty(target, key, { value: fn, writable: true, configurable: true, enumerable: false });
}
