import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODE_CHIPS,
  OpticalSignalError,
  analyzeTimingCapture,
  estimateMixingMatrix,
  normalizedCorrelation,
  projectorCode,
  sampleCode,
  screenCode,
  type MixingMatrix,
  type RegionPair,
} from '../src/optical/analysis.js';

describe('optical temporal codes', () => {
  it('generates deterministic, balanced, distinct codes', () => {
    const projector = projectorCode();
    const screen = screenCode();

    assert.equal(projector.length, CODE_CHIPS);
    assert.equal(screen.length, CODE_CHIPS);
    assert.deepEqual(projectorCode(), projector);
    assert.notDeepEqual(projector, screen);
    assert.ok(Math.abs(projector.reduce((sum, chip) => sum + chip, 0)) <= 1);
    assert.ok(Math.abs(screen.reduce((sum, chip) => sum + chip, 0)) <= 1);
  });

  it('keeps source codes separable across plausible lags', () => {
    const projector = projectorCode();
    const screen = screenCode();
    let worst = 0;
    for (let lag = -30; lag <= 30; lag++) {
      worst = Math.max(worst, Math.abs(normalizedCorrelation(projector, screen, lag)));
    }
    assert.ok(worst < 0.35, `cross-correlation ${worst}`);
  });
});

function shifted(signal: readonly number[], delay: number): number[] {
  return signal.map((_, i) => {
    const source = i - delay;
    if (source <= 0) return signal[0]!;
    if (source >= signal.length - 1) return signal[signal.length - 1]!;
    const lo = Math.floor(source);
    const fraction = source - lo;
    return signal[lo]! * (1 - fraction) + signal[lo + 1]! * fraction;
  });
}

function seededNoise(length: number, amplitude: number, seed: number): number[] {
  let x = seed >>> 0;
  return Array.from({ length }, () => {
    x = (1664525 * x + 1013904223) >>> 0;
    return (((x / 0xffffffff) * 2) - 1) * amplitude;
  });
}

function mix(
  matrix: MixingMatrix,
  projector: readonly number[],
  screen: readonly number[],
  noise = 0,
  clip = false,
): RegionPair {
  const n0 = seededNoise(projector.length, noise, 0x1234);
  const n1 = seededNoise(projector.length, noise, 0x9876);
  const clamp = (value: number): number => clip ? Math.max(0, Math.min(255, value)) : value;
  return [
    projector.map((p, i) => clamp(128 + matrix[0][0] * p + matrix[0][1] * screen[i]! + n0[i]!)),
    projector.map((p, i) => clamp(128 + matrix[1][0] * p + matrix[1][1] * screen[i]! + n1[i]!)),
  ];
}

function characterize(matrix: MixingMatrix, noise = 0): {
  projectorOnly: RegionPair;
  screenOnly: RegionPair;
  reference: number[];
} {
  const reference = sampleCode(projectorCode().slice(0, 36), 30);
  const zero = new Array<number>(reference.length).fill(0);
  return {
    projectorOnly: mix(matrix, shifted(reference, 2.2), zero, noise),
    screenOnly: mix(matrix, zero, shifted(reference, 3.4), noise),
    reference,
  };
}

describe('spill-resistant timing analysis', () => {
  it('recovers delay when projector spill exceeds direct screen light', () => {
    const matrix: MixingMatrix = [[90, 8], [65, 12]];
    const char = characterize(matrix, 0.25);
    const fitted = estimateMixingMatrix(char.projectorOnly, char.screenOnly, char.reference, 10);
    const projectorReference = sampleCode(projectorCode(), 30);
    const screenReference = sampleCode(screenCode(), 30);
    const observations = mix(
      matrix,
      shifted(projectorReference, 2.25),
      shifted(screenReference, 5.5),
      0.8,
    );

    const result = analyzeTimingCapture(
      observations,
      fitted.matrix,
      projectorReference,
      screenReference,
      12,
    );

    assert.ok(Math.abs(result.offsetSamples - 3.25) < 0.35, `${result.offsetSamples}`);
    assert.ok(result.projectorR > 0.8);
    assert.ok(result.screenR > 0.8);
    assert.ok(result.projectorR <= 1);
    assert.ok(result.screenR <= 1);
    assert.ok(result.spillRatio > 5);
  });

  it('rejects a matrix that cannot distinguish the sources', () => {
    const reference = sampleCode(projectorCode().slice(0, 36), 30);
    const zero = new Array<number>(reference.length).fill(0);
    const singular: MixingMatrix = [[80, 10], [40, 5]];
    const projectorOnly = mix(singular, reference, zero);
    const screenOnly = mix(singular, zero, reference);

    assert.throws(
      () => estimateMixingMatrix(projectorOnly, screenOnly, reference, 4),
      (error: unknown) =>
        error instanceof OpticalSignalError && error.code === 'ill-conditioned',
    );
  });

  it('rejects noisy source characterization before timing', () => {
    const matrix: MixingMatrix = [[80, 1], [20, 4]];
    const noisy = characterize(matrix, 20);
    assert.throws(
      () => estimateMixingMatrix(
        noisy.projectorOnly,
        noisy.screenOnly,
        noisy.reference,
        10,
      ),
      /characterization signal is too weak/,
    );
  });

  it('accepts noisy characterization when both source codes remain distinct', () => {
    const matrix: MixingMatrix = [[30, 4], [5, 30]];
    const noisy = characterize(matrix, 35);
    assert.doesNotThrow(() => estimateMixingMatrix(
      noisy.projectorOnly,
      noisy.screenOnly,
      noisy.reference,
      10,
    ));
  });

  it('reports a weak recovered second-screen signal', () => {
    const matrix: MixingMatrix = [[80, 1], [20, 4]];
    const char = characterize(matrix);
    const fitted = estimateMixingMatrix(char.projectorOnly, char.screenOnly, char.reference, 10);
    const projectorReference = sampleCode(projectorCode(), 30);
    const screenReference = sampleCode(screenCode(), 30);
    const observations = mix(
      matrix,
      shifted(projectorReference, 2),
      seededNoise(screenReference.length, 1, 0xdeadbeef),
      0,
    );

    assert.throws(
      () => analyzeTimingCapture(
        observations,
        fitted.matrix,
        projectorReference,
        screenReference,
        12,
      ),
      /second-screen signal .* camera noise/,
    );
  });

  it('reports camera clipping with a measured percentage', () => {
    const matrix: MixingMatrix = [[95, 40], [55, 30]];
    const char = characterize(matrix);
    const fitted = estimateMixingMatrix(char.projectorOnly, char.screenOnly, char.reference, 10);
    const projectorReference = sampleCode(projectorCode(), 30);
    const screenReference = sampleCode(screenCode(), 30);
    const observations = mix(
      matrix,
      shifted(projectorReference, 2),
      shifted(screenReference, 5),
      0,
      true,
    );

    assert.throws(
      () => analyzeTimingCapture(
        observations,
        fitted.matrix,
        projectorReference,
        screenReference,
        12,
      ),
      /saturated in \d+% of samples/,
    );
  });

  it('finds each code phase when camera capture starts after playback', () => {
    const matrix: MixingMatrix = [[85, 7], [55, 14]];
    const reference = sampleCode(projectorCode().slice(0, 36), 30);
    const zero = new Array<number>(reference.length).fill(0);
    const projectorFull = mix(matrix, shifted(reference, 2), zero, 0.1);
    const screenFull = mix(matrix, zero, shifted(reference, 3), 0.1);
    const crop = (pair: RegionPair, start: number, length: number): RegionPair => [
      pair[0].slice(start, start + length),
      pair[1].slice(start, start + length),
    ];
    const fitted = estimateMixingMatrix(
      crop(projectorFull, 25, 120),
      crop(screenFull, 30, 120),
      reference,
      10,
    );

    const projectorReference = sampleCode(projectorCode(), 30);
    const screenReference = sampleCode(screenCode(), 30);
    const cameraStart = 80;
    const projectorDelay = 2.25;
    const screenDelay = 6.5;
    const observations = mix(
      matrix,
      shifted(projectorReference, projectorDelay).slice(cameraStart, cameraStart + 420),
      shifted(screenReference, screenDelay).slice(cameraStart, cameraStart + 420),
      0.5,
    );
    const result = analyzeTimingCapture(
      observations,
      fitted.matrix,
      projectorReference,
      screenReference,
      12,
    );

    assert.ok(Math.abs(result.offsetSamples - (screenDelay - projectorDelay)) < 0.4);
  });

  it('fits a trimmed characterization window with an independent camera baseline', () => {
    const reference = sampleCode(projectorCode().slice(0, 36), 30);
    const projector = reference.slice(25, 150);
    const screen = reference.slice(30, 155);
    const projectorOnly: RegionPair = [
      projector.map((value) => 175 + 28 * value),
      projector.map((value) => 150 + 7 * value),
    ];
    const screenOnly: RegionPair = [
      screen.map((value) => 175 + 3 * value),
      screen.map((value) => 150 + 24 * value),
    ];

    const fitted = estimateMixingMatrix(
      projectorOnly,
      screenOnly,
      reference,
      10,
    );
    assert.ok(Math.abs(fitted.matrix[0][0] - 28) < 0.5);
    assert.ok(Math.abs(fitted.matrix[1][1] - 24) < 0.5);
  });

  it('rejects an incomplete timing capture instead of guessing an offset', () => {
    const matrix: MixingMatrix = [[85, 7], [55, 14]];
    const char = characterize(matrix);
    const fitted = estimateMixingMatrix(char.projectorOnly, char.screenOnly, char.reference, 10);
    const projectorReference = sampleCode(projectorCode(), 30);
    const screenReference = sampleCode(screenCode(), 30);
    const observations = mix(
      matrix,
      shifted(projectorReference, 2).slice(0, 90),
      shifted(screenReference, 6).slice(0, 90),
    );

    assert.throws(
      () => analyzeTimingCapture(
        observations,
        fitted.matrix,
        projectorReference,
        screenReference,
        12,
      ),
      /capture too short/,
    );
  });
});
