export const CODE_CHIPS = 127;
export const CHIP_SECONDS = 1 / 6;

export type RegionPair = [projectorRegion: number[], screenRegion: number[]];
export type MixingMatrix = [[number, number], [number, number]];

export class OpticalSignalError extends Error {
  constructor(
    public readonly code:
      | 'saturated'
      | 'weak-signal'
      | 'ill-conditioned'
      | 'ambiguous-correlation',
    message: string,
  ) {
    super(message);
    this.name = 'OpticalSignalError';
  }
}

export interface TimingAnalysis {
  offsetSamples: number;
  projectorDelaySamples: number;
  screenDelaySamples: number;
  projectorR: number;
  screenR: number;
  projectorSnr: number;
  screenSnr: number;
  condition: number;
  spillRatio: number;
  recovered: RegionPair;
}

function makeBalancedCode(seed: number): number[] {
  let x = seed >>> 0;
  const ranked = Array.from({ length: CODE_CHIPS }, (_, index) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return { index, value: x >>> 0 };
  }).sort((a, b) => a.value - b.value);

  const code = new Array<number>(CODE_CHIPS).fill(-1);
  for (const { index } of ranked.slice(0, Math.floor(CODE_CHIPS / 2))) {
    code[index] = 1;
  }
  return code;
}

export function projectorCode(): number[] {
  return makeBalancedCode(0x51f15e);
}

export function screenCode(): number[] {
  return makeBalancedCode(0xa17c9d);
}

export function normalizedCorrelation(
  a: readonly number[],
  b: readonly number[],
  lag = 0,
): number {
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    const j = i + lag;
    if (j < 0 || j >= b.length) continue;
    ab += a[i]! * b[j]!;
    aa += a[i]! * a[i]!;
    bb += b[j]! * b[j]!;
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

/** Continuous code value with a short raised-cosine transition per chip. */
export function codeValueAt(code: readonly number[], timeSec: number): number {
  if (code.length === 0) return 0;
  const position = Math.max(0, timeSec) / CHIP_SECONDS;
  const chip = Math.min(code.length - 1, Math.floor(position));
  const phase = position - Math.floor(position);
  const current = code[chip]!;
  if (chip === 0 || phase >= 0.5) return current;
  const previous = code[chip - 1]!;
  const blend = 0.5 - 0.5 * Math.cos(Math.PI * phase * 2);
  return previous * (1 - blend) + current * blend;
}

export function sampleCode(code: readonly number[], fps: number): number[] {
  const count = Math.round(code.length * CHIP_SECONDS * fps);
  return Array.from({ length: count }, (_, i) => codeValueAt(code, i / fps));
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}

function centered(values: readonly number[]): number[] {
  const m = mean(values);
  return values.map((value) => value - m);
}

function fitAtOffset(
  reference: readonly number[],
  observed: readonly number[],
  offset: number,
): { gain: number; snr: number } {
  const x = centered(reference);
  const y = centered(observed);
  let xy = 0;
  let xx = 0;
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < y.length; i++) {
    const j = i + offset;
    if (j < 0 || j >= x.length - 1) continue;
    const lo = Math.floor(j);
    const fraction = j - lo;
    const expected = x[lo]! * (1 - fraction) + x[lo + 1]! * fraction;
    xy += expected * y[i]!;
    xx += expected * expected;
    pairs.push([expected, y[i]!]);
  }
  const gain = xx > 0 ? xy / xx : 0;
  let signalSq = 0;
  let noiseSq = 0;
  for (const [expected, actual] of pairs) {
    const signal = gain * expected;
    signalSq += signal * signal;
    noiseSq += (actual - signal) ** 2;
  }
  const snr = noiseSq > 1e-12
    ? Math.sqrt(signalSq / noiseSq)
    : Number.POSITIVE_INFINITY;
  return { gain, snr };
}

function bestFit(
  observed: readonly number[],
  reference: readonly number[],
  maxLagSamples: number,
): { lag: number; r: number; secondR: number; gain: number; snr: number } {
  const minOffset = -maxLagSamples;
  const maxOffset = Math.max(minOffset, reference.length - observed.length + maxLagSamples);
  const correlationAt = (offset: number): number => {
    let sumX = 0;
    let sumY = 0;
    let sumXX = 0;
    let sumYY = 0;
    let sumXY = 0;
    let count = 0;
    for (let i = 0; i < observed.length; i++) {
      const j = i + offset;
      if (j < 0 || j >= reference.length) continue;
      const x = reference[j]!;
      const y = observed[i]!;
      sumX += x;
      sumY += y;
      sumXX += x * x;
      sumYY += y * y;
      sumXY += x * y;
      count++;
    }
    if (count < Math.max(30, Math.floor(observed.length * 0.8))) return -Infinity;
    const covariance = sumXY - (sumX * sumY) / count;
    const varianceX = sumXX - (sumX * sumX) / count;
    const varianceY = sumYY - (sumY * sumY) / count;
    return varianceX > 0 && varianceY > 0
      ? covariance / Math.sqrt(varianceX * varianceY)
      : -Infinity;
  };

  let bestOffset = minOffset;
  let bestR = -Infinity;
  const candidates: Array<{ offset: number; r: number }> = [];
  for (let offset = minOffset; offset <= maxOffset; offset++) {
    const r = correlationAt(offset);
    candidates.push({ offset, r });
    if (r > bestR) {
      bestR = r;
      bestOffset = offset;
    }
  }
  let refinedOffset = bestOffset;
  if (bestOffset > minOffset && bestOffset < maxOffset) {
    const y0 = correlationAt(bestOffset - 1);
    const y1 = bestR;
    const y2 = correlationAt(bestOffset + 1);
    const denom = y0 - 2 * y1 + y2;
    if (Number.isFinite(denom) && Math.abs(denom) > 1e-12) {
      refinedOffset = bestOffset + (y0 - y2) / (2 * denom);
    }
  }
  const fit = fitAtOffset(reference, observed, refinedOffset);
  const secondR = candidates
    .filter(({ offset }) => Math.abs(offset - bestOffset) > 5)
    .reduce((best, candidate) => Math.max(best, candidate.r), -Infinity);
  return { lag: -refinedOffset, r: bestR, secondR, ...fit };
}

function sourceColumn(
  observations: RegionPair,
  reference: readonly number[],
  maxLagSamples: number,
): { gains: [number, number]; r: number; snr: number } {
  const fits = observations.map((region) => bestFit(region, reference, maxLagSamples));
  const strongest = Math.abs(fits[0]!.gain) >= Math.abs(fits[1]!.gain) ? fits[0]! : fits[1]!;
  const offset = -strongest.lag;
  return {
    gains: [
      fitAtOffset(reference, observations[0], offset).gain,
      fitAtOffset(reference, observations[1], offset).gain,
    ],
    r: strongest.r,
    snr: strongest.snr,
  };
}

export function conditionNumber2x2(matrix: MixingMatrix): number {
  const [[a, b], [c, d]] = matrix;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-9) return Number.POSITIVE_INFINITY;
  const norm = Math.sqrt(a * a + b * b + c * c + d * d);
  const inverseNorm = Math.sqrt(a * a + b * b + c * c + d * d) / Math.abs(det);
  return norm * inverseNorm;
}

export function estimateMixingMatrix(
  projectorOnly: RegionPair,
  screenOnly: RegionPair,
  reference: readonly number[],
  maxLagSamples: number,
): { matrix: MixingMatrix; condition: number; spillRatio: number } {
  const saturated = Math.max(
    saturatedPercent(projectorOnly),
    saturatedPercent(screenOnly),
  );
  if (saturated > 5) {
    throw new OpticalSignalError(
      'saturated',
      `source characterization saturated in ${Math.round(saturated)}% of samples; ` +
        'reduce projector brightness or change the camera angle.',
    );
  }
  const projector = sourceColumn(projectorOnly, reference, maxLagSamples);
  const screen = sourceColumn(screenOnly, reference, maxLagSamples);
  if (projector.r < 0.5 || projector.snr < 0.6) {
    throw new OpticalSignalError(
      'weak-signal',
      `projector characterization signal is too weak ` +
        `(r=${projector.r.toFixed(2)}, SNR ${projector.snr.toFixed(1)}); ` +
        'move the camera closer or dim the room.',
    );
  }
  if (screen.r < 0.5 || screen.snr < 0.6) {
    throw new OpticalSignalError(
      'weak-signal',
      `second-screen characterization signal is too weak ` +
        `(r=${screen.r.toFixed(2)}, SNR ${screen.snr.toFixed(1)}); ` +
        'move the camera closer or reduce projector spill.',
    );
  }
  const matrix: MixingMatrix = [
    [projector.gains[0], screen.gains[0]],
    [projector.gains[1], screen.gains[1]],
  ];
  const condition = conditionNumber2x2(matrix);
  if (!Number.isFinite(condition) || condition > 40) {
    throw new OpticalSignalError(
      'ill-conditioned',
      `camera cannot distinguish projector light from second-screen light ` +
        `(mixing condition ${Number.isFinite(condition) ? condition.toFixed(1) : 'infinite'}). ` +
        'Change the camera angle or move the screens farther apart.',
    );
  }
  return {
    matrix,
    condition,
    spillRatio:
      Math.abs(projector.gains[1]) / Math.max(1e-9, Math.abs(screen.gains[1])),
  };
}

export function recoverSources(matrix: MixingMatrix, observations: RegionPair): RegionPair {
  const [[a, b], [c, d]] = matrix;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-9) {
    throw new OpticalSignalError(
      'ill-conditioned',
      'camera cannot distinguish projector light from second-screen light.',
    );
  }
  const first = centered(observations[0]);
  const second = centered(observations[1]);
  return [
    first.map((value, i) => (d * value - b * second[i]!) / det),
    first.map((value, i) => (-c * value + a * second[i]!) / det),
  ];
}

function saturatedPercent(observations: RegionPair): number {
  let saturated = 0;
  let total = 0;
  for (const region of observations) {
    for (const value of region) {
      total++;
      if (value <= 2 || value >= 253) saturated++;
    }
  }
  return total > 0 ? (100 * saturated) / total : 100;
}

export function analyzeTimingCapture(
  observations: RegionPair,
  matrix: MixingMatrix,
  projectorReference: readonly number[],
  screenReference: readonly number[],
  maxLagSamples: number,
  strict = true,
): TimingAnalysis {
  if (Math.min(observations[0].length, observations[1].length) < 180) {
    throw new OpticalSignalError(
      'ambiguous-correlation',
      'camera capture too short for a reliable coded delay (need at least 6 seconds).',
    );
  }
  const saturated = saturatedPercent(observations);
  if (saturated > 5) {
    throw new OpticalSignalError(
      'saturated',
      `projector region saturated in ${Math.round(saturated)}% of samples; ` +
        'reduce projector brightness or angle the camera away from the lens.',
    );
  }

  const condition = conditionNumber2x2(matrix);
  if (!Number.isFinite(condition) || condition > 40) {
    throw new OpticalSignalError(
      'ill-conditioned',
      `camera cannot distinguish the two optical paths (mixing condition ${condition.toFixed(1)}).`,
    );
  }

  const recovered = recoverSources(matrix, observations);
  const projector = bestFit(recovered[0], projectorReference, maxLagSamples);
  const screen = bestFit(recovered[1], screenReference, maxLagSamples);
  if (strict && (projector.r < 0.22 || projector.snr < 0.22)) {
    throw new OpticalSignalError(
      projector.snr < 0.22 ? 'weak-signal' : 'ambiguous-correlation',
      projector.snr < 0.22
        ? `projector signal is ${projector.snr.toFixed(1)}× camera noise; ` +
          'reduce room light or move the camera closer.'
        : `projector code correlation is weak or ambiguous ` +
          `(best ${projector.r.toFixed(2)}, next ${projector.secondR.toFixed(2)}); ` +
          'keep both screens in frame.',
    );
  }
  if (strict && (screen.r < 0.25 || screen.snr < 0.25)) {
    throw new OpticalSignalError(
      'weak-signal',
      `second-screen signal is ${screen.snr.toFixed(1)}× camera noise; ` +
        'move the camera closer to the screen or reduce projector spill.',
    );
  }
  const combinedPeakMargin =
    projector.r - projector.secondR + screen.r - screen.secondR;
  const offsetSamples = screen.lag - projector.lag;
  if (strict && (combinedPeakMargin < 0.05 || Math.abs(offsetSamples) > maxLagSamples)) {
    throw new OpticalSignalError(
      'ambiguous-correlation',
      `coded delay is ambiguous (combined peak margin ${combinedPeakMargin.toFixed(2)}, ` +
        `relative delay ${offsetSamples.toFixed(1)} samples).`,
    );
  }

  return {
    offsetSamples,
    projectorDelaySamples: projector.lag,
    screenDelaySamples: screen.lag,
    projectorR: projector.r,
    screenR: screen.r,
    projectorSnr: projector.snr,
    screenSnr: screen.snr,
    condition,
    spillRatio: Math.abs(matrix[1][0]) / Math.max(1e-9, Math.abs(matrix[1][1])),
    recovered,
  };
}
