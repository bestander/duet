import { now, sleep } from '../clock.js';
import type { Player, PlayerState } from './types.js';

export interface FakeOptions {
  name: string;
  /** Clock error. 1.00003 = 30ppm fast, a realistic crystal offset. */
  clockFactor?: number;
  /** One-way control latency, seconds. */
  latency?: number;
  jitter?: number;
  /** Position-report granularity, seconds. Kodi ~0.001, Chromecast ~1. */
  quantize?: number;
  supportsRate?: boolean;
  startAt?: number;
  /** Freeze playback for `stallFor` seconds, every `stallEvery` seconds. */
  stallEvery?: number;
  stallFor?: number;
  /** Report a buffer level, draining before a stall as a real player would. */
  reportCache?: boolean;
}

/**
 * A simulated player, so the controller can be developed and tuned without
 * touching the projector. `sauna sim` runs two of these against each other.
 */
export class FakePlayer implements Player {
  readonly name: string;
  readonly supportsRate: boolean;

  private basePos: number;
  private baseWall = now();
  private playing = false;
  private rate = 1;
  private o: Required<Pick<FakeOptions, 'clockFactor' | 'latency' | 'jitter' | 'quantize' | 'startAt'>>;

  constructor(private opts: FakeOptions) {
    this.name = opts.name;
    this.supportsRate = opts.supportsRate ?? true;
    this.o = {
      clockFactor: opts.clockFactor ?? 1,
      latency: opts.latency ?? 0.01,
      jitter: opts.jitter ?? 0.005,
      quantize: opts.quantize ?? 0.001,
      startAt: opts.startAt ?? 0,
    };
    this.basePos = this.o.startAt;
  }

  /** Seconds spent frozen so far, so stalls subtract from elapsed playback. */
  private stalledTotal = 0;
  private stallStart?: number;

  /** Where in the stall cycle we are, in seconds since the current one began. */
  private stallPhase(): number | undefined {
    const { stallEvery, stallFor } = this.opts;
    if (!stallEvery || !stallFor) return undefined;
    const t = now() - this.baseWall;
    const phase = t % stallEvery;
    return phase < stallFor ? phase : undefined;
  }

  private truePos(): number {
    if (!this.playing) return this.basePos;
    const phase = this.stallPhase();
    // Accumulate frozen time so the position holds still, then resumes from
    // where it stopped rather than jumping forward.
    if (phase !== undefined) {
      if (this.stallStart === undefined) this.stallStart = now();
      const frozen = now() - this.stallStart;
      return this.basePos + (now() - this.baseWall - this.stalledTotal - frozen) * this.rate * this.o.clockFactor;
    }
    if (this.stallStart !== undefined) {
      this.stalledTotal += now() - this.stallStart;
      this.stallStart = undefined;
    }
    return this.basePos + (now() - this.baseWall - this.stalledTotal) * this.rate * this.o.clockFactor;
  }

  private freeze(): void {
    this.basePos = this.truePos();
    this.baseWall = now();
  }

  private async wire(): Promise<void> {
    await sleep(this.o.latency + Math.random() * this.o.jitter);
  }

  async play(): Promise<void> { await this.wire(); this.freeze(); this.playing = true; }
  async pause(): Promise<void> { await this.wire(); this.freeze(); this.playing = false; }
  async seek(sec: number): Promise<void> { await this.wire(); this.basePos = sec; this.baseWall = now(); }

  async setRate(rate: number): Promise<void> {
    await this.wire();
    if (!this.supportsRate) return;
    this.freeze();
    this.rate = rate;
  }

  async getState(): Promise<PlayerState> {
    // Model a real round trip honestly: the request takes time to arrive, the
    // position is sampled there, and the reply takes time to come back. The
    // session assumes exactly this (it timestamps both sides and takes the
    // midpoint), so a fake that sampled at the *end* of the call would invent a
    // bias the controller would then dutifully chase.
    const half = (this.o.latency + Math.random() * this.o.jitter) / 2;
    await sleep(half);
    const q = this.o.quantize;
    const pos = Math.round(this.truePos() / q) * q;
    const playing = this.playing;
    const rate = this.playing ? this.rate : 0;
    await sleep(half);
    const phase = this.stallPhase();
    const cache = this.opts.reportCache
      // Drain toward zero through the stall, refill quickly after.
      ? (phase !== undefined ? Math.max(0, 30 - phase * 40) : 100)
      : undefined;
    return { pos, playing, rate, ready: true, cachePercent: cache };
  }

  async close(): Promise<void> { this.playing = false; }
}
