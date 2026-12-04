// Interfaces between the transcoder and its pluggable decoder / encoder
// backends. Timestamps crossing these interfaces are in *track timescale
// ticks* so the original Protect timeline is preserved exactly.

import type { Sample, TrackInfo } from '../../media/demuxing/mp4-demuxer';

/** 'wasm' = libde265; 'hevcjs' = hevc.js (both software WASM decoders). */
export type DecoderKind = 'webcodecs' | 'hevcjs' | 'wasm';

/** A decoded picture that can become a WebCodecs VideoFrame. */
export interface DecodedPicture {
  ptsTicks: number;
  width: number;
  height: number;
  /** Create a VideoFrame with the given timestamp (µs). Caller closes it. */
  toVideoFrame(timestampUs: number): VideoFrame;
  /** Release any resources held by this picture. */
  close(): void;
}

export interface VideoDecoderBackend {
  readonly kind: DecoderKind;
  readonly hardwareAccelerated: boolean | 'unknown';
  /** Decode samples (decode order). Returns pictures that are ready now. */
  decode(samples: readonly Sample[], lowLatency: boolean): Promise<DecodedPicture[]>;
  /** Output everything still buffered (end of stream / before reset). */
  flush(): Promise<DecodedPicture[]>;
  /** Drop all state; the next sample must be a random access point. */
  reset(): Promise<void>;
  close(): void;
}

export interface DecoderFactory {
  (track: TrackInfo, opts: { preferHardware: boolean; exclude: readonly DecoderKind[] }): Promise<VideoDecoderBackend>;
}

export interface EncodedSample {
  ptsTicks: number;
  key: boolean;
  data: Uint8Array;
}

export interface VideoEncoderBackend {
  readonly codec: string;
  readonly width: number;
  readonly height: number;
  readonly hardwareAccelerated: boolean | 'unknown';
  /** avcC record once known (after the first output). */
  readonly avcC: Uint8Array | undefined;
  /** Incremented whenever the decoder configuration (avcC) changes. */
  readonly configVersion: number;
  encode(pic: DecodedPicture, keyFrame: boolean): void;
  /** Encoder behaviour as observed so far (diagnostics and adaptation). */
  readonly observed?: EncoderObservations;
  /** Wait (bounded) for outstanding frames and return finished samples. */
  collect(flush?: boolean): Promise<EncodedSample[]>;
  close(): void;
}

export interface EncoderObservations {
  /** Profile of the configured codec string, e.g. "high" or "baseline". */
  profile: string;
  /** Smoothed time from encode() to the chunk being output (ms). */
  latencyMs: number;
  /** Frames the encoder held after the last collect(). */
  heldFrames: number;
  /** Chunks that came out with a timestamp earlier than the one before (B-frames). */
  reordered: number;
  /** Key frames the encoder produced without being asked to. */
  unrequestedKeys: number;
  /** 'probe' | 'on' | 'off': whether collect() flushes to release held frames. */
  flushPolicy: 'probe' | 'on' | 'off';
  /** Mean duration of those flushes (ms). */
  flushMs: number;
}

export interface EncoderFactory {
  (opts: {
    width: number;
    height: number;
    fps: number;
    timescale: number;
    preferHardware: boolean;
    bitrate?: number;
    /** Scale output down to at most this height (0 = no cap). */
    maxHeight?: number;
    /** Use Constrained Baseline (no B-frames, usually less encoder delay). */
    baseline?: boolean;
  }): Promise<VideoEncoderBackend>;
}

export interface TranscoderStats {
  state: 'idle' | 'active' | 'suspended' | 'waiting-for-slot' | 'passthrough' | 'failed';
  inputCodec: string;
  outputCodec: string;
  decoder: DecoderKind | 'none';
  decoderHardware: boolean | 'unknown';
  encoderHardware: boolean | 'unknown';
  width: number;
  height: number;
  /** Estimated input frame rate. */
  fps: number;
  framesIn: number;
  framesDecoded: number;
  framesEncoded: number;
  framesDropped: number;
  bytesIn: number;
  bytesOut: number;
  /** Mean wall time spent per appended segment (ms). */
  avgSegmentMs: number;
  /** Time from engine open to first decoded frame (ms), once known. */
  decoderInitMs: number | null;
  decoderFallbacks: number;
  errors: number;
  lastError: string | null;
  /** H.264 encoder behaviour (null until an encoder exists). */
  encoder: EncoderObservations | null;
  /** Automatic encoder adaptation that happened, if any. */
  encoderNote: string | null;
}

export function emptyStats(): TranscoderStats {
  return {
    state: 'idle',
    inputCodec: '',
    outputCodec: '',
    decoder: 'none',
    decoderHardware: 'unknown',
    encoderHardware: 'unknown',
    width: 0,
    height: 0,
    fps: 0,
    framesIn: 0,
    framesDecoded: 0,
    framesEncoded: 0,
    framesDropped: 0,
    bytesIn: 0,
    bytesOut: 0,
    avgSegmentMs: 0,
    decoderInitMs: null,
    decoderFallbacks: 0,
    errors: 0,
    lastError: null,
    encoder: null,
    encoderNote: null,
  };
}
