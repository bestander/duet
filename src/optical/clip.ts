import { existsSync, mkdirSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeLabelCard } from './bitmap.js';

const run = promisify(execFile);

/** Timeline of the concatenated optical clip, seconds from start. */
export const CLIP = {
  black: { start: 0, end: 2 },
  projCard: { start: 2, end: 6 },
  projFlash: { start: 6, end: 8.5 },
  slaveCard: { start: 8.5, end: 12.5 },
  slaveFlash: { start: 12.5, end: 15 },
  tri10: { start: 15, end: 95, period: 10 },
  tri1: { start: 95, end: 125, period: 1 },
} as const;

const W = 1280;
const H = 720;
const FPS = '24000/1001';

export function opticalClipPath(): string {
  return join(homedir(), '.config', 'sauna-vlc', 'optical-ladder-v4.mkv');
}

function ffmpegError(e: unknown): Error {
  const err = e as { stderr?: string; message?: string };
  const detail = (err.stderr ?? '').trim() || err.message || String(e);
  return new Error(`ffmpeg failed to build the optical clip:\n${detail}`);
}

/**
 * Black + labelled colour cards + hard black/white strobes (so you can see
 * which player is live) + 10 s / 1 s triangles. Cards are PPM stills — not
 * drawtext — because many ffmpeg builds ship without libfreetype.
 */
export async function ensureOpticalClip(onProgress?: (msg: string) => void): Promise<string> {
  const path = opticalClipPath();
  try {
    if (existsSync(path) && statSync(path).size > 10_000) return path;
  } catch { /* regenerate */ }

  mkdirSync(dirname(path), { recursive: true });
  onProgress?.('Generating optical clip (once, ~60s) ...');

  const projPpm = join(dirname(path), 'card-projector.ppm');
  const slavePpm = join(dirname(path), 'card-second.ppm');
  writeLabelCard(projPpm, [0xc4, 0x1e, 0x3a], 'PROJECTOR', 'WATCH ME BLINK', W, H);
  writeLabelCard(slavePpm, [0x1b, 0x8a, 0x4a], 'SECOND SCREEN', 'WATCH ME BLINK', W, H);

  const size = `s=${W}x${H}:r=${FPS}`;
  const tri = (p: number): string =>
    `geq=lum='64+128*abs(2*mod(T/${p},1)-1)':cb=128:cr=128`;
  const strobe = `geq=lum='if(lt(mod(T\\,0.25)\\,0.12)\\,235\\,12)':cb=128:cr=128`;
  const d = (seg: { start: number; end: number }): string => String(seg.end - seg.start);

  try {
    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-t', d(CLIP.black), '-i', `color=c=black:${size}`,
      '-loop', '1', '-framerate', FPS, '-t', d(CLIP.projCard), '-i', projPpm,
      '-f', 'lavfi', '-t', d(CLIP.projFlash), '-i', `nullsrc=${size}`,
      '-loop', '1', '-framerate', FPS, '-t', d(CLIP.slaveCard), '-i', slavePpm,
      '-f', 'lavfi', '-t', d(CLIP.slaveFlash), '-i', `nullsrc=${size}`,
      '-f', 'lavfi', '-t', d(CLIP.tri10), '-i', `nullsrc=${size}`,
      '-f', 'lavfi', '-t', d(CLIP.tri1), '-i', `nullsrc=${size}`,
      '-filter_complex',
      `[1:v]fps=${FPS},format=yuv420p,setsar=1[pcard];` +
        `[2:v]${strobe},format=yuv420p[pflash];` +
        `[3:v]fps=${FPS},format=yuv420p,setsar=1[scard];` +
        `[4:v]${strobe},format=yuv420p[sflash];` +
        `[5:v]${tri(CLIP.tri10.period)},format=yuv420p[t10];` +
        `[6:v]${tri(CLIP.tri1.period)},format=yuv420p[t1];` +
        `[0:v]format=yuv420p[black];` +
        `[black][pcard][pflash][scard][sflash][t10][t1]concat=n=7:v=1:a=0[v]`,
      '-map', '[v]',
      '-c:v', 'libx264', '-crf', '12', '-g', '1', '-pix_fmt', 'yuv420p',
      path,
    ], { maxBuffer: 16 << 20 });
  } catch (e) {
    throw ffmpegError(e);
  }

  return path;
}
