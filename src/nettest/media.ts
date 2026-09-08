import { createWriteStream, existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { configDir } from '../config.js';

const run = promisify(execFile);

const NETTEST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_NETTEST_HEIGHT = 540;

export function nettestDimensions(height = DEFAULT_NETTEST_HEIGHT): { width: number; height: number } {
  const h = height & ~1;
  const w = Math.round((h * 16) / 9) & ~1;
  return { width: w, height: h };
}

export function nettestClipPath(height = DEFAULT_NETTEST_HEIGHT): string {
  const { width, height: h } = nettestDimensions(height);
  return join(configDir(), `nettest-${width}x${h}-v1.mkv`);
}

/** Synthetic H.264 clip at the target resolution — stresses decode without 4K bitrate. */
export async function ensureNettestClip(
  height = DEFAULT_NETTEST_HEIGHT,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const { width: w, height: h } = nettestDimensions(height);
  const path = nettestClipPath(height);
  if (existsSync(path)) return path;

  onProgress?.(`Generating ${w}×${h} test clip (once, ~30s) ...`);
  await run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=24000/1001:duration=90`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=90',
    '-c:v', 'h264_videotoolbox', '-b:v', '12M', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-f', 'matroska',
    path,
  ], { maxBuffer: 8 << 20 });
  return path;
}

/** Large blob for HTTP pull tests when ffmpeg is unavailable. */
export async function ensureNettestBlob(): Promise<string> {
  const path = join(configDir(), 'nettest-pull.bin');
  if (existsSync(path) && statSync(path).size >= NETTEST_BYTES) return path;

  await new Promise<void>((resolve, reject) => {
    const ws = createWriteStream(path);
    const chunk = Buffer.alloc(1024 * 1024, 0);
    let written = 0;
    const write = (): void => {
      let ok = true;
      while (written < NETTEST_BYTES && ok) {
        const n = Math.min(chunk.length, NETTEST_BYTES - written);
        ok = ws.write(n === chunk.length ? chunk : chunk.subarray(0, n));
        written += n;
      }
      if (written >= NETTEST_BYTES) ws.end();
      else ws.once('drain', write);
    };
    ws.on('finish', resolve);
    ws.on('error', reject);
    write();
  });
  return path;
}

/** Network tests always use a small synthetic clip, not the user's 4K library. */
export async function nettestMediaPath(
  height = DEFAULT_NETTEST_HEIGHT,
  onProgress?: (msg: string) => void,
): Promise<string> {
  try {
    return await ensureNettestClip(height, onProgress);
  } catch {
    return ensureNettestBlob();
  }
}

export function sampleThroughput(
  samples: number[],
): { meanMbps: number; minMbps: number } {
  if (samples.length === 0) return { meanMbps: 0, minMbps: 0 };
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const min = Math.min(...samples);
  return { meanMbps: mean / 1e6, minMbps: min / 1e6 };
}
