// EXPERIMENTAL (setting "experimentalWebRtc", off by default).
//
// Protect 7.x decides whether it can show Enhanced Encoding live view by
// asking RTCRtpReceiver.getCapabilities('video') for H.265. Browsers without
// WebRTC HEVC answer no and Protect shows "This browser cannot play this
// video" without ever trying. With this experiment on, the page is told H.265
// is receivable, so Protect proceeds and the transport trace can record how
// it then negotiates (SDP codecs, tracks, data channels).
//
// This does NOT decode WebRTC video yet; the browser still cannot depacketize
// or decode H.265 RTP, so expect a black tile. It only gathers the evidence
// needed to design a WebRTC bridge.

import { define } from './mse-bridge';

const HEVC_RE = /h265|hevc/i;

const CLAIMED_H265: RTCRtpCodec[] = [
  { mimeType: 'video/H265', clockRate: 90000, sdpFmtpLine: 'level-id=93;profile-id=1;tier-flag=0;tx-mode=SRST' },
  { mimeType: 'video/H265', clockRate: 90000, sdpFmtpLine: 'level-id=150;profile-id=1;tier-flag=0;tx-mode=SRST' },
];

export function installWebRtcExperiment(enabled: () => boolean, log: (msg: string) => void): void {
  if (typeof RTCRtpReceiver === 'undefined' || typeof RTCRtpReceiver.getCapabilities !== 'function') return;
  const seen = new Set<string>();
  const once = (m: string) => {
    if (!seen.has(m)) {
      seen.add(m);
      log(m);
    }
  };
  const nativeGetCaps = RTCRtpReceiver.getCapabilities.bind(RTCRtpReceiver);

  define(RTCRtpReceiver, 'getCapabilities', function getCapabilities(kind: string) {
    const caps = nativeGetCaps(kind);
    if (kind !== 'video' || !caps || !enabled()) return caps;
    if (caps.codecs.some((c) => HEVC_RE.test(c.mimeType))) return caps;
    once('experimental: told the page that WebRTC can receive H265');
    return { ...caps, codecs: [...caps.codecs, ...CLAIMED_H265] };
  });

  // Passing a codec the browser does not support to setCodecPreferences
  // throws, which would break the page; drop those entries instead.
  const T = typeof RTCRtpTransceiver !== 'undefined' ? RTCRtpTransceiver.prototype : undefined;
  if (T && typeof T.setCodecPreferences === 'function') {
    const native = T.setCodecPreferences;
    define(T, 'setCodecPreferences', function setCodecPreferences(this: RTCRtpTransceiver, codecs: RTCRtpCodec[]) {
      const list = Array.from(codecs ?? []);
      const names = [...new Set(list.map((c) => c.mimeType.replace(/^\w+\//, '').toUpperCase()))];
      once(`page set WebRTC codec preferences: ${names.join(', ') || '(empty)'}`);
      if (!enabled() || !list.some((c) => HEVC_RE.test(c.mimeType))) return native.call(this, codecs);
      const kept = list.filter((c) => !HEVC_RE.test(c.mimeType));
      once(`experimental: removed H265 from codec preferences (browser cannot receive it); kept ${kept.length}`);
      if (!kept.length) return undefined; // keep browser defaults
      return native.call(this, kept);
    });
  }
}
