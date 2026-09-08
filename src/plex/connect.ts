import { authHeader } from './client.js';

interface PlexConnection {
  uri?: string;
  address?: string;
  port?: number;
  local?: boolean;
}

/** Prefer plain LAN IPs over plex.direct hostnames — they resolve faster on wifi. */
export function orderedUris(connections: PlexConnection[]): string[] {
  const uris: string[] = [];
  for (const c of connections.filter((x) => x.local)) {
    const fromAddr = c.address?.match(/^(\d+-\d+-\d+-\d+)\./);
    if (fromAddr) uris.push(`http://${fromAddr[1]!.replace(/-/g, '.')}:${c.port}`);
    const fromUri = c.uri?.match(/\/\/(\d+-\d+-\d+-\d+)\./);
    if (fromUri) uris.push(`http://${fromUri[1]!.replace(/-/g, '.')}:${c.port}`);
    if (c.uri) uris.push(c.uri);
  }
  for (const c of connections.filter((x) => !x.local)) {
    if (c.address && /^\d+\.\d+\.\d+\.\d+$/.test(c.address)) {
      uris.push(`http://${c.address}:${c.port}`);
      uris.push(`https://${c.address}:${c.port}`);
    }
    if (c.uri) uris.push(c.uri);
  }
  return [...new Set(uris.filter(Boolean))];
}

/** Probe /identity in parallel; return the first URI that answers. */
export async function findWorkingUri(uris: string[], accessToken: string): Promise<string | null> {
  const probes = uris.map((uri) =>
    fetch(`${uri}/identity`, {
      headers: authHeader(accessToken),
      signal: AbortSignal.timeout(5000),
    }).then((res) => {
      if (res.ok) return uri;
      throw new Error(`HTTP ${res.status}`);
    }),
  );
  try {
    return await Promise.any(probes);
  } catch {
    return null;
  }
}
