import { serveFile, type MediaServer } from './media-server.js';
import { KodiPlayer } from './players/kodi.js';
import { MpvPlayer } from './players/mpv.js';
import { Session } from './session.js';
import { onShutdown } from './shutdown.js';

export type PlaybackMode = 'both' | 'projector' | 'screen';

export interface PlaybackOptions {
  file: string;
  /** Optical calibration may use source-specific clips with an identical timeline. */
  projectorFile?: string;
  screenFile?: string;
  mode?: PlaybackMode;
  kodiHost?: string;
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
  /** Scale second-screen mpv to this height; omit for native. */
  mirrorHeight?: number;
  onProgress?: (msg: string) => void;
}

interface PlaybackBase {
  cleanup(): Promise<void>;
}

export interface BothPlayback extends PlaybackBase {
  mode: 'both';
  session: Session;
  server: MediaServer;
  kodi: KodiPlayer;
  mpv: MpvPlayer;
}

export interface ProjectorPlayback extends PlaybackBase {
  mode: 'projector';
  kodi: KodiPlayer;
  server: MediaServer;
}

export interface ScreenPlayback extends PlaybackBase {
  mode: 'screen';
  mpv: MpvPlayer;
}

export type Playback = BothPlayback | ProjectorPlayback | ScreenPlayback;

export function playbackSources(
  options: Pick<PlaybackOptions, 'file' | 'projectorFile' | 'screenFile'>,
): { projector: string; screen: string } {
  return {
    projector: options.projectorFile ?? options.file,
    screen: options.screenFile ?? options.file,
  };
}

export async function startPlayback(o: PlaybackOptions & { mode?: 'both' | undefined }): Promise<BothPlayback>;
export async function startPlayback(o: PlaybackOptions & { mode: 'projector' }): Promise<ProjectorPlayback>;
export async function startPlayback(o: PlaybackOptions & { mode: 'screen' }): Promise<ScreenPlayback>;
export async function startPlayback(o: PlaybackOptions): Promise<Playback> {
  const mode = o.mode ?? 'both';
  const say = o.onProgress ?? ((): void => {});
  const scaleHeight = o.mirrorHeight;
  const sources = playbackSources(o);

  if (mode === 'screen') {
    say('Starting local mpv ...');
    const mpv = new MpvPlayer({
      source: sources.screen,
      screen: o.screen,
      startAt: o.startAt ?? 0,
      audio: true,
      fullscreen: o.windowed !== true,
      scaleHeight,
    });
    await mpv.start();
    return {
      mode: 'screen',
      mpv,
      cleanup: async (): Promise<void> => {
        await mpv.close();
      },
    };
  }

  if (!o.kodiHost) throw new Error('kodiHost is required for projector playback');

  const kodi = new KodiPlayer({
    host: o.kodiHost,
    port: o.kodiPort,
    username: o.kodiUser,
    password: o.kodiPass,
  });
  say('Checking Kodi ...');
  await kodi.ping();

  const server = await serveFile(sources.projector, { port: o.port ?? 8099 });
  say(`Serving ${server.url}`);

  say('Opening on the projector ...');
  await kodi.open(server.url, o.startAt ?? 0);
  await kodi.pause();

  if (mode === 'projector') {
    return {
      mode: 'projector',
      kodi,
      server,
      cleanup: async (): Promise<void> => {
        await Promise.allSettled([kodi.close(), server.close()]);
      },
    };
  }

  say('Starting local mpv ...');
  const mpv = new MpvPlayer({
    // Local read: no reason to round-trip our own bytes over wifi.
    source: sources.screen,
    screen: o.screen,
    startAt: o.startAt ?? 0,
    audio: false,
    fullscreen: o.windowed !== true,
    scaleHeight,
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

  const unregister = onShutdown(() => session.stop());

  return {
    mode: 'both',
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
