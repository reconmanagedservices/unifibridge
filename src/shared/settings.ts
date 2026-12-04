// Settings model: defaults (user story §7.2), performance profiles (§7.3),
// per-site overrides (§9.3) and enterprise-managed values with locking (§9.2).

export type PerformanceProfile =
  | 'automatic'
  | 'maximum-quality'
  | 'balanced'
  | 'performance'
  | 'security-workstation'
  | 'custom';

export type MaxResolution = 'automatic' | '2160p' | '1440p' | '1080p' | '720p' | '480p';

export interface Settings {
  enabled: boolean;
  /** Only activate on authorized origins that look like UniFi Protect. */
  autoDetect: boolean;
  preferHardware: boolean;
  /** Allow WASM software decoding when native decoding is unavailable. */
  softwareFallback: boolean;
  /** Report HEVC as playable to page capability checks when bridgeable. */
  correctCapabilityChecks: boolean;
  /** Rescue progressive (non-MSE) HEVC files such as exports and probes. */
  progressiveRescue: boolean;
  performanceProfile: PerformanceProfile;
  /** Custom profile values (used when performanceProfile === 'custom'). */
  maxResolution: MaxResolution;
  /** 0 = automatic. */
  maxConcurrentDecoders: number;
  /** H.264 re-encode bitrate multiplier. */
  bitrateScale: number;
  backgroundPlayback: boolean;
  debugLogging: boolean;
  /**
   * Experimental, off by default: tell the page that WebRTC can receive H.265
   * so newer Protect versions attempt HEVC live view, and log what follows.
   * Video over a WebRTC media track is not bridged yet.
   */
  experimentalWebRtc: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  autoDetect: true,
  preferHardware: true,
  softwareFallback: true,
  correctCapabilityChecks: true,
  progressiveRescue: true,
  performanceProfile: 'automatic',
  maxResolution: 'automatic',
  maxConcurrentDecoders: 0,
  bitrateScale: 1,
  backgroundPlayback: false,
  debugLogging: false,
  experimentalWebRtc: false,
};

export const PROFILE_LABELS: Record<PerformanceProfile, string> = {
  automatic: 'Automatic',
  'maximum-quality': 'Maximum Quality',
  balanced: 'Balanced',
  performance: 'Performance',
  'security-workstation': 'Security Workstation',
  custom: 'Custom',
};

export const PROFILE_DESCRIPTIONS: Record<PerformanceProfile, string> = {
  automatic: 'Original resolution, standard bitrate, decoder count sized to this computer.',
  'maximum-quality': 'Original resolution and frame rate with a doubled re-encode bitrate. For investigations.',
  balanced: 'Caps output at 1080p with a standard bitrate.',
  performance: 'Caps output at 720p with a reduced bitrate for smooth playback on modest hardware.',
  'security-workstation': 'Continuous multi-camera viewing: 720p cap, keeps every visible and background tile decoding.',
  custom: 'Use the individual values below.',
};

export interface ProfileValues {
  maxResolution: MaxResolution;
  maxConcurrentDecoders: number;
  bitrateScale: number;
  backgroundPlayback: boolean;
}

export function profileValues(s: Settings): ProfileValues {
  switch (s.performanceProfile) {
    case 'maximum-quality':
      return { maxResolution: 'automatic', maxConcurrentDecoders: 0, bitrateScale: 2, backgroundPlayback: s.backgroundPlayback };
    case 'balanced':
      return { maxResolution: '1080p', maxConcurrentDecoders: 0, bitrateScale: 1, backgroundPlayback: s.backgroundPlayback };
    case 'performance':
      return { maxResolution: '720p', maxConcurrentDecoders: 0, bitrateScale: 0.6, backgroundPlayback: false };
    case 'security-workstation':
      return { maxResolution: '720p', maxConcurrentDecoders: 0, bitrateScale: 0.75, backgroundPlayback: true };
    case 'custom':
      return {
        maxResolution: s.maxResolution,
        maxConcurrentDecoders: s.maxConcurrentDecoders,
        bitrateScale: s.bitrateScale,
        backgroundPlayback: s.backgroundPlayback,
      };
    default:
      return { maxResolution: 'automatic', maxConcurrentDecoders: 0, bitrateScale: 1, backgroundPlayback: s.backgroundPlayback };
  }
}

export function maxResolutionHeight(r: MaxResolution): number {
  return { automatic: 0, '2160p': 2160, '1440p': 1440, '1080p': 1080, '720p': 720, '480p': 480 }[r];
}

// ------------------------------------------------------------- validation

const PROFILES = Object.keys(PROFILE_LABELS) as PerformanceProfile[];
const RESOLUTIONS: MaxResolution[] = ['automatic', '2160p', '1440p', '1080p', '720p', '480p'];
export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[];

/** Keep only known keys with valid values (storage and policy are untrusted). */
export function sanitizeSettings(v: unknown): Partial<Settings> {
  if (typeof v !== 'object' || v === null) return {};
  const src = v as Record<string, unknown>;
  const out: Partial<Settings> = {};
  for (const k of SETTING_KEYS) {
    const val = src[k];
    if (val === undefined) continue;
    const def = DEFAULT_SETTINGS[k];
    if (typeof def === 'boolean' && typeof val === 'boolean') (out as Record<string, unknown>)[k] = val;
  }
  if (PROFILES.includes(src.performanceProfile as PerformanceProfile)) out.performanceProfile = src.performanceProfile as PerformanceProfile;
  if (RESOLUTIONS.includes(src.maxResolution as MaxResolution)) out.maxResolution = src.maxResolution as MaxResolution;
  const n = src.maxConcurrentDecoders;
  if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 64) out.maxConcurrentDecoders = n;
  const b = src.bitrateScale;
  if (typeof b === 'number' && b >= 0.25 && b <= 4) out.bitrateScale = b;
  return out;
}

// ------------------------------------------------------------ origins

/** Normalise an origin string ("https://host:port"); null if invalid. */
export function normalizeOrigin(input: string): string | null {
  try {
    const u = new URL(input.includes('://') ? input : `https://${input}`);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Host permission match pattern for an origin (ports are not allowed in patterns). */
export function originToPattern(origin: string): string {
  const u = new URL(origin);
  return `${u.protocol}//${u.hostname}/*`;
}

// ------------------------------------------------------------ storage model

export interface SiteEntry {
  /** User explicitly authorized this origin. */
  authorized: boolean;
  overrides: Partial<Settings>;
}

export interface StoredState {
  global: Partial<Settings>;
  sites: Record<string, SiteEntry>;
}

export interface ManagedPolicy {
  /** Origins administrators authorize for activation. */
  allowedOrigins: string[];
  /** Managed defaults; applied beneath user values unless locked. */
  defaults: Partial<Settings>;
  /** Per-origin managed overrides. */
  sites: Record<string, Partial<Settings>>;
  /** Setting keys users may not change (managed value wins). */
  locked: (keyof Settings)[];
  /** Hide/disable diagnostic report export. */
  disableDiagnosticsExport: boolean;
  /** Prevent users from authorizing additional origins. */
  restrictToAllowedOrigins: boolean;
}

export const EMPTY_POLICY: ManagedPolicy = {
  allowedOrigins: [],
  defaults: {},
  sites: {},
  locked: [],
  disableDiagnosticsExport: false,
  restrictToAllowedOrigins: false,
};

export function sanitizePolicy(v: unknown): ManagedPolicy {
  if (typeof v !== 'object' || v === null) return { ...EMPTY_POLICY };
  const p = v as Record<string, unknown>;
  const origins = Array.isArray(p.allowedOrigins)
    ? (p.allowedOrigins.map((o) => (typeof o === 'string' ? normalizeOrigin(o) : null)).filter(Boolean) as string[])
    : [];
  const sites: Record<string, Partial<Settings>> = {};
  if (typeof p.sites === 'object' && p.sites) {
    for (const [o, s] of Object.entries(p.sites as Record<string, unknown>)) {
      const n = normalizeOrigin(o);
      if (n) sites[n] = sanitizeSettings(s);
    }
  }
  const locked = Array.isArray(p.locked) ? (p.locked.filter((k) => SETTING_KEYS.includes(k as keyof Settings)) as (keyof Settings)[]) : [];
  return {
    allowedOrigins: origins,
    defaults: sanitizeSettings(p.defaults),
    sites,
    locked,
    disableDiagnosticsExport: p.disableDiagnosticsExport === true,
    restrictToAllowedOrigins: p.restrictToAllowedOrigins === true,
  };
}

function omit<T extends object>(o: T, keys: readonly (keyof Settings)[]): T {
  const r = { ...o } as Record<string, unknown>;
  for (const k of keys) delete r[k as string];
  return r as T;
}

/**
 * Effective settings for an origin. Precedence (low → high):
 * defaults < managed defaults < user global < managed site < user site,
 * except that locked keys always take the managed value.
 */
export function resolveSettings(state: StoredState, policy: ManagedPolicy, origin: string | null): Settings {
  const site = origin ? state.sites[origin] : undefined;
  const managedSite = origin ? policy.sites[origin] ?? {} : {};
  const merged: Settings = {
    ...DEFAULT_SETTINGS,
    ...policy.defaults,
    ...omit(sanitizeSettings(state.global), policy.locked),
    ...managedSite,
    ...omit(sanitizeSettings(site?.overrides), policy.locked),
  };
  for (const k of policy.locked) {
    const v = managedSite[k] ?? policy.defaults[k];
    if (v !== undefined) (merged as unknown as Record<string, unknown>)[k] = v;
  }
  return merged;
}

/** All origins the extension may activate on (before host-permission checks). */
export function authorizedOrigins(state: StoredState, policy: ManagedPolicy): string[] {
  if (policy.restrictToAllowedOrigins) return [...new Set(policy.allowedOrigins)];
  const set = new Set<string>(['https://unifi.ui.com', ...policy.allowedOrigins]);
  for (const [o, s] of Object.entries(state.sites)) if (s.authorized) set.add(o);
  return [...set];
}
