import { findWorkingUri } from './connect.js';
import { downloadFile, downloadPathFor, isDownloadComplete } from './download.js';
import { getCachedMovies, getRemoteServers } from './library.js';
import { movieCachePath, defaultDownloadDir } from './paths.js';
import type { PlexMovie, PlexMoviePart, PlexServer } from './types.js';
import type { Config } from '../config.js';

export class PlexRegistry {
  private servers = new Map<string, PlexServer>();

  async load(accountToken: string, clientId: string): Promise<PlexServer[]> {
    const list = await getRemoteServers(accountToken, clientId);
    this.servers.clear();
    for (const s of list) this.servers.set(s.name, s);
    return list;
  }

  get(name: string): PlexServer | undefined {
    return this.servers.get(name);
  }

  list(): PlexServer[] {
    return [...this.servers.values()];
  }

  async resolveWorkingUri(server: PlexServer, c: Config): Promise<string | null> {
    const cached = c.plex?.workingUris?.[server.name];
    if (cached) {
      try {
        const probe = await fetch(`${cached}/identity`, {
          headers: { 'X-Plex-Token': server.accessToken, Accept: 'application/json' },
          signal: AbortSignal.timeout(3000),
        });
        if (probe.ok) return cached;
      } catch { /* re-probe below */ }
    }
    const uri = await findWorkingUri(server.uris, server.accessToken);
    if (uri) {
      c.plex ??= {};
      c.plex.workingUris ??= {};
      c.plex.workingUris[server.name] = uri;
    }
    return uri;
  }
}

export async function listCachedMovies(
  server: PlexServer,
  query: string,
  opts: { forceRefresh?: boolean; cacheMaxAgeMs?: number },
): Promise<PlexMovie[]> {
  return getCachedMovies(server.uris, server.accessToken, {
    cachePath: movieCachePath(),
    cacheKey: server.name,
    query,
    forceRefresh: opts.forceRefresh,
    cacheMaxAgeMs: opts.cacheMaxAgeMs,
  });
}

export async function ensureDownloaded(opts: {
  server: PlexServer;
  workingUri: string;
  movie: PlexMovie;
  part: PlexMoviePart;
  downloadDir: string;
  onProgress?: (p: { percent: number; label: string }) => void;
}): Promise<string> {
  const { server, workingUri, movie, part, downloadDir, onProgress } = opts;
  const savePath = downloadPathFor(downloadDir, movie.ratingKey, part.filename);
  if (isDownloadComplete(savePath, part.size)) return savePath;

  const url = `${workingUri}${part.partKey}?X-Plex-Token=${server.accessToken}&download=1`;
  await downloadFile({
    url,
    savePath,
    onProgress: (p) => {
      onProgress?.({
        percent: p.percent,
        label: `${p.percent.toFixed(1)}%  ${p.downloadedMb.toFixed(1)} / ${p.totalMb.toFixed(1)} MB`,
      });
    },
  });
  return savePath;
}

export function formatBytes(bytes: number): string {
  return bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(0)} MB`;
}

export function plexDownloadDir(c: Config): string {
  return c.plex?.downloadDir ?? defaultDownloadDir();
}

export interface FlatMovieChoice {
  movie: PlexMovie;
  part: PlexMoviePart;
  label: string;
  hint: string;
}

export function flattenMovies(movies: PlexMovie[]): FlatMovieChoice[] {
  const out: FlatMovieChoice[] = [];
  for (const movie of movies) {
    for (const part of movie.media) {
      const res = part.videoResolution ? part.videoResolution.toUpperCase() : '';
      const size = formatBytes(part.size);
      out.push({
        movie,
        part,
        label: `${movie.title}${movie.year ? ` (${movie.year})` : ''}`,
        hint: [res, size].filter(Boolean).join(' · '),
      });
    }
  }
  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}
