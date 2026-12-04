// Records how the page actually delivers video, so a diagnostics report can
// tell whether Protect used MSE (which the bridge handles), WebRTC, or a
// plain <video src>. Observes only: every wrapped API calls straight through
// and returns the original result. Logs codec names, MIME types and URL
// paths (query strings dropped); the report redacts IDs and hosts further.

export type TraceLog = (msg: string) => void;

const SDP_VIDEO_CODEC_RE = /^a=rtpmap:\d+ ([A-Za-z0-9-]+)\/90000/gm;

/** Video codec names from the video sections of an SDP blob. */
export function sdpVideoCodecs(sdp: string): string[] {
  const out = new Set<string>();
  for (const section of sdp.split(/\r?\nm=/)) {
    if (!/^(m=)?video /.test(section)) continue;
    for (const m of section.matchAll(SDP_VIDEO_CODEC_RE)) {
      const name = m[1]!.toUpperCase();
      if (!['RTX', 'RED', 'ULPFEC', 'FLEXFEC-03'].includes(name)) out.add(name);
    }
  }
  return [...out];
}

/** Media section kinds of an SDP blob, e.g. ['application', 'video']. */
export function sdpSections(sdp: string): string[] {
  return [...sdp.matchAll(/^m=(\w+) /gm)].map((m) => m[1]!);
}

const MP4_BOXES = ['ftyp', 'styp', 'moof', 'moov', 'mdat'];

/** Offset and name of the first MP4 box type found in the first 64 bytes. */
export function findMp4Signature(b: Uint8Array): string | null {
  const n = Math.min(b.length - 4, 64);
  for (let i = 0; i <= n; i++) {
    for (const box of MP4_BOXES) {
      if (b[i] === box.charCodeAt(0) && b[i + 1] === box.charCodeAt(1) && b[i + 2] === box.charCodeAt(2) && b[i + 3] === box.charCodeAt(3)) {
        return `${box} at byte ${i}`;
      }
    }
  }
  return null;
}

function pathOnly(url: string | URL): string {
  try {
    const u = new URL(String(url), location.href);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '(invalid url)';
  }
}

export function installTransportTrace(log: TraceLog): void {
  const seen = new Set<string>();
  const once = (msg: string) => {
    if (seen.size > 150 || seen.has(msg)) return;
    seen.add(msg);
    log(msg);
  };
  const wrap = <T extends object>(target: T | undefined, key: string, after: (args: unknown[], result: unknown) => void) => {
    if (!target) return;
    const orig = (target as Record<string, unknown>)[key];
    if (typeof orig !== 'function') return;
    const fn = function (this: unknown, ...args: unknown[]) {
      const r = (orig as (...a: unknown[]) => unknown).apply(this, args);
      try {
        after(args, r);
      } catch {
        /* tracing must never break the page */
      }
      return r;
    };
    try {
      Object.defineProperty(fn, 'name', { value: key });
      Object.defineProperty(fn, 'length', { value: (orig as { length: number }).length });
    } catch {
      /* ignore */
    }
    Object.defineProperty(target, key, { value: fn, writable: true, configurable: true, enumerable: false });
  };

  // Look at the first few binary messages of a channel for MP4 boxes, to
  // learn whether video travels inside it (to be fed to MSE).
  const sniff = (kind: string, label: string, target: EventTarget) => {
    let binary = 0;
    const onMessage = (e: Event) => {
      const data = (e as MessageEvent).data as unknown;
      const inspect = (buf: ArrayBuffer) => {
        const sig = findMp4Signature(new Uint8Array(buf, 0, Math.min(buf.byteLength, 72)));
        if (sig) {
          once(`${kind} "${label}" carries MP4 data (${sig})`);
          target.removeEventListener('message', onMessage);
        } else if (binary >= 5) {
          once(`${kind} "${label}" carries binary messages without MP4 boxes (${buf.byteLength} bytes in the 5th)`);
          target.removeEventListener('message', onMessage);
        }
      };
      if (data instanceof ArrayBuffer) {
        binary++;
        inspect(data);
      } else if (ArrayBuffer.isView(data)) {
        binary++;
        inspect(data.buffer.slice(data.byteOffset, data.byteOffset + Math.min(data.byteLength, 72)) as ArrayBuffer);
      } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
        binary++;
        void data.slice(0, 72).arrayBuffer().then(inspect, () => {});
      }
    };
    try {
      target.addEventListener('message', onMessage);
    } catch {
      /* ignore */
    }
  };

  // ---- capability questions the page asks, and the answers it got ----------
  if (typeof MediaSource !== 'undefined') {
    wrap(MediaSource, 'isTypeSupported', ([t], r) => once(`page asked MediaSource.isTypeSupported("${String(t)}") → ${String(r)}`));
    wrap(MediaSource.prototype, 'addSourceBuffer', ([t]) => once(`page created an MSE SourceBuffer: ${String(t)}`));
  }
  wrap(HTMLMediaElement.prototype, 'canPlayType', ([t], r) => once(`page asked canPlayType("${String(t)}") → "${String(r)}"`));
  if (typeof MediaCapabilities !== 'undefined') {
    wrap(MediaCapabilities.prototype, 'decodingInfo', ([cfg], r) => {
      const c = cfg as MediaDecodingConfiguration | undefined;
      const what = `${c?.type ?? '?'} ${c?.video?.contentType ?? c?.audio?.contentType ?? '?'}`;
      void (r as Promise<MediaCapabilitiesDecodingInfo>).then(
        (x) => once(`page asked mediaCapabilities.decodingInfo(${what}) → supported=${x.supported}`),
        () => once(`page asked mediaCapabilities.decodingInfo(${what}) → error`),
      );
    });
  }
  if (typeof VideoDecoder !== 'undefined') {
    wrap(VideoDecoder, 'isConfigSupported', ([cfg], r) => {
      const codec = (cfg as VideoDecoderConfig | undefined)?.codec ?? '?';
      void (r as Promise<VideoDecoderSupport>).then(
        (x) => once(`page asked VideoDecoder.isConfigSupported(${codec}) → ${x.supported}`),
        () => once(`page asked VideoDecoder.isConfigSupported(${codec}) → error`),
      );
    });
    wrap(VideoDecoder.prototype, 'configure', ([cfg]) => once(`page configured a WebCodecs VideoDecoder: ${(cfg as VideoDecoderConfig | undefined)?.codec ?? '?'}`));
  }

  // ---- WebRTC ----------------------------------------------------------------
  if (typeof RTCRtpReceiver !== 'undefined') {
    wrap(RTCRtpReceiver, 'getCapabilities', ([kind], r) => {
      if (kind !== 'video') return;
      const codecs = new Set(((r as RTCRtpCapabilities | null)?.codecs ?? []).map((c) => c.mimeType.replace(/^video\//i, '').toUpperCase()));
      once(`page asked RTCRtpReceiver.getCapabilities(video) → ${[...codecs].filter((c) => !['RTX', 'RED', 'ULPFEC'].includes(c)).join(', ') || 'none'}`);
    });
  }
  if (typeof RTCPeerConnection !== 'undefined') {
    const P = RTCPeerConnection.prototype;
    const sdpLog = (which: string) => ([d]: unknown[]) => {
      const sdp = (d as RTCSessionDescriptionInit | undefined)?.sdp;
      if (typeof sdp !== 'string') return;
      const type = (d as RTCSessionDescriptionInit).type ?? '?';
      const sections = sdpSections(sdp).join(', ') || 'none';
      once(`WebRTC ${which} ${type}: sections [${sections}]; video codecs ${sdpVideoCodecs(sdp).join(', ') || 'none'}`);
    };
    wrap(P, 'setRemoteDescription', sdpLog('remote'));
    wrap(P, 'createDataChannel', ([label], ch) => {
      once(`page opened a WebRTC data channel "${String(label)}"`);
      sniff('data channel', String(label), ch as RTCDataChannel);
    });
    const NativePC = RTCPeerConnection;
    const TracedPC = new Proxy(NativePC, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget) as RTCPeerConnection;
        try {
          pc.addEventListener('track', (e) => once(`WebRTC received a ${e.track.kind} track`));
          pc.addEventListener('datachannel', (e) => {
            once(`remote opened a WebRTC data channel "${e.channel.label}"`);
            sniff('data channel', e.channel.label, e.channel);
          });
          pc.addEventListener('connectionstatechange', () => once(`WebRTC connection ${pc.connectionState}`));
        } catch {
          /* ignore */
        }
        return pc;
      },
    });
    Object.defineProperty(window, 'RTCPeerConnection', { value: TracedPC, writable: true, configurable: true, enumerable: false });
    wrap(P, 'setLocalDescription', sdpLog('local'));
    wrap(P, 'addTransceiver', () => once('page is using WebRTC (RTCPeerConnection) for media'));
    wrap(P, 'createOffer', () => once('page is using WebRTC (RTCPeerConnection) for media'));
    wrap(P, 'createAnswer', () => once('page is using WebRTC (RTCPeerConnection) for media'));
  }

  // ---- where <video> elements get their media from ---------------------------
  const srcObject = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
  if (srcObject?.set) {
    const set = srcObject.set;
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      ...srcObject,
      set(this: HTMLMediaElement, v: MediaProvider | null) {
        set.call(this, v);
        try {
          if (v && typeof MediaStream !== 'undefined' && v instanceof MediaStream) {
            once(`<video> plays a MediaStream (WebRTC or canvas): ${v.getVideoTracks().length} video track(s)`);
          } else if (v && typeof MediaSource !== 'undefined' && v instanceof MediaSource) {
            once('<video> plays a MediaSource (srcObject)');
          }
        } catch {
          /* ignore */
        }
      },
    });
  }
  const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  if (src?.set) {
    const set = src.set;
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      ...src,
      set(this: HTMLMediaElement, v: string) {
        set.call(this, v);
        try {
          const s = String(v);
          if (s.startsWith('blob:')) once('<video> plays a blob: URL (usually MSE)');
          else if (s) once(`<video> plays a URL directly: ${pathOnly(s)}`);
        } catch {
          /* ignore */
        }
      },
    });
  }

  // ---- connections that usually carry the stream ----------------------------
  if (typeof WebSocket !== 'undefined') {
    const NativeWS = WebSocket;
    const Traced = new Proxy(NativeWS, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget) as WebSocket;
        try {
          const path = pathOnly(args[0] as string);
          once(`page opened a WebSocket: ${path}`);
          sniff('WebSocket', path, ws);
        } catch {
          /* ignore */
        }
        return ws;
      },
    });
    Object.defineProperty(window, 'WebSocket', { value: Traced, writable: true, configurable: true, enumerable: false });
  }

  // ---- media errors -----------------------------------------------------------
  window.addEventListener(
    'error',
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLMediaElement) || !el.error) return;
      log(`<video> error ${el.error.code}${el.error.message ? `: ${el.error.message.slice(0, 160)}` : ''}`);
    },
    true,
  );
  if (typeof MediaSource !== 'undefined') {
    wrap(MediaSource.prototype, 'endOfStream', ([err]) => {
      if (err) log(`page ended a MediaSource with error "${String(err)}"`);
    });
  }

  // ---- error text Protect shows ----------------------------------------------
  const PLAYBACK_ERROR_RE =
    /(browser (cannot|can.?t|doesn.?t|does not) (play|support)[^.\n]{0,60}|unable to (stream|load|play)[^.\n]{0,80}|enhanced encoding[^.\n]{0,80}|(cannot|can.?t|could not|couldn.?t) be (loaded|played)[^.\n]{0,60}|failed to load[^.\n]{0,60}|something went wrong[^.\n]{0,60})/i;
  const check = (n: Node) => {
    const t = n.textContent ?? '';
    if (t.length > 50_000) return;
    const m = PLAYBACK_ERROR_RE.exec(t);
    if (m) once(`page showed: "${m[0].trim()}"`);
  };
  const start = () => {
    if (!document.body) return;
    check(document.body);
    new MutationObserver((recs) => {
      for (const r of recs) for (const n of r.addedNodes) check(n);
    }).observe(document.body, { childList: true, subtree: true });
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}
