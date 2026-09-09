import type { Config } from './config.js';

export const LATENCY_MENU = {
  title: 'Test latency',
  sync: 'Sync playback devices',
  drift: 'Verify playback drift',
  network: 'Test network',
  back: 'Back',
} as const;

export function shouldRewindTimer(masterPos: number, durationSec: number): boolean {
  if (!Number.isFinite(masterPos) || !Number.isFinite(durationSec) || durationSec <= 1) {
    return false;
  }
  return masterPos >= durationSec - 1;
}

export function driftCheckOffset(
  c: Pick<Config, 'offsets'>,
  displayName: string,
): { offsetMs: number; calibrated: boolean } {
  const stored = c.offsets[displayName];
  return stored === undefined
    ? { offsetMs: 0, calibrated: false }
    : { offsetMs: stored, calibrated: true };
}
