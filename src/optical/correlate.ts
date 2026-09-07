/** Zero-mean, unit-variance. A flat series becomes zeros (correlation is undefined). */
export function zscore(xs: readonly number[]): number[] {
  const n = xs.length;
  if (n === 0) return [];
  let mean = 0;
  for (const x of xs) mean += x;
  mean /= n;
  let varSum = 0;
  for (const x of xs) {
    const d = x - mean;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / n);
  if (std < 1e-9) return xs.map(() => 0);
  return xs.map((x) => (x - mean) / std);
}

export interface LagPeak {
  /** Samples of `b` relative to `a`. Positive = `b` lags `a`. */
  lagSamples: number;
  /** Peak normalized correlation, -1..1. */
  r: number;
  /** Parabolic sub-sample refinement of lagSamples. */
  lag: number;
}

/**
 * Normalized cross-correlation. `lag > 0` means `b[i+lag] ≈ a[i]`, i.e. series
 * `b` is delayed relative to `a`.
 */
export function xcorrPeak(a: readonly number[], b: readonly number[], maxLag: number): LagPeak {
  if (a.length !== b.length) throw new Error('xcorr series must be the same length');
  const n = a.length;
  const cap = Math.max(1, Math.min(maxLag, n - 3));
  let bestLag = 0;
  let bestR = -Infinity;

  for (let lag = -cap; lag <= cap; lag++) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const j = i + lag;
      if (j < 0 || j >= n) continue;
      sum += a[i]! * b[j]!;
      count++;
    }
    if (count < 8) continue;
    const r = sum / count;
    if (r > bestR) {
      bestR = r;
      bestLag = lag;
    }
  }

  const rAt = (lag: number): number => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const j = i + lag;
      if (j < 0 || j >= n) continue;
      sum += a[i]! * b[j]!;
      count++;
    }
    return count > 0 ? sum / count : 0;
  };

  let refined = bestLag;
  if (bestLag > -cap && bestLag < cap) {
    const y0 = rAt(bestLag - 1);
    const y1 = bestR;
    const y2 = rAt(bestLag + 1);
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-12) refined = bestLag + (y0 - y2) / (2 * denom);
  }

  return { lagSamples: bestLag, r: bestR, lag: refined };
}

/** Triangle in 25%–75% grey, matching the optical clip. */
export function triangleLuma(tSec: number, period: number): number {
  const ph = ((tSec / period) % 1 + 1) % 1;
  return 64 + 128 * Math.abs(2 * ph - 1);
}

/** Recovers a known delay from synthetic ramps. Throws if the fit is wrong. */
export function selftestCorrelate(): void {
  const fps = 30;
  const n = 300;
  const delaySec = 0.083;
  const period = 1;
  const a: number[] = [];
  const b: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    a.push(triangleLuma(t, period));
    b.push(triangleLuma(t - delaySec, period));
  }
  const peak = xcorrPeak(zscore(a), zscore(b), Math.round(0.45 * fps));
  const got = peak.lag / fps;
  if (Math.abs(got - delaySec) > 0.004) {
    throw new Error(`optical selftest: expected ${delaySec * 1000}ms, got ${(got * 1000).toFixed(1)}ms`);
  }
  if (peak.r < 0.95) {
    throw new Error(`optical selftest: weak correlation ${peak.r.toFixed(3)}`);
  }
}
