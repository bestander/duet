import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { MovieCacheFile, PlexMovie } from './types.js';

export function readMovieCache(cachePath: string): MovieCacheFile {
  try {
    return JSON.parse(readFileSync(cachePath, 'utf8')) as MovieCacheFile;
  } catch {
    return {};
  }
}

export function writeMovieCache(cachePath: string, data: MovieCacheFile): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, JSON.stringify(data, null, 2) + '\n');
}

export function filterMovies(movies: PlexMovie[], query: string): PlexMovie[] {
  const q = query.trim().toLowerCase();
  if (!q) return movies;
  return movies.filter((m) =>
    `${m.title ?? ''} ${m.year ?? ''}`.toLowerCase().includes(q),
  );
}
