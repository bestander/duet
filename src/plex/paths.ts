import { join } from 'node:path';
import { configDir } from '../config.js';

export const CONFIG_DIR = configDir();

export function movieCachePath(): string {
  return join(CONFIG_DIR, 'plex-movie-cache.json');
}

export function defaultDownloadDir(): string {
  return join(CONFIG_DIR, 'plex-downloads');
}
