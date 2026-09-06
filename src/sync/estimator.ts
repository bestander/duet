import { now } from '../clock.js';

export interface Sample {
  /** Monotonic wall time the position was believed true (RTT-compensated). */
  wall: number;
  /** Reported playback position, seconds. */
  pos: number;
}

export interface Fit {
  /** Smoothed position at wall time `at`. */
  posAt(at: number): number;
  /** Observed playback rate: seconds of media per second of wall clock. */
  rate: number;
  n: number;
  /** RMS residual of the fit, seconds. High = noisy or stalling. */
  rms: number;
}

/**
 * Sliding-window least-squares fit of position against wall time.
 *
 * Single polls are far too noisy to close a loop on -- Kodi answers over HTTP
 * with variable latency, and a Chromecast only refreshes its position about
 * once a second. A regression over ~10s of samples gives both a smooth
 * position and, for free, the player's actual drift rate.
 */
export class Estimator {
  private samples: Sample[] = [];

  constructor(
    private readonly windowSec = 10,
    private readonly minSamples = 5,
  ) {}

  add(s: Sample): void {
    if (!Number.isFinite(s.pos)) return;
    this.samples.push(s);
    const cutoff = s.wall - this.windowSec;
    while (this.samples.length > 0 && this.samples[0]!.wall < cutoff) this.samples.shift();
  }

  /** Positions jump discontinuously on a seek, so the window must be dropped. */
  reset(): void {
    this.samples = [];
  }

  get count(): number { return this.samples.length; }

  get lastSample(): Sample | undefined { return this.samples[this.samples.length - 1]; }

  fit(): Fit | null {
    const n = this.samples.length;
    if (n < this.minSamples) return null;

    let sx = 0, sy = 0;
    for (const s of this.samples) { sx += s.wall; sy += s.pos; }
    const mx = sx / n, my = sy / n;

    let sxy = 0, sxx = 0;
    for (const s of this.samples) {
      const dx = s.wall - mx;
      sxy += dx * (s.pos - my);
      sxx += dx * dx;
    }
    if (sxx <= 1e-9) return null; // all samples at one instant

    const rate = sxy / sxx;
    const intercept = my - rate * mx;

    let se = 0;
    for (const s of this.samples) {
      const r = s.pos - (rate * s.wall + intercept);
      se += r * r;
    }
    const rms = Math.sqrt(se / n);

    return {
      posAt: (at: number) => rate * at + intercept,
      rate,
      n,
      rms,
    };
  }

  /** Convenience for logging: newest raw position, unsmoothed. */
  rawPos(): number {
    const last = this.lastSample;
    if (!last) return NaN;
    return last.pos;
  }

  /** Age of the newest sample, seconds. */
  staleness(): number {
    const last = this.lastSample;
    return last ? now() - last.wall : Infinity;
  }
}
