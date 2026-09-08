import type { MirrorConfig } from './config.js';

/** Default height for the AirPlay second screen (540p). */
export const DEFAULT_MIRROR_HEIGHT = 540;

/**
 * mpv scale height for the mirrored second screen.
 * Returns undefined when `mirror.height` is 0 (native resolution).
 */
export function mirrorScaleHeight(c?: { mirror?: MirrorConfig }): number | undefined {
  const h = c?.mirror?.height;
  if (h === 0) return undefined;
  return h ?? DEFAULT_MIRROR_HEIGHT;
}

export function describeMirrorScale(height: number | undefined): string {
  if (!height) return 'native';
  const w = Math.round((height * 16) / 9) & ~1;
  return `${w}×${height}`;
}
