import { basename } from 'node:path';
import type { Config } from './config.js';
import { haveFfmpeg } from './calibrate.js';
import {
  describeMedia,
  isTranscodeComplete,
  needsTranscode,
  probeMedia,
  transcodeOutputPath,
  transcodeSettings,
  transcodeTo1080p,
  type MediaInfo,
} from './transcode.js';
import {
  defaultTrackIndex,
  describeTrack,
  probeTracks,
  type MediaTracks,
  type PlaybackTracks,
} from './tracks.js';
import { pause, select, type Item, StepProgress } from './tui.js';

export async function resolvePlaybackFile(
  c: Config,
  file: string,
  opts: {
    onProgress?: (detail: string) => void;
    /** Stop/start outer StepProgress around prompts. */
    suspendUi?: () => void;
    resumeUi?: () => void;
  } = {},
): Promise<string | null> {
  const cfg = transcodeSettings(c.transcode);
  if (cfg.disabled) return file;

  opts.onProgress?.('Reading file info ...');
  let info: MediaInfo;
  try {
    if (!(await haveFfmpeg())) {
      return file;
    }
    info = await probeMedia(file);
  } catch {
    return file;
  }

  opts.onProgress?.(describeMedia(info));
  if (!needsTranscode(info, cfg)) return file;

  const sidecar = transcodeOutputPath(file, cfg.suffix);
  const sidecarReady = isTranscodeComplete(sidecar, info.durationSec);

  opts.suspendUi?.();
  let choice: string | null;
  if (sidecarReady) {
    const items: Array<Item<string>> = [
      { label: 'Play original', value: 'original', hint: describeMedia(info) },
      { label: 'Play 1080p copy', value: 'sidecar', hint: basename(sidecar) },
    ];
    choice = await select(
      `Large file — ${describeMedia(info)}`,
      items,
      { footer: '1080p copy is recommended for wifi playback' },
    );
  } else {
    const items: Array<Item<string>> = [
      { label: 'Play original', value: 'original', hint: describeMedia(info) },
      { label: 'Re-encode to 1080p and play', value: 'encode', hint: `→ ${basename(sidecar)}` },
    ];
    choice = await select(
      `Large file — ${describeMedia(info)}`,
      [...items, { label: 'Back', value: 'back' }],
      { footer: 'Re-encode once; the 1080p copy is kept next to the original' },
    );
  }
  opts.resumeUi?.();

  if (choice === null || choice === 'back') return null;
  if (choice === 'original') return file;
  if (choice === 'sidecar') return sidecar;

  if (choice === 'encode') {
    const enc = new StepProgress('Re-encoding to 1080p', [
      { id: 'encode', label: basename(sidecar) },
    ]);
    enc.start();
    try {
      await transcodeTo1080p(file, sidecar, cfg, (_pct, label) => {
        enc.detail('encode', label);
      });
      enc.done('encode');
      enc.stop();
      return sidecar;
    } catch (e) {
      enc.fail('encode', (e as Error).message);
      enc.stop();
      opts.suspendUi?.();
      await pause('Re-encode failed', [(e as Error).message]);
      opts.resumeUi?.();
      return null;
    }
  }

  return file;
}

const NO_SUBTITLES = -1;

async function pickTrack(
  title: string,
  tracks: MediaTracks['audio'] | MediaTracks['subtitles'],
  kind: 'audio' | 'subtitle',
  extra: Array<Item<number>> = [],
): Promise<number | null> {
  const start = defaultTrackIndex(tracks);
  const items: Array<Item<number>> = [
    ...tracks.map((t, i) => ({
      label: describeTrack(t, kind),
      value: i,
      hint: t.default ? 'default' : undefined,
    })),
    ...extra,
  ];
  // select() returns null on cancel, so "None" must use a non-null sentinel.
  return select(title, items, { start });
}

export interface ResolvedPlaybackTracks {
  choice: PlaybackTracks;
  media: MediaTracks;
}

export async function resolvePlaybackTracks(
  file: string,
  opts: {
    onProgress?: (detail: string) => void;
    suspendUi?: () => void;
    resumeUi?: () => void;
  } = {},
): Promise<ResolvedPlaybackTracks | null> {
  let media: MediaTracks;
  try {
    if (!(await haveFfmpeg())) return { choice: {}, media: { audio: [], subtitles: [] } };
    opts.onProgress?.('Reading audio & subtitles ...');
    media = await probeTracks(file);
  } catch {
    return { choice: {}, media: { audio: [], subtitles: [] } };
  }

  const choice: PlaybackTracks = {};
  const needAudio = media.audio.length > 1;
  const needSubs = media.subtitles.length > 1;
  if (!needAudio && !needSubs) return { choice, media };

  opts.suspendUi?.();
  if (needAudio) {
    const audio = await pickTrack('Audio track', media.audio, 'audio');
    if (audio === null) {
      opts.resumeUi?.();
      return null;
    }
    choice.audio = audio;
  }
  if (needSubs) {
    const subtitle = await pickTrack(
      'Subtitle track',
      media.subtitles,
      'subtitle',
      [{ label: 'None', value: NO_SUBTITLES }],
    );
    if (subtitle === null) {
      opts.resumeUi?.();
      return null;
    }
    choice.subtitle = subtitle === NO_SUBTITLES ? null : subtitle;
  }
  opts.resumeUi?.();
  return { choice, media };
}
