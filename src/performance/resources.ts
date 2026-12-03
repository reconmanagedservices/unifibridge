// Resource budgeting for multi-camera playback (user story §6.7).

function cores(): number {
  return typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
}

/**
 * Automatic software-decoder budget. Small live-view tiles are cheap to
 * decode, so the count is generous; off-screen tiles are suspended and
 * release their decoder, which is what actually bounds CPU use.
 */
export function autoMaxSoftwareDecoders(): number {
  return Math.max(4, Math.min(32, cores() * 2));
}

/** Engine worker threads: leave one core for the page and the compositor. */
export function autoWorkerCount(): number {
  return Math.max(1, Math.min(6, cores() - 1));
}
