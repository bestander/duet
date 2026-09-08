import type { Config } from './config.js';
import * as cfgStore from './config.js';
import { KodiPlayer } from './players/kodi.js';
import { browse, resolve as resolveSvc, scanSubnet, KODI_DISCOVERY_PORTS } from './discover.js';

function splitHost(spec: string): { host: string; port?: number } {
  const [host, p] = spec.split(':');
  return { host: host!, port: p ? Number(p) : undefined };
}

/** True only when Kodi JSON-RPC answers Application.GetProperties. */
export async function pingKodiHost(c: Config, spec: string): Promise<boolean> {
  const { host, port } = splitHost(spec);
  if (!host) return false;
  try {
    await new KodiPlayer({
      host,
      port: port ?? c.kodiPort,
      username: c.kodiUser,
      password: c.kodiPass,
    }).ping();
    return true;
  } catch {
    return false;
  }
}

export interface DiscoverKodiOptions {
  /** Try this host first (--kodi). */
  preferred?: string;
  onProgress?: (line: string) => void;
  /** Drop a saved address that no longer answers as Kodi. */
  clearStale?: boolean;
}

/**
 * Find every host on the LAN that actually speaks Kodi JSON-RPC.
 * Port 8080 alone is not enough — routers and other services also use it.
 */
export async function discoverKodiHosts(
  c: Config,
  opts: DiscoverKodiOptions = {},
): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();

  const trySpec = async (spec: string): Promise<void> => {
    const { host } = splitHost(spec);
    if (!host || seen.has(host)) return;
    seen.add(host);
    if (await pingKodiHost(c, spec)) found.push(host);
  };

  if (opts.preferred) await trySpec(opts.preferred);

  if (c.kodiHost) {
    const saved = c.kodiHost;
    await trySpec(saved);
    if (!found.includes(splitHost(saved).host) && opts.clearStale !== false) {
      const stale = splitHost(saved).host;
      if (c.kodiHost?.startsWith(stale)) {
        delete c.kodiHost;
        cfgStore.save(c);
        opts.onProgress?.(`Dropped saved address ${stale} — not Kodi on this network`);
      }
    }
  }

  // A live saved/preferred host is enough. A full subnet sweep of AirPlay
  // ports (7000/7100) knocks Screen Mirroring offline, which is why nettest
  // used to drop the second screen during "Finding projector".
  if (found.length > 0) return found;

  opts.onProgress?.('Scanning for Kodi ...');
  const scan = await scanSubnet(KODI_DISCOVERY_PORTS);
  for (const ip of scan.keys()) await trySpec(ip);

  for (const name of await browse('_googlecast._tcp', 4)) {
    const svc = await resolveSvc(name, '_googlecast._tcp', 3);
    if (svc.ip) await trySpec(svc.ip);
  }

  return found;
}

export async function discoverKodiHost(
  c: Config,
  opts: DiscoverKodiOptions = {},
): Promise<string | undefined> {
  const hosts = await discoverKodiHosts(c, opts);
  return hosts[0];
}

export async function saveKodiHost(c: Config, host: string): Promise<void> {
  const h = host.split(':')[0]!;
  if (c.kodiHost?.split(':')[0] === h) return;
  c.kodiHost = h;
  cfgStore.save(c);
}
