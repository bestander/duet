import { basename } from 'node:path';
import { authHeader, plexHeaders } from './client.js';
import { orderedUris } from './connect.js';
import { filterMovies, readMovieCache, writeMovieCache } from './cache.js';
import type { PlexMovie, PlexServer } from './types.js';

interface PlexMetadata {
  title?: string;
  year?: number;
  ratingKey?: string;
  Media?: Array<{
    videoResolution?: string;
    bitrate?: number;
    Part?: Array<{ key?: string; file?: string; size?: number }>;
  }>;
}

function parseMovies(metadata: PlexMetadata[] | undefined): PlexMovie[] {
  return (metadata ?? []).flatMap((item) => {
    if (!item.ratingKey || !item.title) return [];
    return [{
      title: item.title,
      year: item.year,
      ratingKey: item.ratingKey,
      media: (item.Media ?? []).flatMap((m) => {
        const part = m.Part?.[0];
        if (!part?.key) return [];
        return [{
          partKey: part.key,
          filename: part.file ? basename(part.file) : `${item.title}${item.year ? ` (${item.year})` : ''}.mkv`,
          size: part.size ?? 0,
          videoResolution: m.videoResolution ?? '',
          bitrate: m.bitrate ?? 0,
        }];
      }),
    }].filter((m) => m.media.length > 0);
  });
}

export async function getRemoteServers(accountToken: string, clientId: string): Promise<PlexServer[]> {
  const url = `https://clients.plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1&X-Plex-Token=${accountToken}`;
  const res = await fetch(url, { headers: plexHeaders(clientId) });
  if (!res.ok) return [];
  const data = (await res.json()) as Array<{
    name: string;
    provides: string;
    clientIdentifier: string;
    accessToken: string;
    connections: Array<{ uri?: string; address?: string; port?: number; local?: boolean }>;
    owned?: boolean;
  }>;
  return data
    .filter((r) => r.provides.includes('server'))
    .map((r) => ({
      name: r.name,
      clientIdentifier: r.clientIdentifier,
      accessToken: r.accessToken,
      uris: orderedUris(r.connections),
      owned: Boolean(r.owned),
    }));
}

export async function searchMovies(serverUri: string, accessToken: string, query: string): Promise<PlexMovie[]> {
  const sectionsRes = await fetch(`${serverUri}/library/sections`, { headers: authHeader(accessToken) });
  if (!sectionsRes.ok) throw new Error(`HTTP ${sectionsRes.status} listing sections`);
  const sectionsData = (await sectionsRes.json()) as {
    MediaContainer?: { Directory?: Array<{ key?: string; type?: string }> };
  };
  const movieSections = (sectionsData?.MediaContainer?.Directory ?? []).filter((s) => s.type === 'movie');
  const results: PlexMovie[] = [];
  for (const section of movieSections) {
    const endpoint = query.trim()
      ? `${serverUri}/library/sections/${section.key}/search?query=${encodeURIComponent(query)}&type=1`
      : `${serverUri}/library/sections/${section.key}/all?type=1`;
    const res = await fetch(endpoint, { headers: authHeader(accessToken) });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching section ${section.key}`);
    const data = (await res.json()) as { MediaContainer?: { Metadata?: PlexMetadata[] } };
    results.push(...parseMovies(data?.MediaContainer?.Metadata));
  }
  return results;
}

export async function searchMoviesWithFallback(
  uris: string[],
  accessToken: string,
  query: string,
): Promise<PlexMovie[]> {
  let lastErr: Error | undefined;
  for (const uri of uris) {
    try {
      return await searchMovies(uri, accessToken, query);
    } catch (err) {
      lastErr = err as Error;
    }
  }
  throw lastErr ?? new Error('All server connections failed');
}

export interface CachedMoviesOptions {
  cachePath: string;
  cacheKey: string;
  query?: string;
  forceRefresh?: boolean;
  cacheMaxAgeMs?: number;
}

export async function getCachedMovies(
  uris: string[],
  accessToken: string,
  opts: CachedMoviesOptions,
): Promise<PlexMovie[]> {
  const { cachePath, cacheKey, query = '', forceRefresh = false, cacheMaxAgeMs = 0 } = opts;
  const cache = readMovieCache(cachePath);
  const entry = cache[cacheKey];
  const fresh = entry?.movies && (
    !forceRefresh &&
    (cacheMaxAgeMs <= 0 || Date.now() - entry.updatedAt < cacheMaxAgeMs)
  );

  if (fresh) return filterMovies(entry!.movies, query);

  try {
    const movies = await searchMoviesWithFallback(uris, accessToken, '');
    cache[cacheKey] = { updatedAt: Date.now(), movies };
    writeMovieCache(cachePath, cache);
    return filterMovies(movies, query);
  } catch (err) {
    if (entry?.movies) return filterMovies(entry.movies, query);
    throw err;
  }
}
