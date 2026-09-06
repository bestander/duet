import type { Fit } from './estimator.js';

export interface ControllerConfig {
  /** Proportional gain. Error of 100ms -> kp*0.1 rate correction. 1/kp is the loop time constant. */
  kp: number;
  /** Integral gain, s^-2. Slowly absorbs the constant clock-rate difference. */
  ki: number;
  /** Below this error the P term is silenced; the integrator still works. Seconds. */
  deadband: number;
  /** At or above this error, seek instead of steering. Seconds. */
  seekThreshold: number;
  /** Cap on the P term. 0.03 = +/-3%, inaudible on a muted slave. */
  maxProportional: number;
  /** Cap on the integrator, i.e. the largest believable clock difference. */
  maxIntegral: number;
  /** A fit noisier than this is not trusted. Seconds. */
  maxRms: number;
}

export const DEFAULTS: ControllerConfig = {
  kp: 0.10,
  ki: 3e-4,
  deadband: 0.008,
  seekThreshold: 0.4,
  maxProportional: 0.03,
  maxIntegral: 0.01,
  maxRms: 0.25,
};

export type Action =
  | { type: 'none'; reason: string }
  | { type: 'rate'; value: number; reason: string }
  | { type: 'seek'; to: number; reason: string };

export interface Tick {
  now: number;
  master: Fit;
  slave: Fit;
  /** Slave target = master + offset. Positive = slave runs later. Seconds. */
  offset: number;
  masterPlaying: boolean;
}

export interface ControllerStatus {
  error: number;
  /** The integrator, expressed as the standing rate it commands. */
  standingRate: number;
  commandedRate: number;
  nudging: boolean;
}

/**
 * PI control of the slave's playback rate.
 *
 * The two terms do genuinely different jobs, and separating them is the whole
 * point:
 *
 *   I -- the two devices render to two crystals, typically 20-50ppm apart,
 *        which is 20-50ms of drift per 17 minutes. That difference is constant,
 *        so an integrator learns it once and cancels the *cause*. It is what
 *        removes steady-state error; a P-only loop would sit at a permanent
 *        offset proportional to the drift.
 *
 *   P -- everything else: startup convergence, a stall, a nudged offset. It is
 *        bounded and decays as the error closes, so corrections stay invisible.
 *
 * An earlier version tried to estimate the clock ratio directly from the two
 * observed playback rates. That fails: the slave's observed rate includes the
 * corrections already applied to it, so the estimate chases its own tail. An
 * integrator over the *error* has no such feedback path.
 */
export class SyncController {
  private integral = 0;
  private commandedRate = 1;
  private lastError = 0;
  private lastTick = 0;
  private steering = false;

  constructor(private cfg: ControllerConfig = DEFAULTS) {}

  get status(): ControllerStatus {
    return {
      error: this.lastError,
      standingRate: 1 + this.integral,
      commandedRate: this.commandedRate,
      nudging: this.steering,
    };
  }

  /**
   * Drop the phase state after a seek. The integrator is deliberately kept: it
   * describes the hardware, which a seek does not change.
   */
  reset(): void {
    this.lastTick = 0;
    this.steering = false;
  }

  update(t: Tick): Action {
    const { cfg } = this;
    const masterPos = t.master.posAt(t.now);
    const slavePos = t.slave.posAt(t.now);
    const error = slavePos - (masterPos + t.offset);
    this.lastError = error;

    const dt = this.lastTick === 0 ? 0 : Math.min(2, t.now - this.lastTick);
    this.lastTick = t.now;

    if (!t.masterPlaying) {
      this.steering = false;
      return { type: 'none', reason: 'master paused' };
    }
    // A stalled or buffering player yields a flat, noisy fit. Correcting against
    // it just means a large seek the moment it recovers.
    if (t.master.rate < 0.5 || t.slave.rate < 0.5) {
      this.steering = false;
      return { type: 'none', reason: 'buffering' };
    }
    // Someone is holding fast-forward on the projector remote. Chasing it means
    // a seek per poll; wait for it to settle and catch up in one jump.
    if (Math.abs(t.master.rate - 1) > 0.25) {
      this.steering = false;
      return { type: 'none', reason: `master scrubbing (${t.master.rate.toFixed(1)}x)` };
    }
    if (t.master.rms > cfg.maxRms || t.slave.rms > cfg.maxRms) {
      return { type: 'none', reason: 'noisy fit' };
    }

    if (Math.abs(error) >= cfg.seekThreshold) {
      this.reset();
      return {
        type: 'seek',
        to: masterPos + t.offset,
        reason: `error ${(error * 1000).toFixed(0)}ms over threshold`,
      };
    }

    // Integrate always (outside the deadband guard) so the clock difference is
    // learned even while the error is small.
    this.integral = clamp(this.integral + cfg.ki * -error * dt, -cfg.maxIntegral, cfg.maxIntegral);

    const p = Math.abs(error) <= cfg.deadband
      ? 0
      : clamp(-cfg.kp * error, -cfg.maxProportional, cfg.maxProportional);
    this.steering = p !== 0;

    const target = 1 + this.integral + p;
    // Only re-command when it actually moved; every set_property is a round trip.
    if (Math.abs(target - this.commandedRate) < 1e-5) {
      return { type: 'none', reason: Math.abs(error) <= cfg.deadband ? 'in deadband' : 'holding rate' };
    }
    this.commandedRate = target;
    return {
      type: 'rate',
      value: target,
      reason: `err ${(error * 1000).toFixed(0)}ms`,
    };
  }
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
