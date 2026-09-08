import { spawn } from 'node:child_process';
import { sleep } from '../clock.js';
import { plexHeaders, type PlexUser } from './client.js';

const PRODUCT = 'sauna-vlc';

export interface PlexPin {
  id: number;
  code: string;
}

export async function createPin(clientId: string): Promise<PlexPin> {
  const res = await fetch('https://plex.tv/api/v2/pins?strong=true', {
    method: 'POST',
    headers: plexHeaders(clientId),
  });
  if (!res.ok) throw new Error(`Could not create Plex sign-in PIN (HTTP ${res.status})`);
  const data = (await res.json()) as { id?: number; code?: string };
  if (!data.id || !data.code) throw new Error('Plex returned an invalid PIN response');
  return { id: data.id, code: data.code };
}

/** Auth App URL — user signs in with Plex in the browser (works with 2FA / Google). */
export function authAppUrl(clientId: string, code: string): string {
  const params = new URLSearchParams({
    clientID: clientId,
    code,
    'context[device][product]': PRODUCT,
  });
  return `https://app.plex.tv/auth#?${params.toString()}`;
}

export function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'cmd'
      : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

export async function checkPin(clientId: string, pinId: number): Promise<string | null> {
  const res = await fetch(`https://plex.tv/api/v2/pins/${pinId}`, {
    headers: plexHeaders(clientId),
  });
  if (!res.ok) throw new Error(`PIN check failed (HTTP ${res.status})`);
  const data = (await res.json()) as { authToken?: string | null };
  return data.authToken ?? null;
}

export async function fetchUser(token: string, clientId: string): Promise<PlexUser> {
  const res = await fetch('https://plex.tv/api/v2/user', {
    headers: { ...plexHeaders(clientId), 'X-Plex-Token': token },
  });
  if (!res.ok) throw new Error(`Could not load Plex user profile (HTTP ${res.status})`);
  const data = (await res.json()) as { email?: string; username?: string; friendlyName?: string };
  return {
    token,
    email: data.email ?? data.username ?? 'unknown',
    username: data.username ?? data.friendlyName ?? 'unknown',
  };
}

export async function signInWithPin(
  clientId: string,
  opts: {
    openBrowser?: boolean;
    pollMs?: number;
    timeoutMs?: number;
    onWaiting?: (authUrl: string) => void;
  } = {},
): Promise<PlexUser> {
  const pin = await createPin(clientId);
  const url = authAppUrl(clientId, pin.code);
  if (opts.openBrowser !== false) openBrowser(url);
  opts.onWaiting?.(url);

  const pollMs = opts.pollMs ?? 1000;
  const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60 * 1000);
  while (Date.now() < deadline) {
    const token = await checkPin(clientId, pin.id);
    if (token) return fetchUser(token, clientId);
    await sleep(pollMs / 1000);
  }
  throw new Error('Timed out waiting for Plex sign-in — open the link and try again');
}
