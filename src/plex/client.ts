import { randomUUID } from 'node:crypto';
import type { PlexUser } from './types.js';

const PRODUCT = 'sauna-vlc';

const JSON_ACCEPT = { Accept: 'application/json' } as const;

export function authHeader(token: string): Record<string, string> {
  return { 'X-Plex-Token': token, ...JSON_ACCEPT };
}

/** Headers Plex expects on account API calls. */
export function plexHeaders(clientId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Plex-Client-Identifier': clientId,
    'X-Plex-Product': PRODUCT,
    'X-Plex-Platform': process.platform === 'darwin' ? 'macOS' : process.platform,
    'X-Plex-Device': 'Desktop',
    'X-Plex-Device-Name': 'sauna-vlc',
    'X-Plex-Version': '0.1.0',
    Accept: 'application/json',
    ...extra,
  };
}

export async function verifyToken(token: string, clientId: string): Promise<boolean> {
  const res = await fetch('https://plex.tv/api/v2/user', {
    headers: { ...plexHeaders(clientId), 'X-Plex-Token': token },
  });
  return res.ok;
}

export function ensureClientId(existing?: string): string {
  return existing ?? randomUUID();
}

export type { PlexUser };
