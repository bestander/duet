import { homedir } from 'node:os';
import { join } from 'node:path';

export const CONFIG_DIR = join(homedir(), '.config', 'sauna-vlc');

export function movieCachePath(): string {
  return join(CONFIG_DIR, 'plex-movie-cache.json');
}

export function defaultDownloadDir(): string {
  return join(CONFIG_DIR, 'plex-downloads');
}
