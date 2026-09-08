import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { promisify } from 'node:util';
import { basename, extname } from 'node:path';
import { haveFfmpeg } from './calibrate.js';
import type { TranscodeConfig } from './config.js';

const run = promisify(execFile);

export interface MediaInfo {
  path: string;
  width: number;
  height: number;
  /** Video bitrate in bits/sec, if known. */
  videoBitrateBps?: number;
  durationSec?: number;
  codec?: string;
}

export const DEFAULT_TRANSCODE = {
  maxWidth: 1920,
  maxHeight: 1080,
  maxVideoBitrateKbps: 15_000,
  width: 1920,
  height: 1080,
  videoBitrateKbps: 10_000,
  suffix: '.1080p.mkv',
};

export interface ResolvedTranscodeSettings {
  disabled: boolean;
  maxWidth: number;
  maxHeight: number;
  maxVideoBitrateKbps: number;
  width: number;
  height: number;
  videoBitrateKbps: number;
  suffix: string;
}

export function transcodeSettings(c?: TranscodeConfig): ResolvedTranscodeSettings {
  return {
    ...DEFAULT_TRANSCODE,
    disabled: c?.disabled === true,
    maxWidth: c?.maxWidth ?? DEFAULT_TRANSCODE.maxWidth,
    maxHeight: c?.maxHeight ?? DEFAULT_TRANSCODE.maxHeight,
    maxVideoBitrateKbps: c?.maxVideoBitrateKbps ?? DEFAULT_TRANSCODE.maxVideoBitrateKbps,
    width: c?.width ?? DEFAULT_TRANSCODE.width,
    height: c?.height ?? DEFAULT_TRANSCODE.height,
    videoBitrateKbps: c?.videoBitrateKbps ?? DEFAULT_TRANSCODE.videoBitrateKbps,
    suffix: c?.suffix ?? DEFAULT_TRANSCODE.suffix,
  };
}

export function transcodeOutputPath(source: string, suffix: string): string {
  if (source.endsWith(suffix)) return source;
  const ext = extname(source);
  return source.slice(0, -ext.length || undefined) + suffix;
}

export function needsTranscode(info: MediaInfo, cfg: ReturnType<typeof transcodeSettings>): boolean {
  if (cfg.disabled) return false;
  if (info.width > cfg.maxWidth || info.height > cfg.maxHeight) return true;
  const kbps = info.videoBitrateBps ? info.videoBitrateBps / 1000 : 0;
  return kbps > cfg.maxVideoBitrateKbps;
}

export function isTranscodeComplete(path: string, sourceDurationSec?: number): boolean {
  if (!existsSync(path)) return false;
  try {
    const size = statSync(path).size;
    if (size < 1024 * 1024) return false;
    if (sourceDurationSec && sourceDurationSec > 0) {
      // Rough sanity: 1080p re-encode should be at least ~0.5 MB per minute.
      const minSize = (sourceDurationSec / 60) * 0.5 * 1024 * 1024;
      if (size < minSize) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function probeMedia(path: string): Promise<MediaInfo> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name,bit_rate',
    '-show_entries', 'format=duration',
    '-of', 'json',
    path,
  ], { maxBuffer: 2 << 20 });
  const data = JSON.parse(stdout) as {
    streams?: Array<{ width?: number; height?: number; codec_name?: string; bit_rate?: string }>;
    format?: { duration?: string };
  };
  const stream = data.streams?.[0];
  const width = stream?.width ?? 0;
  const height = stream?.height ?? 0;
  if (!width || !height) throw new Error('Could not read video resolution — is this a video file?');
  const br = stream?.bit_rate ? Number(stream.bit_rate) : undefined;
  const durationSec = data.format?.duration ? Number(data.format.duration) : undefined;
  return {
    path,
    width,
    height,
    videoBitrateBps: Number.isFinite(br) ? br : undefined,
    durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
    codec: stream?.codec_name,
  };
}

export function describeMedia(info: MediaInfo): string {
  const res = `${info.width}×${info.height}`;
  const br = info.videoBitrateBps ? `${(info.videoBitrateBps / 1e6).toFixed(1)} Mbps` : '';
  return [res, info.codec, br].filter(Boolean).join(' · ');
}

export async function transcodeTo1080p(
  source: string,
  dest: string,
  cfg: ReturnType<typeof transcodeSettings>,
  onProgress?: (pct: number, label: string) => void,
): Promise<void> {
  if (!(await haveFfmpeg())) throw new Error('ffmpeg not found — brew install ffmpeg');

  const part = `${dest}.part`;
  if (existsSync(part)) unlinkSync(part);

  const w = cfg.width;
  const h = cfg.height;
  const vb = `${cfg.videoBitrateKbps}k`;
  const vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;

  const args = [
    '-y', '-hide_banner',
    '-i', source,
    '-map', '0:v:0', '-map', '0:a:0',
    '-vf', vf,
    '-c:v', 'h264_videotoolbox', '-b:v', vb, '-pix_fmt', 'yuv420p',
    '-c:a', 'copy',
    '-f', 'matroska',
    '-progress', 'pipe:1', '-nostats',
    part,
  ];

  let durationUs = 0;
  try {
    const info = await probeMedia(source);
    if (info.durationSec) durationUs = info.durationSec * 1e6;
  } catch { /* progress stays indeterminate */ }

  await new Promise<void>((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    let err = '';
    proc.stdout?.on('data', (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = /^out_time_us=(\d+)$/.exec(line.trim());
        if (m && durationUs > 0) {
          const pct = Math.min(99, (Number(m[1]) / durationUs) * 100);
          onProgress?.(pct, `Encoding ${pct.toFixed(0)}%  ${basename(dest)}`);
        }
      }
    });
    proc.stderr?.on('data', (d: Buffer) => { err += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else {
        const tail = err.trim().split('\n').slice(-4).join('\n');
        reject(new Error(tail || `ffmpeg exited with code ${code}`));
      }
    });
  });

  if (existsSync(dest)) unlinkSync(dest);
  const { renameSync } = await import('node:fs');
  renameSync(part, dest);
  onProgress?.(100, 'Done');
}
