export interface PlexUser {
  token: string;
  email: string;
  username: string;
}

export interface PlexServer {
  name: string;
  clientIdentifier: string;
  accessToken: string;
  uris: string[];
  owned: boolean;
}

export interface PlexMoviePart {
  partKey: string;
  filename: string;
  size: number;
  videoResolution: string;
  bitrate: number;
}

export interface PlexMovie {
  title: string;
  year?: number;
  ratingKey: string;
  media: PlexMoviePart[];
}

export interface MovieCacheEntry {
  updatedAt: number;
  movies: PlexMovie[];
}

export type MovieCacheFile = Record<string, MovieCacheEntry>;

export interface DownloadProgress {
  downloaded: number;
  total: number;
  percent: number;
  downloadedMb: number;
  totalMb: number;
}
