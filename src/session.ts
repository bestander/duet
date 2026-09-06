import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { now, sleep, fmtTime } from './clock.js';
import { Estimator } from './sync/estimator.js';
import { SyncController, DEFAULTS, type Action, type ControllerConfig } from './sync/controller.js';
import type { Player } from './players/types.js';

export interface SessionOptions {
  master: Player;
  slave: Player;
  /** Slave target = master + offset. Compensates the constant AirPlay latency. */
  offsetMs?: number;
  pollHz?: number;
  config?: ControllerConfig;
  logPath?: string;
  onTick?: (s: TickSummary) => void;
}

export interface TickSummary {
  masterPos: number;
  slavePos: number;
  errorMs: number;
  offsetMs: number;
  standingRate: number;
  commandedRate: number;
  action: Action;
  paused: boolean;
}

export class Session {
  private masterEst = new Estimator();
  private slaveEst = new Estimator();
  private controller: SyncController;
  private running = false;
  private log?: WriteStream;
  private t0 = now();
  /** Corrections are suspended until this time, e.g. while a seek lands. */
  private holdUntil = 0;
  private offset: number;
  private lastSummary?: TickSummary;
  /** What we last asked for, so an external stop is distinguishable from our own pause. */
  private intendedPlaying = false;
  private masterIdleSince = 0;
  private endReason?: string;

  constructor(private o: SessionOptions) {
    this.offset = (o.offsetMs ?? 0) / 1000;
    this.controller = new SyncController(o.config ?? DEFAULTS);
    if (o.logPath) {
      mkdirSync(o.logPath.replace(/\/[^/]*$/, ''), { recursive: true });
      this.log = createWriteStream(o.logPath, { flags: 'a' });
      this.log.write(
        't,master_pos,slave_pos,error_ms,offset_ms,master_rate,slave_rate,' +
        'standing_rate,commanded_rate,master_rms,slave_rms,' +
        'master_reported_rate,slave_reported_rate,action,reason\n',
      );
    }
  }

  get offsetMs(): number { return this.offset * 1000; }
  get summary(): TickSummary | undefined { return this.lastSummary; }

  setOffsetMs(ms: number): void { this.offset = ms / 1000; }
  nudgeOffsetMs(delta: number): void { this.offset += delta / 1000; }

  /** Poll one player, timestamping either side so the reply can be de-latencied. */
  private async sample(player: Player, est: Estimator): Promise<{ playing: boolean; ready: boolean; rate: number } | null> {
    const t0 = now();
    try {
      const st = await player.getState();
      const t1 = now();
      // Assume symmetric RTT: the position was true about halfway through.
      if (st.ready && Number.isFinite(st.pos)) est.add({ wall: (t0 + t1) / 2, pos: st.pos });
      return { playing: st.playing, ready: st.ready, rate: st.rate };
    } catch {
      return null;
    }
  }

  get stopReason(): string | undefined { return this.endReason; }

  async pauseBoth(): Promise<void> {
    this.intendedPlaying = false;
    this.holdUntil = now() + 1;
    await Promise.allSettled([this.o.master.pause(), this.o.slave.pause()]);
  }

  async playBoth(): Promise<void> {
    this.intendedPlaying = true;
    this.masterIdleSince = 0;
    await Promise.allSettled([this.o.master.play(), this.o.slave.play()]);
    this.masterEst.reset();
    this.slaveEst.reset();
    this.controller.reset();
    this.holdUntil = now() + 1.5;
  }

  /** Hard resync: jump the slave straight to where the master is. */
  async resync(): Promise<void> {
    const m = this.masterEst.fit();
    if (!m) return;
    await this.o.slave.seek(m.posAt(now()) + this.offset);
    this.slaveEst.reset();
    this.controller.reset();
    this.holdUntil = now() + 1.5;
  }

  private async apply(action: Action): Promise<void> {
    if (action.type === 'rate') {
      await this.o.slave.setRate(action.value).catch(() => {});
    } else if (action.type === 'seek') {
      await this.o.slave.seek(action.to).catch(() => {});
      this.slaveEst.reset();
      this.controller.reset();
      // A seek needs time to land and refill the window before it is judged.
      this.holdUntil = now() + 1.5;
    }
  }

  async run(): Promise<void> {
    this.running = true;
    const period = 1 / (this.o.pollHz ?? 2);

    while (this.running) {
      const tick = now();
      const [m, s] = await Promise.all([
        this.sample(this.o.master, this.masterEst),
        this.sample(this.o.slave, this.slaveEst),
      ]);

      // End of media, or someone stopped playback on the device. Without this
      // the master's position resets to 0 while the slave plays on, and the
      // controller faithfully reports a growing multi-second "error".
      if (this.intendedPlaying && m && !m.playing) {
        if (this.masterIdleSince === 0) this.masterIdleSince = tick;
        else if (tick - this.masterIdleSince > 2) {
          this.endReason = 'master stopped (end of media, or stopped on the device)';
          this.running = false;
          break;
        }
      } else if (m?.playing) {
        this.masterIdleSince = 0;
      }

      const mf = this.masterEst.fit();
      const sf = this.slaveEst.fit();
      let action: Action = { type: 'none', reason: 'warming up' };

      if (mf && sf && m && s) {
        if (now() < this.holdUntil) {
          action = { type: 'none', reason: 'hold' };
        } else {
          action = this.controller.update({
            now: tick,
            master: mf,
            slave: sf,
            offset: this.offset,
            masterPlaying: m.playing,
          });
          await this.apply(action);
        }
      } else if (!m) {
        action = { type: 'none', reason: 'master unreachable' };
      } else if (!s) {
        action = { type: 'none', reason: 'slave unreachable' };
      }

      const st = this.controller.status;
      const summary: TickSummary = {
        masterPos: mf ? mf.posAt(tick) : NaN,
        slavePos: sf ? sf.posAt(tick) : NaN,
        errorMs: st.error * 1000,
        offsetMs: this.offset * 1000,
        standingRate: st.standingRate,
        commandedRate: st.commandedRate,
        action,
        paused: m ? !m.playing : false,
      };
      this.lastSummary = summary;
      this.o.onTick?.(summary);

      // Rows recorded while the master is not playing describe nothing: its
      // position is stale or reset, so the "error" is an artefact.
      if (this.log && mf && sf && m?.playing) {
        this.log.write(
          [
            (tick - this.t0).toFixed(3),
            mf.posAt(tick).toFixed(4),
            sf.posAt(tick).toFixed(4),
            summary.errorMs.toFixed(1),
            summary.offsetMs.toFixed(1),
            mf.rate.toFixed(5),
            sf.rate.toFixed(5),
            st.standingRate.toFixed(5),
            st.commandedRate.toFixed(5),
            mf.rms.toFixed(4),
            sf.rms.toFixed(4),
            (m?.rate ?? NaN).toFixed(3),
            (s?.rate ?? NaN).toFixed(3),
            action.type,
            JSON.stringify(action.reason),
          ].join(',') + '\n',
        );
      }

      const elapsed = now() - tick;
      if (elapsed < period) await sleep(period - elapsed);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await new Promise<void>((r) => (this.log ? this.log.end(r) : r()));
  }

  statusLine(): string {
    const s = this.lastSummary;
    if (!s) return 'starting...';
    const err = Number.isFinite(s.errorMs) ? s.errorMs : 0;
    const bar = driftBar(err);
    const state = s.paused ? 'PAUSED' : 'play  ';
    return (
      `${state}  ${fmtTime(s.masterPos)}  ${bar} ${err >= 0 ? '+' : ''}${err.toFixed(0).padStart(4)}ms  ` +
      `offset ${s.offsetMs >= 0 ? '+' : ''}${s.offsetMs.toFixed(0)}ms  ` +
      `rate ${s.commandedRate.toFixed(4)}  ${s.action.type !== 'none' ? s.action.type.toUpperCase() : s.action.reason}`
    );
  }
}

/** Little ASCII drift meter: |...<o>...| centred on zero, +/-200ms full scale. */
function driftBar(errMs: number, width = 21, fullScale = 200): string {
  const mid = Math.floor(width / 2);
  const clamped = Math.max(-fullScale, Math.min(fullScale, errMs));
  const pos = Math.round(mid + (clamped / fullScale) * mid);
  const cells: string[] = Array.from({ length: width }, (_, i) => (i === mid ? '|' : '.'));
  cells[Math.max(0, Math.min(width - 1, pos))] = Math.abs(errMs) <= 25 ? 'o' : 'O';
  return `[${cells.join('')}]`;
}
