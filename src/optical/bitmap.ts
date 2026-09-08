import { writeFileSync } from 'node:fs';

/** 5×7 glyphs, bit 0 = leftmost pixel. */
const GLYPH: Record<string, number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 0, 0x04],
  ':': [0, 0x04, 0x04, 0, 0x04, 0x04, 0],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  '3': [0x1e, 0x01, 0x01, 0x0e, 0x01, 0x01, 0x1e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x10, 0x1e, 0x01, 0x01, 0x1e],
  '6': [0x0e, 0x10, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x01, 0x0e],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x01, 0x01, 0x01, 0x01, 0x11, 0x11, 0x0e],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x11, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0e, 0x11, 0x10, 0x0e, 0x01, 0x11, 0x0e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  W: [0x11, 0x11, 0x11, 0x11, 0x15, 0x1b, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
};

const GW = 5;
const GH = 7;

function blit(
  rgb: Uint8Array,
  w: number,
  text: string,
  ox: number,
  oy: number,
  scale: number,
  color: [number, number, number],
): void {
  const [cr, cg, cb] = color;
  let x = ox;
  for (const ch of text) {
    const g = GLYPH[ch] ?? GLYPH[' ']!;
    for (let row = 0; row < GH; row++) {
      const bits = g[row]!;
      for (let col = 0; col < GW; col++) {
        if (((bits >> (GW - 1 - col)) & 1) === 0) continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = x + col * scale + dx;
            const py = oy + row * scale + dy;
            const i = (py * w + px) * 3;
            rgb[i] = cr;
            rgb[i + 1] = cg;
            rgb[i + 2] = cb;
          }
        }
      }
    }
    x += (GW + 1) * scale;
  }
}

function textWidth(text: string, scale: number): number {
  return text.length * (GW + 1) * scale - scale;
}

export const TIMER_WIDTH = 320;
export const TIMER_HEIGHT = 180;
export type TimerState = 'running' | 'freeze';

export function formatTimerTimestamp(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const minutes = Math.floor(totalMs / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const millis = totalMs % 1000;
  return `${String(minutes).padStart(2, '0')}:` +
    `${String(secs).padStart(2, '0')}.` +
    String(millis).padStart(3, '0');
}

export function renderTimerFrame(
  role: 'projector' | 'screen',
  seconds: number,
  frameNumber: number,
  state: TimerState = 'running',
): Uint8Array {
  const w = TIMER_WIDTH;
  const h = TIMER_HEIGHT;
  const rgb = new Uint8Array(w * h * 3);
  const bg: [number, number, number] =
    role === 'projector' ? [35, 12, 16] : [10, 35, 20];
  for (let i = 0; i < w * h; i++) {
    rgb[i * 3] = bg[0];
    rgb[i * 3 + 1] = bg[1];
    rgb[i * 3 + 2] = bg[2];
  }

  const roleText = role === 'projector' ? 'PROJECTOR' : 'AIRPLAY';
  const timestamp = formatTimerTimestamp(seconds);
  const frameText = `FRAME ${frameNumber}`;
  blit(rgb, w, roleText, Math.floor((w - textWidth(roleText, 2)) / 2), 18, 2, [255, 255, 255]);
  if (state === 'freeze') {
    const freezeText = 'FREEZE';
    blit(
      rgb,
      w,
      freezeText,
      Math.floor((w - textWidth(freezeText, 3)) / 2),
      43,
      3,
      [255, 220, 40],
    );
  }
  blit(rgb, w, timestamp, Math.floor((w - textWidth(timestamp, 4)) / 2), 68, 4, [255, 255, 255]);
  blit(rgb, w, frameText, Math.floor((w - textWidth(frameText, 3)) / 2), 130, 3, [255, 255, 255]);
  return rgb;
}

/**
 * Full-frame colour card with bitmap titles. Avoids ffmpeg drawtext, which
 * many Homebrew builds omit (no libfreetype).
 */
export function writeLabelCard(
  path: string,
  bg: [number, number, number],
  title: string,
  sub: string,
  w = 1280,
  h = 720,
): void {
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    rgb[i * 3] = bg[0];
    rgb[i * 3 + 1] = bg[1];
    rgb[i * 3 + 2] = bg[2];
  }
  const titleScale = 16;
  const subScale = 6;
  blit(rgb, w, title, Math.floor((w - textWidth(title, titleScale)) / 2), Math.floor(h / 2) - 140, titleScale, [255, 255, 255]);
  blit(rgb, w, sub, Math.floor((w - textWidth(sub, subScale)) / 2), Math.floor(h / 2) + 80, subScale, [255, 255, 255]);
  const header = Buffer.from(`P6\n${w} ${h}\n255\n`);
  writeFileSync(path, Buffer.concat([header, Buffer.from(rgb)]));
}
