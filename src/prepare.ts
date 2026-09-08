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
      { label: 'Play 1080p copy', value: 'sidecar', hint: basename(sidecar) },
      { label: 'Play original', value: 'original', hint: describeMedia(info) },
    ];
    choice = await select(
      `Large file — ${describeMedia(info)}`,
      items,
      { footer: '1080p copy is recommended for wifi playback' },
    );
  } else {
    const items: Array<Item<string>> = [
      { label: 'Re-encode to 1080p and play', value: 'encode', hint: `→ ${basename(sidecar)}` },
      { label: 'Play original anyway', value: 'original' },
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
