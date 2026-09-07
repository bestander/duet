import { writeFileSync } from 'node:fs';

/** 5×7 glyphs, bit 0 = leftmost pixel. Space and A–Z. */
const GLYPH: Record<string, number[]> = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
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
