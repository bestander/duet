import { spawn, execFile } from 'node:child_process';
import {
  existsSync, mkdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { configDir } from '../config.js';
import { onShutdown } from '../shutdown.js';
import { FRAME_H, FRAME_W } from './image.js';

const exec = promisify(execFile);

export interface Camera {
  index: number;
  name: string;
}

export const CAPTURE_FPS = 30;

export function cameraPreviewPath(): string {
  return join(configDir(), 'camera-preview.jpg');
}

export function contactSheetPath(): string {
  return join(configDir(), 'timer-validation-contact-sheet.png');
}

export function composeGrayContactSheet(
  frames: readonly Uint8Array[],
  width: number,
  height: number,
): { width: number; height: number; pixels: Uint8Array } {
  if (frames.length !== 3) throw new Error('timer contact sheet needs exactly 3 frames');
  const frameSize = width * height;
  if (frames.some((frame) => frame.length !== frameSize)) {
    throw new Error('timer contact-sheet frame size mismatch');
  }
  const labelHeight = 9;
  const sheetWidth = width * frames.length;
  const sheetHeight = height + labelHeight;
  const pixels = new Uint8Array(sheetWidth * sheetHeight);
  pixels.fill(12, 0, sheetWidth * labelHeight);
  const digits = [
    [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
    [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
    [0x1e, 0x01, 0x01, 0x0e, 0x01, 0x01, 0x1e],
  ];
  if (width >= 5) {
    for (let frame = 0; frame < frames.length; frame++) {
      const ox = frame * width + Math.floor((width - 5) / 2);
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 5; x++) {
          if (((digits[frame]![y]! >> (4 - x)) & 1) !== 0) {
            pixels[(y + 1) * sheetWidth + ox + x] = 255;
          }
        }
      }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let frame = 0; frame < frames.length; frame++) {
      const source = frames[frame]!.subarray(y * width, (y + 1) * width);
      pixels.set(source, (y + labelHeight) * sheetWidth + frame * width);
    }
  }
  return { width: sheetWidth, height: sheetHeight, pixels };
}

export async function writeGrayContactSheet(
  frames: readonly Uint8Array[],
  width = FRAME_W,
  height = FRAME_H,
  destination = contactSheetPath(),
): Promise<string> {
  const sheet = composeGrayContactSheet(frames, width, height);
  mkdirSync(dirname(destination), { recursive: true });
  const ppm = destination.replace(/\.png$/i, '.pgm');
  writeFileSync(
    ppm,
    Buffer.concat([
      Buffer.from(`P5\n${sheet.width} ${sheet.height}\n255\n`),
      Buffer.from(sheet.pixels),
    ]),
  );
  try {
    await exec('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', ppm,
      destination,
    ], { timeout: 15_000 });
  } catch {
    return ppm;
  }
  if (!existsSync(destination)) return ppm;
  try { unlinkSync(ppm); } catch { /* best-effort cleanup */ }
  return destination;
}

export async function captureCameraContactSheet(
  cameraIndex: number,
  onStarted: () => void,
): Promise<string> {
  const frames = await captureGray(
    cameraIndex,
    10,
    undefined,
    undefined,
    onStarted,
  );
  const selected = contactSheetSampleIndices(frames.length).map(
    (index) => frames[index]!,
  );
  return writeGrayContactSheet(selected);
}

export function contactSheetSampleIndices(
  frameCount: number,
): [number, number, number] {
  const last = Math.max(0, frameCount - 1);
  return [0.5, 0.65, 0.85].map(
    (fraction) => Math.round(last * fraction),
  ) as [number, number, number];
}

export async function captureCameraSnapshot(cameraIndex: number, dest?: string): Promise<string> {
  const path = dest ?? cameraPreviewPath();
  mkdirSync(dirname(path), { recursive: true });
  try {
    await exec('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'avfoundation',
      '-framerate', '30',
      '-i', `${cameraIndex}:none`,
      '-frames:v', '1',
      '-vf', `scale=${FRAME_W}:${FRAME_H}:force_original_aspect_ratio=decrease,` +
        `pad=${FRAME_W}:${FRAME_H}:(ow-iw)/2:(oh-ih)/2`,
      '-q:v', '2',
      '-y', path,
    ], { timeout: 15000 });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    const stderr = (err.stderr ?? '').trim();
    if (/not permitted|permission|Cannot open|Input\/output error/i.test(stderr)) {
      throw new Error(CAMERA_HELP);
    }
    throw new Error(stderr || err.message || String(e));
  }
  return path;
}

const CAMERA_HELP =
  'macOS blocked the camera. System Settings → Privacy & Security → Camera, ' +
  'and enable Terminal, iTerm, Cursor, or whichever app you use to run duet.';

export function validateCaptureResult(
  exitCode: number,
  frameCount: number,
  expectedFrames: number,
  stderr: string,
): void {
  if (exitCode !== 0) {
    if (/not permitted|permission|Cannot open|Input\/output error/i.test(stderr)) {
      throw new Error(CAMERA_HELP);
    }
    throw new Error(stderr.trim() || `ffmpeg camera capture exited ${exitCode}`);
  }
  const minimumFrames = Math.max(5, Math.floor(expectedFrames * 0.9));
  if (frameCount < minimumFrames) {
    throw new Error(
      `camera capture ended early: received ${frameCount} of about ${expectedFrames} frames. ` +
        CAMERA_HELP,
    );
  }
}

export function progressHasFrame(progress: string): boolean {
  for (const match of progress.matchAll(/^frame=(\d+)$/gm)) {
    if (Number(match[1]) > 0) return true;
  }
  return false;
}

export function cameraLogReady(stderr: string): boolean {
  return /(?:^|\n)Stream mapping:\s*(?:\n|$)/.test(stderr);
}

export async function listCameras(): Promise<Camera[]> {
  let stderr = '';
  try {
    const r = await exec('ffmpeg', [
      '-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', '',
    ], { timeout: 8000 });
    stderr = r.stderr;
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    stderr = err.stderr ?? '';
    if (!stderr) {
      if ((err as { code?: string }).code === 'ENOENT') {
        throw new Error('ffmpeg not found — brew install ffmpeg');
      }
      throw new Error(err.message ?? String(e));
    }
  }

  const cameras: Camera[] = [];
  let inVideo = false;
  for (const line of stderr.split('\n')) {
    if (/AVFoundation video devices/i.test(line)) {
      inVideo = true;
      continue;
    }
    if (/AVFoundation audio devices/i.test(line)) break;
    if (!inVideo) continue;
    const m = /\[(\d+)\]\s+(.+)$/.exec(line);
    if (!m) continue;
    cameras.push({ index: Number(m[1]), name: m[2]!.trim() });
  }
  return cameras;
}

export function resolveCamera(spec: string | undefined, cameras: Camera[]): Camera {
  if (cameras.length === 0) {
    throw new Error('ffmpeg sees no cameras. Is this a Mac with AVFoundation?');
  }
  if (spec === undefined || spec === '') return cameras[0]!;
  const asNum = Number(spec);
  if (Number.isInteger(asNum) && asNum >= 0) {
    const byIndex = cameras.find((c) => c.index === asNum);
    if (byIndex) return byIndex;
    throw new Error(`no camera index ${spec}. Run duet cameras.`);
  }
  const lower = spec.toLowerCase();
  const byName = cameras.find((c) => c.name.toLowerCase().includes(lower));
  if (byName) return byName;
  throw new Error(`no camera matching "${spec}". Run duet cameras.`);
}

export async function captureGray(
  cameraIndex: number,
  seconds: number,
  onTick?: (elapsedSec: number, totalSec: number) => void,
  onFrame?: (frame: Uint8Array) => void,
  onStarted?: () => void,
): Promise<Uint8Array[]> {
  const frameSize = FRAME_W * FRAME_H;
  const args = [
    '-hide_banner', '-loglevel', 'info',
    '-progress', 'pipe:3', '-nostats',
    '-f', 'avfoundation',
    '-framerate', String(CAPTURE_FPS),
    '-i', `${cameraIndex}:none`,
    '-an',
    '-t', seconds.toFixed(2),
    '-frames:v', String(Math.max(1, Math.ceil(seconds * CAPTURE_FPS))),
    '-vf', `scale=${FRAME_W}:${FRAME_H}:force_original_aspect_ratio=decrease,` +
      `pad=${FRAME_W}:${FRAME_H}:(ow-iw)/2:(oh-ih)/2,format=gray`,
    '-fps_mode', 'passthrough',
    '-flush_packets', '1',
    '-f', 'rawvideo', 'pipe:1',
  ];

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const unregister = onShutdown(() => { proc.kill('SIGKILL'); });
  let stderr = '';
  const chunks: Buffer[] = [];
  let leftover = Buffer.alloc(0);
  let started = false;
  proc.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
    if (!started && cameraLogReady(stderr)) {
      started = true;
      onStarted?.();
    }
  });
  let progressText = '';
  proc.stdio[3]?.on('data', (d: Buffer) => {
    if (started) return;
    progressText += d.toString();
    if (progressHasFrame(progressText)) {
      started = true;
      onStarted?.();
    }
  });
  proc.stdout?.on('data', (d: Buffer) => {
    chunks.push(d);
    if (!onFrame) return;
    leftover = Buffer.concat([leftover, d]);
    while (leftover.length >= frameSize) {
      onFrame?.(Uint8Array.from(leftover.subarray(0, frameSize)));
      leftover = leftover.subarray(frameSize);
    }
  });

  const t0 = Date.now();
  onTick?.(0, seconds);
  const ticker = onTick
    ? setInterval(() => onTick((Date.now() - t0) / 1000, seconds), 200)
    : undefined;

  const openBudgetMs = 15_000;
  const hardMs = openBudgetMs + seconds * 1000 + 2_000;
  const code: number = await new Promise((resolve, reject) => {
    const killer = setTimeout(() => {
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      }, 2000);
    }, hardMs);
    proc.once('error', (e) => {
      clearTimeout(killer);
      reject(new Error(
        e.message.includes('ENOENT') ? 'ffmpeg not found — brew install ffmpeg' : e.message,
      ));
    });
    proc.once('close', (c) => {
      clearTimeout(killer);
      resolve(c ?? 1);
    });
  });
  if (ticker) clearInterval(ticker);
  onTick?.(seconds, seconds);
  unregister();

  const buf = Buffer.concat(chunks);
  const n = Math.floor(buf.length / frameSize);
  validateCaptureResult(code, n, Math.ceil(seconds * CAPTURE_FPS), stderr);

  const frames: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    frames.push(Uint8Array.from(buf.subarray(i * frameSize, (i + 1) * frameSize)));
  }
  return frames;
}
