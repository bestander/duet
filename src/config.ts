import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { ensureClientId } from './plex/client.js';

export interface PlexConfig {
  token?: string;
  email?: string;
  username?: string;
  lastServer?: string;
  /** Where downloaded Plex files are stored. */
  downloadDir?: string;
  /** Movie cache TTL in ms; 0 = only refresh manually. */
  cacheMaxAgeMs?: number;
  /** Last URI that worked per server name. */
  workingUris?: Record<string, string>;
}

export interface Config {
  kodiHost?: string;
  kodiPort?: number;
  kodiUser?: string;
  kodiPass?: string;
  /** Last directory browsed, so choosing a film resumes where you left off. */
  lastDir?: string;
  lastFile?: string;
  /** mpv fullscreen display index for the slave. */
  screen?: number;
  /** Stable Plex client id for X-Plex-Client-Identifier. */
  plexClientId?: string;
  plex?: PlexConfig;
  /**
   * Calibrated offset per receiver, milliseconds. Keyed by display name because
   * the number describes that receiver's latency, not this session's.
   */
  offsets: Record<string, number>;
  /** Optional thresholds and targets for offline 1080p re-encode before playback. */
  transcode?: TranscodeConfig;
  /** Network test clip height in pixels (default 540). */
  nettest?: NettestConfig;
  /** AirPlay second-screen scaling (default 540p). */
  mirror?: MirrorConfig;
}

export interface MirrorConfig {
  /**
   * Scale video on the mirrored second screen to this height.
   * 0 = native resolution (no scaling).
   */
  height?: number;
}

export interface NettestConfig {
  /** Test video height, e.g. 540. Width follows 16:9. */
  height?: number;
}

export interface TranscodeConfig {
  disabled?: boolean;
  maxWidth?: number;
  maxHeight?: number;
  maxVideoBitrateKbps?: number;
  width?: number;
  height?: number;
  videoBitrateKbps?: number;
  /** Output filename suffix, e.g. ".1080p.mkv" */
  suffix?: string;
}

const PATH = join(homedir(), '.config', 'sauna-vlc', 'config.json');

export function configPath(): string { return PATH; }
export function configDir(): string { return dirname(PATH); }

export function load(): Config {
  try {
    const raw = JSON.parse(readFileSync(PATH, 'utf8')) as Partial<Config>;
    const c: Config = { offsets: {}, ...raw };
    c.plexClientId = ensureClientId(c.plexClientId);
    return c;
  } catch {
    return { offsets: {}, plexClientId: ensureClientId() };
  }
}

export function save(c: Config): void {
  mkdirSync(dirname(PATH), { recursive: true });
  writeFileSync(PATH, JSON.stringify(c, null, 2) + '\n');
}
