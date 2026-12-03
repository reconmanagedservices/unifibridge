// Playback engine selection (user story §6.3): native WebCodecs decoding
// first when preferred and available, then WASM software decoding: hevc.js
// (faster) and libde265 (independent second implementation, used if hevc.js
// fails on a stream).

import type { TrackInfo } from '../../media/demuxing/mp4-demuxer';
import { HevcJsBackend } from '../wasm/hevcjs-backend';
import { WasmHevcBackend } from '../wasm/wasm-backend';
import { WebCodecsHevcBackend, webCodecsHevcConfigSupported } from '../webcodecs/webcodecs-backend';
import type { DecoderKind, VideoDecoderBackend } from './types';

export interface DecoderPolicy {
  /** Set from a verified capability probe; null = not yet verified. */
  webCodecsHevcVerified: boolean | null;
  softwareFallback: boolean;
  /** Called before a software decoder is created; return false to deny. */
  acquireSoftwareSlot?: () => boolean;
  releaseSoftwareSlot?: () => void;
}

let policy: DecoderPolicy = { webCodecsHevcVerified: null, softwareFallback: true };

export function setDecoderPolicy(p: Partial<DecoderPolicy>): void {
  policy = { ...policy, ...p };
}

export class NoDecoderError extends Error {
  override name = 'NoDecoderError';
}

export class SlotUnavailableError extends Error {
  override name = 'SlotUnavailableError';
}

export async function defaultDecoderFactory(
  track: TrackInfo,
  opts: { preferHardware: boolean; exclude: readonly DecoderKind[] },
): Promise<VideoDecoderBackend> {
  const tried: string[] = [];
  const order: DecoderKind[] = opts.preferHardware ? ['webcodecs', 'hevcjs', 'wasm'] : ['hevcjs', 'wasm', 'webcodecs'];
  for (const kind of order) {
    if (opts.exclude.includes(kind)) continue;
    if (kind === 'webcodecs') {
      if (policy.webCodecsHevcVerified === false) {
        tried.push('webcodecs: failed verification');
        continue;
      }
      if (!(await webCodecsHevcConfigSupported(track, opts.preferHardware))) {
        tried.push('webcodecs: unsupported');
        continue;
      }
      try {
        return await WebCodecsHevcBackend.create(track, opts.preferHardware);
      } catch (e) {
        tried.push(`webcodecs: ${(e as Error).message}`);
      }
    } else {
      if (!policy.softwareFallback) {
        tried.push(`${kind}: software fallback disabled`);
        continue;
      }
      if (policy.acquireSoftwareSlot && !policy.acquireSoftwareSlot()) {
        throw new SlotUnavailableError('maximum concurrent software decoders reached');
      }
      try {
        const b: VideoDecoderBackend = kind === 'hevcjs' ? await HevcJsBackend.create(track) : await WasmHevcBackend.create(track);
        const release = policy.releaseSoftwareSlot;
        if (release) {
          const close = b.close.bind(b);
          let released = false;
          b.close = () => {
            close();
            if (!released) {
              released = true;
              release();
            }
          };
        }
        return b;
      } catch (e) {
        policy.releaseSoftwareSlot?.();
        tried.push(`${kind}: ${(e as Error).message}`);
      }
    }
  }
  throw new NoDecoderError(`no HEVC decoder available (${tried.join('; ') || 'all excluded'})`);
}
