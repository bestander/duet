import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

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
  /**
   * Calibrated offset per receiver, milliseconds. Keyed by display name because
   * the number describes that receiver's latency, not this session's.
   */
  offsets: Record<string, number>;
}

const PATH = join(homedir(), '.config', 'sauna-vlc', 'config.json');

export function configPath(): string { return PATH; }

export function load(): Config {
  try {
    const raw = JSON.parse(readFileSync(PATH, 'utf8')) as Partial<Config>;
    return { offsets: {}, ...raw };
  } catch {
    return { offsets: {} };
  }
}

export function save(c: Config): void {
  mkdirSync(dirname(PATH), { recursive: true });
  writeFileSync(PATH, JSON.stringify(c, null, 2) + '\n');
}
