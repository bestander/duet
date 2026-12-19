import { serveFile, type MediaServer } from './media-server.js';
import { KodiPlayer } from './players/kodi.js';
import { MpvPlayer } from './players/mpv.js';
import { Session } from './session.js';
import { onShutdown } from './shutdown.js';
import {
  kodiStreamIndex,
  mpvTrackId,
  probeTracks,
  type MediaTracks,
  type PlaybackTracks,
} from './tracks.js';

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
  tracks?: PlaybackTracks;
  /** Pre-probed tracks for the main file; probed on demand when omitted. */
  mediaTracks?: MediaTracks;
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

async function resolveMediaTracks(o: PlaybackOptions): Promise<MediaTracks | undefined> {
  if (o.mediaTracks) return o.mediaTracks;
  if (!o.tracks) return undefined;
  try {
    return await probeTracks(o.file);
  } catch {
    return undefined;
  }
}

async function applyKodiTracks(
  kodi: KodiPlayer,
  media: MediaTracks | undefined,
  tracks: PlaybackTracks | undefined,
  say: (msg: string) => void,
): Promise<void> {
  if (!media || !tracks) return;
  // Kodi reports streams only once the demuxer has opened the file; until then
  // SetAudioStream fails with -32100. Wait briefly, and never let a track
  // preference abort playback.
  const waitFor = async <T>(get: () => Promise<T[]>): Promise<T[]> => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const list = await get().catch(() => [] as T[]);
      if (list.length > 0 || Date.now() > deadline) return list;
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  if (tracks.audio !== undefined) {
    try {
      const streams = await waitFor(() => kodi.getAudioStreams());
      if (streams.length > 1) await kodi.setAudioStream(kodiStreamIndex(media.audio, tracks.audio, streams));
    } catch (e) {
      say(`Could not switch Kodi audio track (${(e as Error).message}); using default`);
    }
  }
  if (tracks.subtitle !== undefined) {
    try {
      if (tracks.subtitle === null) await kodi.setSubtitleStream('off');
      else {
        const streams = await waitFor(() => kodi.getSubtitleStreams());
        if (streams.length > 0) {
          await kodi.setSubtitleStream(kodiStreamIndex(media.subtitles, tracks.subtitle, streams));
        }
      }
    } catch (e) {
      say(`Could not set Kodi subtitles (${(e as Error).message})`);
    }
  }
}

function mpvTrackOptions(
  media: MediaTracks | undefined,
  tracks: PlaybackTracks | undefined,
): { audioId?: number; subtitleId?: number | 'no' } {
  if (!media || !tracks) return {};
  const audioId = mpvTrackId(media, tracks, 'audio');
  const subtitleId = mpvTrackId(media, tracks, 'subtitle');
  return {
    audioId: audioId === 'no' ? undefined : audioId,
    subtitleId,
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
  const media = await resolveMediaTracks(o);
  const mpvTracks = mpvTrackOptions(media, o.tracks);

  if (mode === 'screen') {
    say('Starting local mpv ...');
    const mpv = new MpvPlayer({
      source: sources.screen,
      screen: o.screen,
      startAt: o.startAt ?? 0,
      audio: true,
      fullscreen: o.windowed !== true,
      scaleHeight,
      ...mpvTracks,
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
  await applyKodiTracks(kodi, media, o.tracks, say);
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
    subtitleId: mpvTracks.subtitleId,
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
