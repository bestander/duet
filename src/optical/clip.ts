import {
  existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { resolveDataPath } from '../config.js';
import {
  TIMER_HEIGHT,
  TIMER_WIDTH,
  renderTimerFrame,
  writeLabelCard,
} from './bitmap.js';
import { codeValueAt, projectorCode, screenCode } from './analysis.js';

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
const FPS_NUMBER = 24000 / 1001;

export const PROJECTOR_LUMA = { low: 51, high: 153 } as const;
export const SCREEN_LUMA = { low: 51, high: 217 } as const;
export const VALIDATION_RUNNING_SECONDS = 6;
export const DRIFT_TIMER_SECONDS = 60;

export const OPTICAL_TIMELINE = {
  black: { start: 0, end: 2 },
  projectorCard: { start: 2, end: 6 },
  projectorFlash: { start: 6, end: 8.5 },
  screenCard: { start: 8.5, end: 12.5 },
  screenFlash: { start: 12.5, end: 15 },
  characterizeProjector: { start: 15, end: 21 },
  characterizeScreen: { start: 21, end: 27 },
  timing: { start: 27, end: 49 },
  check: { start: 49, end: 71 },
  validation: { start: 71, end: 81 },
} as const;

export function opticalClipPaths(): { projector: string; screen: string } {
  return {
    projector: resolveDataPath('optical-projector-v8.mkv'),
    screen: resolveDataPath('optical-screen-v8.mkv'),
  };
}

export function driftTimerClipPaths(): { projector: string; screen: string } {
  return {
    projector: resolveDataPath('optical-timer-projector-v1.mkv'),
    screen: resolveDataPath('optical-timer-screen-v1.mkv'),
  };
}

type OpticalRole = 'projector' | 'screen';

function rangedLuma(value: number, range: { low: number; high: number }): number {
  const center = (range.low + range.high) / 2;
  const amplitude = (range.high - range.low) / 2;
  return Math.round(center + amplitude * value);
}

/** Expected full-frame luma at a media timestamp; shared by clip generation and analysis. */
export function signalLumaAt(role: OpticalRole, timeSec: number): number {
  const projectorBase = (PROJECTOR_LUMA.low + PROJECTOR_LUMA.high) / 2;
  const screenBase = (SCREEN_LUMA.low + SCREEN_LUMA.high) / 2;
  const charCode = projectorCode().slice(0, 36);

  if (
    timeSec >= OPTICAL_TIMELINE.characterizeProjector.start &&
    timeSec < OPTICAL_TIMELINE.characterizeProjector.end
  ) {
    if (role === 'screen') return screenBase;
    return rangedLuma(
      codeValueAt(charCode, timeSec - OPTICAL_TIMELINE.characterizeProjector.start),
      PROJECTOR_LUMA,
    );
  }
  if (
    timeSec >= OPTICAL_TIMELINE.characterizeScreen.start &&
    timeSec < OPTICAL_TIMELINE.characterizeScreen.end
  ) {
    if (role === 'projector') return projectorBase;
    return rangedLuma(
      codeValueAt(charCode, timeSec - OPTICAL_TIMELINE.characterizeScreen.start),
      SCREEN_LUMA,
    );
  }
  for (const segment of [OPTICAL_TIMELINE.timing, OPTICAL_TIMELINE.check]) {
    if (timeSec >= segment.start && timeSec < segment.end) {
      const code = role === 'projector' ? projectorCode() : screenCode();
      const range = role === 'projector' ? PROJECTOR_LUMA : SCREEN_LUMA;
      return rangedLuma(codeValueAt(code, timeSec - segment.start), range);
    }
  }
  return role === 'projector' ? projectorBase : screenBase;
}

export function opticalClipPath(): string {
  return resolveDataPath('optical-ladder-v4.mkv');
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

export interface OpticalClips {
  projector: string;
  screen: string;
}

export function partialClipPath(outputPath: string): string {
  return outputPath.replace(/\.mkv$/, '.partial.mkv');
}

export function validationFrameTiming(
  localFrame: number,
): { frameNumber: number; seconds: number } {
  const requested = Math.max(0, Math.floor(localFrame));
  const frame = Math.min(requested, validationFreezeLocalFrame());
  const introFrames = Math.round(
    OPTICAL_TIMELINE.characterizeProjector.start * FPS_NUMBER,
  );
  const signalFrames = Math.round(
    (OPTICAL_TIMELINE.check.end - OPTICAL_TIMELINE.characterizeProjector.start) *
      FPS_NUMBER,
  );
  const frameNumber = introFrames + signalFrames + frame;
  return { frameNumber, seconds: frameNumber / FPS_NUMBER };
}

export function validationFreezeLocalFrame(): number {
  return Math.round(VALIDATION_RUNNING_SECONDS * FPS_NUMBER);
}

export function validationFrame(role: OpticalRole, localFrame: number): Uint8Array {
  const { frameNumber, seconds } = validationFrameTiming(localFrame);
  const state = localFrame >= validationFreezeLocalFrame() ? 'freeze' : 'running';
  return renderTimerFrame(role, seconds, frameNumber, state);
}

export function driftTimerFrameCount(): number {
  return Math.round(DRIFT_TIMER_SECONDS * FPS_NUMBER);
}

export function driftTimerFrame(role: OpticalRole, localFrame: number): Uint8Array {
  const frame = Math.max(0, Math.floor(localFrame));
  return renderTimerFrame(role, frame / FPS_NUMBER, frame, 'running');
}

function signalRaw(role: OpticalRole): Buffer {
  const start = OPTICAL_TIMELINE.characterizeProjector.start;
  const end = OPTICAL_TIMELINE.check.end;
  const frames = Math.round((end - start) * FPS_NUMBER);
  const raw = Buffer.alloc(frames * 4);
  for (let frame = 0; frame < frames; frame++) {
    const luma = signalLumaAt(role, start + frame / FPS_NUMBER);
    raw.fill(luma, frame * 4, frame * 4 + 4);
  }
  return raw;
}

function validationRaw(role: OpticalRole): Buffer {
  const duration = OPTICAL_TIMELINE.validation.end - OPTICAL_TIMELINE.validation.start;
  const frames = Math.round(duration * FPS_NUMBER);
  const frameSize = TIMER_WIDTH * TIMER_HEIGHT * 3;
  const raw = Buffer.alloc(frames * frameSize);
  for (let frame = 0; frame < frames; frame++) {
    raw.set(validationFrame(role, frame), frame * frameSize);
  }
  return raw;
}

async function buildCodedClip(
  role: OpticalRole,
  introPath: string,
  outputPath: string,
): Promise<void> {
  const rawPath = outputPath.replace(/\.mkv$/, '.signal.gray');
  const signalPath = outputPath.replace(/\.mkv$/, '.signal.mkv');
  const validationRawPath = outputPath.replace(/\.mkv$/, '.validation.rgb');
  const validationPath = outputPath.replace(/\.mkv$/, '.validation.mkv');
  const partialPath = partialClipPath(outputPath);
  writeFileSync(rawPath, signalRaw(role));
  writeFileSync(validationRawPath, validationRaw(role));
  try {
    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'rawvideo', '-pixel_format', 'gray',
      '-video_size', '2x2', '-framerate', FPS,
      '-i', rawPath,
      '-vf', `scale=${W}:${H}:flags=neighbor,format=yuv420p`,
      '-c:v', 'libx264', '-crf', '12', '-g', '1', '-pix_fmt', 'yuv420p',
      signalPath,
    ], { maxBuffer: 16 << 20 });

    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'rawvideo', '-pixel_format', 'rgb24',
      '-video_size', `${TIMER_WIDTH}x${TIMER_HEIGHT}`, '-framerate', FPS,
      '-i', validationRawPath,
      '-vf', `scale=${W}:${H}:flags=neighbor,format=yuv420p`,
      '-c:v', 'libx264', '-crf', '12', '-g', '1', '-pix_fmt', 'yuv420p',
      validationPath,
    ], { maxBuffer: 16 << 20 });

    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', introPath, '-i', signalPath, '-i', validationPath,
      '-filter_complex',
      `[0:v]trim=start=0:end=${OPTICAL_TIMELINE.characterizeProjector.start},` +
        `setpts=PTS-STARTPTS[intro];` +
        `[1:v]setpts=PTS-STARTPTS[signal];` +
        `[2:v]setpts=PTS-STARTPTS[validation];` +
        `[intro][signal][validation]concat=n=3:v=1:a=0[v]`,
      '-map', '[v]',
      '-c:v', 'libx264', '-crf', '12', '-g', '1', '-pix_fmt', 'yuv420p',
      partialPath,
    ], { maxBuffer: 16 << 20 });
    renameSync(partialPath, outputPath);
  } finally {
    for (const temporary of [
      rawPath,
      signalPath,
      validationRawPath,
      validationPath,
      partialPath,
    ]) {
      try { unlinkSync(temporary); } catch { /* already absent */ }
    }
  }
}

/** Build source-specific clips with a shared timeline for spill-resistant calibration. */
export async function ensureOpticalClips(
  onProgress?: (msg: string) => void,
): Promise<OpticalClips> {
  const paths = opticalClipPaths();
  const valid = (path: string): boolean => {
    try { return existsSync(path) && statSync(path).size > 10_000; } catch { return false; }
  };
  if (valid(paths.projector) && valid(paths.screen)) return paths;

  mkdirSync(dirname(paths.projector), { recursive: true });
  const intro = await ensureOpticalClip(onProgress);
  onProgress?.('Generating spill-resistant optical clips (once, ~60s) ...');
  try {
    await buildCodedClip('projector', intro, paths.projector);
    await buildCodedClip('screen', intro, paths.screen);
  } catch (e) {
    for (const path of [paths.projector, paths.screen]) {
      try { unlinkSync(path); } catch { /* already absent */ }
    }
    throw ffmpegError(e);
  }
  return paths;
}

function driftTimerRaw(role: OpticalRole): Buffer {
  const frames = driftTimerFrameCount();
  const frameSize = TIMER_WIDTH * TIMER_HEIGHT * 3;
  const raw = Buffer.alloc(frames * frameSize);
  for (let frame = 0; frame < frames; frame++) {
    raw.set(driftTimerFrame(role, frame), frame * frameSize);
  }
  return raw;
}

async function buildDriftTimerClip(role: OpticalRole, outputPath: string): Promise<void> {
  const rawPath = outputPath.replace(/\.mkv$/, '.rgb');
  const partialPath = partialClipPath(outputPath);
  writeFileSync(rawPath, driftTimerRaw(role));
  try {
    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'rawvideo', '-pixel_format', 'rgb24',
      '-video_size', `${TIMER_WIDTH}x${TIMER_HEIGHT}`, '-framerate', FPS,
      '-i', rawPath,
      '-vf', `scale=${W}:${H}:flags=neighbor,format=yuv420p`,
      '-c:v', 'libx264', '-crf', '12', '-g', '1', '-pix_fmt', 'yuv420p',
      partialPath,
    ], { maxBuffer: 16 << 20 });
    renameSync(partialPath, outputPath);
  } finally {
    for (const temporary of [rawPath, partialPath]) {
      try { unlinkSync(temporary); } catch { /* already absent */ }
    }
  }
}

/** Build looping 60-second running-timer clips for the visual drift check. */
export async function ensureDriftTimerClips(
  onProgress?: (msg: string) => void,
): Promise<OpticalClips> {
  const paths = driftTimerClipPaths();
  const valid = (path: string): boolean => {
    try { return existsSync(path) && statSync(path).size > 10_000; } catch { return false; }
  };
  if (valid(paths.projector) && valid(paths.screen)) return paths;

  mkdirSync(dirname(paths.projector), { recursive: true });
  onProgress?.('Generating 60-second timer clips (once) ...');
  try {
    await buildDriftTimerClip('projector', paths.projector);
    await buildDriftTimerClip('screen', paths.screen);
  } catch (e) {
    for (const path of [paths.projector, paths.screen]) {
      try { unlinkSync(path); } catch { /* already absent */ }
    }
    throw ffmpegError(e);
  }
  return paths;
}
