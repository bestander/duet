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
  private o: Required<Omit<FakeOptions, 'name' | 'supportsRate'>>;

  constructor(opts: FakeOptions) {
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

  private truePos(): number {
    if (!this.playing) return this.basePos;
    return this.basePos + (now() - this.baseWall) * this.rate * this.o.clockFactor;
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
    return { pos, playing, rate, ready: true };
  }

  async close(): Promise<void> { this.playing = false; }
}
