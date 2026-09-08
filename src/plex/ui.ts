import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { verifyToken } from './client.js';
import { signInWithPin } from './pin-auth.js';
import {
  PlexRegistry,
  ensureDownloaded,
  flattenMovies,
  listCachedMovies,
  plexDownloadDir,
  type FlatMovieChoice,
} from './store.js';
import type { Config } from '../config.js';
import * as cfgStore from '../config.js';
import {
  bold, clear, dim, green, pause, promptLine, select, showBusy, type Item,
} from '../tui.js';

async function signInBrowser(c: Config): Promise<Config> {
  clear();
  console.log(bold('Plex sign in') + '\n');
  console.log('  A browser window will open at plex.tv.');
  console.log(dim('  Sign in there (Google, Apple, or email — 2FA is fine).'));
  console.log(dim('  Your token is stored in ~/.config/sauna-vlc/config.json\n'));

  let authUrl = '';
  const busy = showBusy('Waiting for Plex', [
    'Opening browser ...',
    dim('Return here after you approve access.'),
  ]);
  try {
    const user = await signInWithPin(c.plexClientId!, {
      onWaiting: (url) => { authUrl = url; },
    });
    c.plex = { ...c.plex, token: user.token, email: user.email, username: user.username };
    cfgStore.save(c);
    busy.stop();
    await pause('Signed in', [`  ${green(user.email)}`], 'press any key');
  } catch (e) {
    busy.stop();
    const lines = [(e as Error).message];
    if (authUrl) lines.push('', dim('  Or open this link manually:'), dim(`  ${authUrl}`));
    await pause('Sign in failed', lines);
  }
  return cfgStore.load();
}

export async function ensureSignedIn(c: Config): Promise<Config> {
  if (c.plex?.token) {
    const ok = await verifyToken(c.plex.token, c.plexClientId!);
    if (ok) return c;
    c.plex = { ...c.plex, token: undefined };
    cfgStore.save(c);
  }
  return signInBrowser(c);
}

export function signOut(c: Config): void {
  c.plex = { ...c.plex, token: undefined, email: undefined, username: undefined };
  cfgStore.save(c);
}

async function pickServer(c: Config, registry: PlexRegistry): Promise<string | null> {
  if (!c.plex?.token) return null;
  const busy = showBusy('Plex', ['Finding servers ...']);
  let servers;
  try {
    servers = await registry.load(c.plex.token, c.plexClientId!);
  } finally {
    busy.stop();
  }
  if (servers.length === 0) {
    await pause('No Plex servers', [
      'No libraries were returned for this account.',
      dim('Shared servers need the owner to grant you access.'),
    ]);
    return null;
  }
  const items: Array<Item<string>> = servers.map((s) => ({
    label: s.name,
    value: s.name,
    hint: s.owned ? 'yours' : 'shared',
  }));
  const defaultIdx = servers.findIndex((s) => s.name === c.plex?.lastServer);
  return select('Plex server', items, { start: defaultIdx >= 0 ? defaultIdx : 0 });
}

async function searchQuery(): Promise<{ query: string; refresh: boolean } | null> {
  clear();
  console.log(bold('Search movies') + '\n');
  console.log(dim('  Empty query lists everything from cache.'));
  console.log(dim('  Prefix with ! to refresh the library from Plex.\n'));
  const line = await promptLine('  Search: ');
  if (line === null) return null;
  const refresh = line.startsWith('!');
  const query = refresh ? line.slice(1).trim() : line;
  return { query, refresh };
}

function movieItems(choices: FlatMovieChoice[]): Array<Item<FlatMovieChoice>> {
  const max = 200;
  const slice = choices.slice(0, max);
  return slice.map((c) => ({ label: c.label, value: c, hint: c.hint }));
}

/**
 * Browse Plex, download if needed, return a local path ready for playback.
 */
export async function pickPlexFile(c: Config): Promise<string | null> {
  c = await ensureSignedIn(c);
  if (!c.plex?.token) return null;

  const registry = new PlexRegistry();
  const serverName = await pickServer(c, registry);
  if (!serverName) return null;

  const server = registry.get(serverName);
  if (!server) return null;

  c.plex.lastServer = serverName;
  cfgStore.save(c);

  const search = await searchQuery();
  if (!search) return null;

  const busy = showBusy('Plex library', [
    search.refresh ? 'Refreshing from server ...' : 'Loading from cache ...',
    dim('First refresh can take a minute on large libraries.'),
  ]);
  let movies;
  try {
    movies = await listCachedMovies(server, search.query, {
      forceRefresh: search.refresh,
      cacheMaxAgeMs: c.plex.cacheMaxAgeMs ?? 0,
    });
  } catch (e) {
    busy.stop();
    await pause('Could not load library', [
      (e as Error).message,
      '',
      dim('Check you are on the same network as the server, or that remote access is enabled.'),
    ]);
    return null;
  } finally {
    busy.stop();
  }

  const choices = flattenMovies(movies);
  if (choices.length === 0) {
    await pause('No matches', [search.query ? `Nothing matched "${search.query}".` : 'This library is empty.']);
    return null;
  }

  const picked = await select(
    `Movies${search.query ? ` — "${search.query}"` : ''}${choices.length > 200 ? ' (first 200)' : ''}`,
    movieItems(choices),
    { footer: '↑↓ move · enter select · esc back' },
  );
  if (!picked) return null;

  const workingUri = await (async () => {
    const busyUri = showBusy('Connecting', [`Reaching ${serverName} ...`]);
    try {
      return await registry.resolveWorkingUri(server, c);
    } finally {
      busyUri.stop();
    }
  })();

  if (!workingUri) {
    cfgStore.save(c);
    await pause('Server unreachable', [
      `Could not connect to ${serverName}.`,
      dim('Try again on wifi, or ask the owner to enable remote access.'),
    ]);
    return null;
  }
  cfgStore.save(c);

  const downloadDir = plexDownloadDir(c);
  const localPath = `${downloadDir}/${picked.movie.ratingKey}-${picked.part.filename.replace(/[^\w.\-() ]+/g, '_')}`;

  const already = existsSync(localPath) && (
    picked.part.size <= 0 || statSync(localPath).size === picked.part.size
  );

  if (!already) {
    clear();
    console.log(bold('Downloading') + '\n');
    console.log(`  ${picked.label}`);
    console.log(`  ${dim(picked.hint)}\n`);

    let lastLine = '';
    const draw = (label: string): void => {
      if (label !== lastLine) {
        process.stdout.write(`\r  ${label}`.padEnd(60));
        lastLine = label;
      }
    };

    try {
      await ensureDownloaded({
        server,
        workingUri,
        movie: picked.movie,
        part: picked.part,
        downloadDir,
        onProgress: (p) => draw(p.label),
      });
      process.stdout.write('\n');
    } catch (e) {
      process.stdout.write('\n');
      await pause('Download failed', [(e as Error).message]);
      return null;
    }
  }

  c.lastFile = localPath;
  c.lastDir = dirname(localPath);
  cfgStore.save(c);
  return localPath;
}