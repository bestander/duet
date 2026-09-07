import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FRAME_H, FRAME_W, meanMasked, sideOf, asciiRegions, type Blob } from './image.js';

const run = promisify(execFile);

export interface ScreenHit {
  label: string;
  side: 'left' | 'center' | 'right';
  areaPct: number;
  luma: number;
  /** Horizontal centre, 0 = left edge, 1 = right. */
  x: number;
}

export interface LabelPreview {
  map: string;
  projector: ScreenHit;
  slave: ScreenHit;
  imagePath: string;
  warnings: string[];
}

function hit(label: string, blob: Blob, frame: Uint8Array, w: number, h: number): ScreenHit {
  return {
    label,
    side: sideOf(blob.cx, w),
    areaPct: 100 * blob.area / (w * h),
    luma: meanMasked(frame, blob.mask),
    x: blob.cx / w,
  };
}

function outline(rgb: Uint8Array, blob: Blob, w: number, h: number, r: number, g: number, b: number): void {
  const put = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    rgb[i] = r;
    rgb[i + 1] = g;
    rgb[i + 2] = b;
  };
  for (let x = blob.x0; x <= blob.x1; x++) {
    put(x, blob.y0);
    put(x, blob.y1);
  }
  for (let y = blob.y0; y <= blob.y1; y++) {
    put(blob.x0, y);
    put(blob.x1, y);
  }
}

function tint(rgb: Uint8Array, blob: Blob, w: number, tr: number, tg: number, tb: number): void {
  for (let i = 0; i < blob.mask.length; i++) {
    if (!blob.mask[i]) continue;
    const o = i * 3;
    rgb[o] = Math.min(255, Math.round((rgb[o]! * 3 + tr) / 4));
    rgb[o + 1] = Math.min(255, Math.round((rgb[o + 1]! * 3 + tg) / 4));
    rgb[o + 2] = Math.min(255, Math.round((rgb[o + 2]! * 3 + tb) / 4));
  }
}

/** Composite of the two handshake stills, projector tinted red, second screen green. */
export async function writeLabelPreview(
  masterStill: Uint8Array,
  slaveStill: Uint8Array,
  projector: Blob,
  slave: Blob,
  slaveName: string,
): Promise<LabelPreview> {
  const w = FRAME_W;
  const h = FRAME_H;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const g = Math.max(masterStill[i]!, slaveStill[i]!);
    rgb[i * 3] = g;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = g;
  }
  tint(rgb, projector, w, 255, 40, 40);
  tint(rgb, slave, w, 40, 220, 80);
  outline(rgb, projector, w, h, 255, 60, 60);
  outline(rgb, slave, w, h, 60, 255, 100);

  mkdirSync('logs', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ppm = `logs/optical-regions-${stamp}.ppm`;
  const png = `logs/optical-regions-${stamp}.png`;
  const header = Buffer.from(`P6\n${w} ${h}\n255\n`);
  writeFileSync(ppm, Buffer.concat([header, Buffer.from(rgb)]));
  try {
    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', ppm, png]);
  } catch {
    // Preview.app opens PPM; PNG is nicer when ffmpeg cooperates.
  }
  const imagePath = existsSync(png) ? png : ppm;

  const warnings: string[] = [];
  const p = hit('projector', projector, masterStill, w, h);
  const s = hit(slaveName, slave, slaveStill, w, h);
  if (p.side === s.side && p.side !== 'center') {
    warnings.push(`both regions sit on the ${p.side} — one of them may be a lamp or reflection`);
  }
  if (Math.abs(p.x - s.x) < 0.12) {
    warnings.push('the two regions are almost on top of each other in the frame');
  }
  if (p.areaPct < 1 || s.areaPct < 1) {
    warnings.push('a region is tiny — move the camera closer or fill more of the frame');
  }

  return {
    map: asciiRegions(projector, slave, w, h),
    projector: p,
    slave: s,
    imagePath,
    warnings,
  };
}

export function formatLabelPreview(p: LabelPreview): string[] {
  const row = (h: ScreenHit, swatch: string): string =>
    `  ${swatch}  ${h.label.padEnd(16)} ${h.side.padEnd(6)}  ${h.areaPct.toFixed(0).padStart(2)}% of frame   luma ${h.luma.toFixed(0)}`;
  const lines = [
    '  Look at the real screens, not just this map:',
    '  projector must show a RED "PROJECTOR" card.',
    '  second screen must show a GREEN "SECOND SCREEN" card.',
    '  If either is black or still showing the movie, that player is not live.',
    '',
    '  Camera regions  (P = projector, S = second screen)',
    '',
    ...p.map.split('\n').map((l) => '  ' + l),
    '',
    row(p.projector, 'RED '),
    row(p.slave, 'GREEN'),
  ];
  for (const w of p.warnings) lines.push('', `  warning: ${w}`);
  return lines;
}
