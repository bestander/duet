import * as cfgStore from '../config.js';
import { signInWithPin } from './pin-auth.js';
import {
  PlexRegistry,
  ensureDownloaded,
  flattenMovies,
  listCachedMovies,
  plexDownloadDir,
} from './store.js';
import { signOut } from './ui.js';
import { dim } from '../tui.js';

export { ensureSignedIn, signOut, pickPlexFile } from './ui.js';

export async function plexSignIn(): Promise<void> {
  const c = cfgStore.load();
  console.log('Opening plex.tv in your browser — sign in there, then wait ...\n');
  const user = await signInWithPin(c.plexClientId!, {
    onWaiting: (url) => console.log(dim(`  ${url}\n`)),
  });
  c.plex = { ...c.plex, token: user.token, email: user.email, username: user.username };
  cfgStore.save(c);
  console.log(`Signed in as ${user.email}`);
}

export async function plexServers(): Promise<void> {
  const c = cfgStore.load();
  if (!c.plex?.token) throw new Error('not signed in — run: sauna plex sign-in');
  const registry = new PlexRegistry();
  const servers = await registry.load(c.plex.token, c.plexClientId!);
  if (servers.length === 0) {
    console.log('No Plex servers found.');
    return;
  }
  for (const s of servers) {
    console.log(`  ${s.name}${s.owned ? '' : ' (shared)'}`);
    console.log(`    ${s.uris[0] ?? 'no uri'}`);
  }
}

export async function plexSearch(opts: {
  server?: string;
  query?: string;
  refresh?: boolean;
}): Promise<void> {
  const c = cfgStore.load();
  if (!c.plex?.token) throw new Error('not signed in — run: sauna plex sign-in');
  const registry = new PlexRegistry();
  const servers = await registry.load(c.plex.token, c.plexClientId!);
  const serverName = opts.server ?? c.plex.lastServer ?? servers[0]?.name;
  const server = servers.find((s) => s.name === serverName);
  if (!server) throw new Error(`server not found: ${serverName ?? '(none)'}`);

  const movies = await listCachedMovies(server, opts.query ?? '', {
    forceRefresh: opts.refresh === true,
    cacheMaxAgeMs: c.plex.cacheMaxAgeMs ?? 0,
  });
  const flat = flattenMovies(movies);
  if (flat.length === 0) {
    console.log('No movies found.');
    return;
  }
  for (const row of flat.slice(0, 50)) {
    console.log(`  ${row.movie.ratingKey}  ${row.label}  ${row.hint}`);
  }
  if (flat.length > 50) console.log(`  ... and ${flat.length - 50} more`);
}

export async function plexDownload(opts: {
  ratingKey: string;
  server?: string;
  partKey?: string;
}): Promise<string> {
  const c = cfgStore.load();
  if (!c.plex?.token) throw new Error('not signed in — run: sauna plex sign-in');
  const registry = new PlexRegistry();
  const servers = await registry.load(c.plex.token, c.plexClientId!);
  const serverName = opts.server ?? c.plex.lastServer ?? servers[0]?.name;
  const server = servers.find((s) => s.name === serverName);
  if (!server) throw new Error(`server not found: ${serverName ?? '(none)'}`);

  const movies = await listCachedMovies(server, '', { forceRefresh: false, cacheMaxAgeMs: c.plex.cacheMaxAgeMs ?? 0 });
  const movie = movies.find((m) => m.ratingKey === opts.ratingKey);
  if (!movie) throw new Error(`ratingKey ${opts.ratingKey} not in cache — run: sauna plex search --refresh`);

  let part = movie.media[0];
  if (opts.partKey) {
    part = movie.media.find((m) => m.partKey === opts.partKey) ?? part;
  }
  if (!part) throw new Error('no media part on this title');

  const workingUri = await registry.resolveWorkingUri(server, c);
  if (!workingUri) throw new Error(`cannot reach server ${server.name}`);
  cfgStore.save(c);

  const path = await ensureDownloaded({
    server,
    workingUri,
    movie,
    part,
    downloadDir: plexDownloadDir(c),
    onProgress: (p) => process.stdout.write(`\r  ${p.label}`.padEnd(60)),
  });
  process.stdout.write('\n');
  console.log(path);
  return path;
}

export function plexSignOut(): void {
  signOut(cfgStore.load());
  console.log('Signed out.');
}
