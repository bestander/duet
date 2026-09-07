import { serveFile, type MediaServer } from './media-server.js';
import { KodiPlayer } from './players/kodi.js';
import { MpvPlayer } from './players/mpv.js';
import { Session } from './session.js';
import { onShutdown } from './shutdown.js';

export interface PlaybackOptions {
  file: string;
  kodiHost: string;
  kodiPort?: number;
  kodiUser?: string;
  kodiPass?: string;
  /** mpv fullscreen display index. Ignored when `windowed`. */
  screen?: number;
  windowed?: boolean;
  offsetMs?: number;
  startAt?: number;
  port?: number;
  pollHz?: number;
  logPath?: string;
  mirrorStalls?: boolean;
  onProgress?: (msg: string) => void;
}

export interface Playback {
  session: Session;
  server: MediaServer;
  kodi: KodiPlayer;
  mpv: MpvPlayer;
  cleanup(): Promise<void>;
}

/**
 * Bring up a full master/slave session: serve the file, have Kodi pull it,
 * launch the local mpv, and wire the controller. Both the CLI and the menu use
 * this so their behaviour cannot drift apart.
 *
 * Returns with everything loaded and paused; the caller starts playback.
 */
export async function startPlayback(o: PlaybackOptions): Promise<Playback> {
  const say = o.onProgress ?? ((): void => {});

  const kodi = new KodiPlayer({
    host: o.kodiHost,
    port: o.kodiPort,
    username: o.kodiUser,
    password: o.kodiPass,
  });
  say('Checking Kodi ...');
  await kodi.ping();

  const server = await serveFile(o.file, { port: o.port ?? 8099 });
  say(`Serving ${server.url}`);

  say('Opening on the projector ...');
  await kodi.open(server.url, o.startAt ?? 0);
  await kodi.pause();

  say('Starting local mpv ...');
  const mpv = new MpvPlayer({
    // Local read: no reason to round-trip our own bytes over wifi.
    source: o.file,
    screen: o.screen,
    startAt: o.startAt ?? 0,
    audio: false,
    fullscreen: o.windowed !== true,
  });
  await mpv.start();

  const session = new Session({
    master: kodi,
    slave: mpv,
    offsetMs: o.offsetMs ?? 0,
    pollHz: o.pollHz ?? 8,
    throughputBps: () => server.throughputBps(),
    mirrorStalls: o.mirrorStalls,
    logPath: o.logPath,
  });

  // The individual resources register their own teardown; this one exists so
  // the drift log is flushed rather than truncated mid-line on Ctrl-C.
  const unregister = onShutdown(() => session.stop());

  return {
    session,
    server,
    kodi,
    mpv,
    cleanup: async (): Promise<void> => {
      unregister();
      await session.stop();
      await Promise.allSettled([mpv.close(), kodi.close(), server.close()]);
    },
  };
}
