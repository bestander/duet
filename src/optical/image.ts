export const FRAME_W = 640;
export const FRAME_H = 360;

export interface Blob {
  area: number;
  cx: number;
  cy: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** 1 = pixel in blob, length FRAME_W*FRAME_H. */
  mask: Uint8Array;
}

export function averageFrames(frames: readonly Uint8Array[]): Uint8Array {
  if (frames.length === 0) throw new Error('no frames to average');
  const n = frames[0]!.length;
  const acc = new Float64Array(n);
  for (const f of frames) {
    if (f.length !== n) throw new Error('frame size mismatch');
    for (let i = 0; i < n; i++) acc[i]! += f[i]!;
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(acc[i]! / frames.length);
  return out;
}

/** Per-pixel Fourier amplitude at the expected strobe frequency. */
export function periodicAmplitude(
  frames: readonly Uint8Array[],
  fps: number,
  frequencyHz: number,
): Uint8Array {
  if (frames.length === 0) throw new Error('no frames for periodic amplitude');
  const length = frames[0]!.length;
  if (frames.some((frame) => frame.length !== length)) {
    throw new Error('frame size mismatch');
  }
  if (!(fps > 0) || !(frequencyHz > 0)) {
    throw new Error('fps and frequency must be positive');
  }
  const cos = new Float64Array(frames.length);
  const sin = new Float64Array(frames.length);
  for (let frame = 0; frame < frames.length; frame++) {
    const phase = 2 * Math.PI * frequencyHz * frame / fps;
    cos[frame] = Math.cos(phase);
    sin[frame] = Math.sin(phase);
  }
  const amplitude = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    let mean = 0;
    for (const frame of frames) mean += frame[i]!;
    mean /= frames.length;
    let re = 0;
    let im = 0;
    for (let frame = 0; frame < frames.length; frame++) {
      const centered = frames[frame]![i]! - mean;
      re += centered * cos[frame]!;
      im += centered * sin[frame]!;
    }
    amplitude[i] = Math.min(
      255,
      Math.round(2 * Math.hypot(re, im) / frames.length),
    );
  }
  return amplitude;
}

function otsu(gray: Uint8Array): number {
  const hist = new Array<number>(256).fill(0);
  for (const p of gray) hist[p]!++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i]!;
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestT = 80;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]!;
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t]!;
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) {
      best = between;
      bestT = t;
    }
  }
  return bestT;
}

/**
 * Largest 4-connected bright region. Handshake frames have one lit screen;
 * taking the single biggest blob ignores lamps and the other (dark) panel.
 */
export function largestBrightBlob(
  gray: Uint8Array,
  w: number,
  h: number,
  minimumThreshold = 40,
): Blob {
  if (gray.length !== w * h) throw new Error(`expected ${w * h} pixels, got ${gray.length}`);
  const t = Math.max(minimumThreshold, otsu(gray));
  const visited = new Uint8Array(gray.length);
  let best: Blob | null = null;

  const stack: number[] = [];
  for (let i = 0; i < gray.length; i++) {
    if (visited[i] || gray[i]! <= t) continue;
    stack.length = 0;
    stack.push(i);
    visited[i] = 1;
    const mask = new Uint8Array(gray.length);
    let area = 0;
    let sx = 0;
    let sy = 0;
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    while (stack.length > 0) {
      const p = stack.pop()!;
      mask[p] = 1;
      area++;
      const x = p % w;
      const y = (p / w) | 0;
      sx += x;
      sy += y;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
      const tryN = (nx: number, ny: number): void => {
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) return;
        const q = ny * w + nx;
        if (visited[q] || gray[q]! <= t) return;
        visited[q] = 1;
        stack.push(q);
      };
      tryN(x + 1, y);
      tryN(x - 1, y);
      tryN(x, y + 1);
      tryN(x, y - 1);
    }
    if (!best || area > best.area) best = { area, cx: sx / area, cy: sy / area, x0, y0, x1, y1, mask };
  }

  const minArea = w * h * 0.004;
  if (!best || best.area < minArea) {
    throw new Error(
      'camera did not see a lit screen. Put both displays side by side in the ' +
        'frame, same height, and dim the room lights.',
    );
  }
  return best;
}

/**
 * Find a stable high-modulation core without assuming an absolute camera gain.
 * The threshold descends until one connected region reaches the target area.
 */
export function largestModulatedBlob(
  amplitude: Uint8Array,
  w: number,
  h: number,
  targetAreaFraction = 0.04,
): Blob {
  const targetArea = w * h * targetAreaFraction;
  let maximum = 0;
  for (const value of amplitude) maximum = Math.max(maximum, value);
  let last: Blob | undefined;
  for (let threshold = maximum - 1; threshold >= 0; threshold--) {
    try {
      const blob = largestBrightBlob(amplitude, w, h, threshold);
      last = blob;
      if (blob.area >= targetArea) return blob;
    } catch {
      // No connected component has reached the normal minimum area yet.
    }
  }
  if (last) return last;
  return largestBrightBlob(amplitude, w, h, 0);
}

export function meanMasked(frame: Uint8Array, mask: Uint8Array): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    sum += frame[i]!;
    n++;
  }
  return n > 0 ? sum / n : 0;
}

export function maskArea(mask: Uint8Array): number {
  let area = 0;
  for (const value of mask) area += value ? 1 : 0;
  return area;
}

export function saturatedMaskedFraction(
  frames: readonly Uint8Array[],
  mask: Uint8Array,
): number {
  let saturated = 0;
  let samples = 0;
  for (const frame of frames) {
    if (frame.length !== mask.length) throw new Error('frame and mask sizes differ');
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      samples++;
      if (frame[i]! <= 2 || frame[i]! >= 253) saturated++;
    }
  }
  return samples > 0 ? saturated / samples : 1;
}

/** Remove screen edges, where projector spill and wall reflections are strongest. */
export function erodeMask(
  mask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  if (mask.length !== width * height) {
    throw new Error(`expected ${width * height} mask pixels, got ${mask.length}`);
  }
  const r = Math.max(0, Math.floor(radius));
  if (r === 0) return Uint8Array.from(mask);
  const out = new Uint8Array(mask.length);
  for (let y = r; y < height - r; y++) {
    for (let x = r; x < width - r; x++) {
      let keep = true;
      for (let dy = -r; dy <= r && keep; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (!mask[(y + dy) * width + x + dx]) {
            keep = false;
            break;
          }
        }
      }
      if (keep) out[y * width + x] = 1;
    }
  }
  return out;
}

export function lumaSeries(frames: readonly Uint8Array[], mask: Uint8Array): number[] {
  return frames.map((f) => meanMasked(f, mask));
}

export function sideOf(cx: number, w: number): 'left' | 'center' | 'right' {
  const n = cx / w;
  if (n < 0.4) return 'left';
  if (n > 0.6) return 'right';
  return 'center';
}

/** Downsampled occupancy map. P = projector, S = second screen. */
export function asciiRegions(
  projector: Blob,
  slave: Blob,
  w: number,
  h: number,
  cols = 40,
  rows = 10,
): string {
  const lines: string[] = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let c = 0; c < cols; c++) {
      const x = Math.min(w - 1, Math.floor((c + 0.5) * w / cols));
      const y = Math.min(h - 1, Math.floor((r + 0.5) * h / rows));
      const i = y * w + x;
      const p = projector.mask[i];
      const s = slave.mask[i];
      line += p && s ? 'X' : p ? 'P' : s ? 'S' : '·';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
