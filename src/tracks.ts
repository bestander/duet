import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface TrackInfo {
  /** Container stream index; passed to mpv as --aid / --sid. */
  id: number;
  language?: string;
  title?: string;
  codec?: string;
  channels?: number;
  default?: boolean;
}

export interface MediaTracks {
  audio: TrackInfo[];
  subtitles: TrackInfo[];
}

export interface PlaybackTracks {
  /** Index into the probed audio list. Omitted when there was only one track. */
  audio?: number;
  /** Index into the probed subtitle list, or null for none. */
  subtitle?: number | null;
}

interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  channels?: number;
  disposition?: { default?: number };
  tags?: { language?: string; title?: string };
}

export function parseProbeStreams(streams: FfprobeStream[]): MediaTracks {
  const audio: TrackInfo[] = [];
  const subtitles: TrackInfo[] = [];
  for (const stream of streams) {
    const id = stream.index;
    if (id === undefined) continue;
    const track: TrackInfo = {
      id,
      language: stream.tags?.language || undefined,
      title: stream.tags?.title || undefined,
      codec: stream.codec_name || undefined,
      channels: stream.channels || undefined,
      default: stream.disposition?.default === 1,
    };
    if (stream.codec_type === 'audio') audio.push(track);
    else if (stream.codec_type === 'subtitle') subtitles.push(track);
  }
  return { audio, subtitles };
}

export function defaultTrackIndex(tracks: TrackInfo[]): number {
  const i = tracks.findIndex((t) => t.default);
  return i >= 0 ? i : 0;
}

export function describeTrack(track: TrackInfo, kind: 'audio' | 'subtitle'): string {
  const parts: string[] = [];
  if (track.title) parts.push(track.title);
  if (track.language) parts.push(track.language);
  if (track.codec) parts.push(track.codec);
  if (kind === 'audio' && track.channels) parts.push(`${track.channels}ch`);
  if (parts.length === 0) return `Track ${track.id}`;
  return parts.join(' · ');
}

export async function probeTracks(path: string): Promise<MediaTracks> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-show_streams',
    '-show_entries',
    'stream=index,codec_type,codec_name,channels,disposition:stream_tags=language,title',
    '-of', 'json',
    path,
  ], { maxBuffer: 2 << 20 });
  const data = JSON.parse(stdout) as { streams?: FfprobeStream[] };
  return parseProbeStreams(data.streams ?? []);
}

export function mpvTrackId(tracks: MediaTracks, choice: PlaybackTracks, kind: 'audio' | 'subtitle'): number | 'no' | undefined {
  if (kind === 'audio') {
    if (choice.audio === undefined) return undefined;
    return tracks.audio[choice.audio]?.id;
  }
  if (choice.subtitle === null) return 'no';
  if (choice.subtitle === undefined) return undefined;
  return tracks.subtitles[choice.subtitle]?.id;
}

export interface KodiStream {
  index: number;
  language: string;
  name: string;
}

export function kodiStreamIndex(
  probed: TrackInfo[],
  choiceIndex: number,
  kodiStreams: KodiStream[],
): number {
  const chosen = probed[choiceIndex];
  if (!chosen || kodiStreams.length === 0) return kodiStreams[0]?.index ?? 0;

  const lang = chosen.language?.toLowerCase();
  if (lang) {
    const matches = kodiStreams.filter((s) => s.language?.toLowerCase() === lang);
    if (matches.length === 1) return matches[0]!.index;
    if (matches.length > 1) {
      const sameLang = probed.filter((t) => t.language?.toLowerCase() === lang);
      const pos = sameLang.indexOf(chosen);
      return matches[pos]?.index ?? matches[0]!.index;
    }
  }

  return kodiStreams[choiceIndex]?.index ?? kodiStreams[0]!.index;
}
