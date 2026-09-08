import { verifyToken } from './client.js';
import { findWorkingUri, orderedUris } from './connect.js';
import { filterMovies, readMovieCache, writeMovieCache } from './cache.js';
import {
  getCachedMovies,
  getRemoteServers,
  searchMovies,
  searchMoviesWithFallback,
} from './library.js';
import {
  downloadFile,
  downloadPathFor,
  isDownloadComplete,
} from './download.js';
import {
  PlexRegistry,
  ensureDownloaded,
  flattenMovies,
  listCachedMovies,
  plexDownloadDir,
  formatBytes,
} from './store.js';
import { movieCachePath, defaultDownloadDir, CONFIG_DIR } from './paths.js';

export {
  verifyToken,
  findWorkingUri,
  orderedUris,
  filterMovies,
  readMovieCache,
  writeMovieCache,
  getCachedMovies,
  getRemoteServers,
  searchMovies,
  searchMoviesWithFallback,
  downloadFile,
  downloadPathFor,
  isDownloadComplete,
  PlexRegistry,
  ensureDownloaded,
  flattenMovies,
  listCachedMovies,
  plexDownloadDir,
  formatBytes,
  movieCachePath,
  defaultDownloadDir,
  CONFIG_DIR,
};
export { signInWithPin, createPin, authAppUrl, checkPin, fetchUser } from './pin-auth.js';

export type {
  PlexUser,
  PlexServer,
  PlexMovie,
  PlexMoviePart,
  MovieCacheEntry,
  DownloadProgress,
} from './types.js';
