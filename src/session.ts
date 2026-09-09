import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { now, sleep, fmtTime } from './clock.js';
import { Estimator } from './sync/estimator.js';
import { SyncController, DEFAULTS, type Action, type ControllerConfig } from './sync/controller.js';
import type { Player } from './players/types.js';

interface PlayerSample {
  playing: boolean;
  ready: boolean;
  rate: number;
  pos: number;
  cachePercent?: number;
  duration?: number;
  /** Round-trip time of the poll that produced this sample, seconds. */
  rtt: number;
}

export function clampSeekTarget(sec: number, durationSec?: number): number {
  const t = Math.max(0, sec);
  if (durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 1) {
    return Math.min(t, durationSec - 0.05);
  }
  return t;
}

export type MasterTransportAction =
  | 'none'
  | 'pause-slave'
  | 'resume-slave'
  | 'stop-candidate';

export function masterTransportAction(
  intendedPlaying: boolean,
  externallyPaused: boolean,
  master: Pick<PlayerSample, 'ready' | 'playing'> | null,
): MasterTransportAction {
  if (!intendedPlaying || !master) return 'none';
  if (!master.ready) return 'stop-candidate';
  if (!master.playing) return externallyPaused ? 'none' : 'pause-slave';
  return externallyPaused ? 'resume-slave' : 'none';
}

export interface SessionOptions {
  master: Player;
  slave: Player;
  /** Slave target = master + offset. Compensates the constant AirPlay latency. */
  offsetMs?: number;
  pollHz?: number;
  config?: ControllerConfig;
  logPath?: string;
  onTick?: (s: TickSummary) => void;
  /** Live throughput to the master, for context in the log and status line. */
  throughputBps?: () => number;
  /** Master position frozen for longer than this counts as a stall, seconds. */
  stallAfter?: number;
  /** Buffer level at or below which a stall is treated as imminent, percent. */
  lowCachePercent?: number;
  /** Pause the slave through a master stall. Off = the old drift-then-seek behaviour. */
  mirrorStalls?: boolean;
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
  cachePercent?: number;
  throughputMbps?: number;
  /** True while the slave is held paused to match a stalled master. */
  parked: boolean;
  masterRttMs?: number;
  slaveRttMs?: number;
  durationSec?: number;
  stalls: number;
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
  /** Kodi was paused outside duet; keep the session alive and mirror its transport. */
  private masterExternallyPaused = false;
  private masterIdleSince = 0;
  private endReason?: string;
  /** Raw master position tracking, for detecting a frozen picture. */
  private lastMasterPos?: number;
  private lastMasterMoveAt = 0;
  /** The proactive detector only arms once a healthy buffer has been seen. */
  private sawHealthyCache = false;
  private slaveParked = false;
  private stallCount = 0;
  /** When to actually resume, once the master's stall has been paid back. */
  private unparkAt?: number;
  private duration?: number;

  constructor(private o: SessionOptions) {
    this.offset = (o.offsetMs ?? 0) / 1000;
    this.controller = new SyncController(o.config ?? DEFAULTS);
    if (o.logPath) {
      mkdirSync(o.logPath.replace(/\/[^/]*$/, ''), { recursive: true });
      this.log = createWriteStream(o.logPath, { flags: 'a' });
      this.log.write(
        't,master_pos,slave_pos,error_ms,offset_ms,master_rate,slave_rate,' +
        'standing_rate,commanded_rate,master_rms,slave_rms,' +
        'master_reported_rate,slave_reported_rate,cache_pct,net_mbps,parked,action,reason\n',
      );
    }
  }

  get offsetMs(): number { return this.offset * 1000; }
  get summary(): TickSummary | undefined { return this.lastSummary; }

  setOffsetMs(ms: number): void { this.offset = ms / 1000; }
  nudgeOffsetMs(delta: number): void { this.offset += delta / 1000; }

  /** Poll one player, timestamping either side so the reply can be de-latencied. */
  private async sample(player: Player, est: Estimator): Promise<PlayerSample | null> {
    const t0 = now();
    try {
      const st = await player.getState();
      const t1 = now();
      // Assume symmetric RTT: the position was true about halfway through.
      if (st.ready && Number.isFinite(st.pos)) est.add({ wall: (t0 + t1) / 2, pos: st.pos });
      return {
        playing: st.playing, ready: st.ready, rate: st.rate, pos: st.pos,
        cachePercent: st.cachePercent, duration: st.duration, rtt: t1 - t0,
      };
    } catch {
      return null;
    }
  }

  get stopReason(): string | undefined { return this.endReason; }
  get stalls(): number { return this.stallCount; }
  /** Media length, once the master has reported it. */
  get durationSec(): number | undefined { return this.duration; }

  /**
   * Move both players to the same point. Distinct from the controller's
   * corrective seeks, which only ever touch the slave -- this is the user
   * scrubbing, so the master leads and the slave is placed at the calibrated
   * offset from it.
   */
  async seekBoth(target: number): Promise<void> {
    const t = clampSeekTarget(target, this.duration);
    this.holdUntil = now() + 2.5;
    await Promise.allSettled([
      this.o.master.seek(t),
      this.o.slave.seek(clampSeekTarget(t + this.offset, this.duration)),
    ]);
    this.masterEst.reset();
    this.slaveEst.reset();
    this.controller.reset();
    this.lastMasterPos = undefined;
    this.lastMasterMoveAt = 0;
    // Seeking makes the master's position jump; it must not read as a stall.
    this.holdUntil = now() + 2.5;
  }

  /**
   * Is the master's picture stopped, or about to be?
   *
   * Two signals. The buffer level sees it coming; a frozen position only sees it
   * after the fact, and cannot react faster than Kodi's ~205ms reporting quantum
   * allows -- two identical readings are normal and prove nothing, so the
   * threshold has to sit comfortably above it.
   */
  private assessMaster(m: PlayerSample | null, tick: number): { stalled: boolean; reason: string } {
    if (!m || !m.ready || !m.playing) return { stalled: false, reason: '' };

    if (m.cachePercent !== undefined) {
      if (m.cachePercent > 50) this.sawHealthyCache = true;
      // Ignore a low buffer during the initial fill -- only arm once it has been
      // healthy at least once, otherwise every start looks like a stall.
      if (this.sawHealthyCache && m.cachePercent <= (this.o.lowCachePercent ?? 3)) {
        return { stalled: true, reason: `buffer ${m.cachePercent.toFixed(0)}%` };
      }
    }

    const frozenFor = tick - this.lastMasterMoveAt;
    if (this.lastMasterMoveAt > 0 && frozenFor > (this.o.stallAfter ?? 0.45)) {
      return { stalled: true, reason: `frozen ${frozenFor.toFixed(1)}s` };
    }
    return { stalled: false, reason: '' };
  }

  /**
   * Mirror a master stall onto the slave instead of letting it run on.
   *
   * Without this the slave keeps playing through the master's hiccup, ends up
   * ahead by the whole stall duration, and gets yanked back with a seek -- a
   * visible jump on the second screen caused by a problem on the first. Pausing
   * costs the slave the same time the master lost, so the offset survives and
   * the residual is only the detection delay, which the rate loop absorbs.
   */
  private async mirrorStall(
    stalled: boolean,
    m: PlayerSample | null,
    sl: PlayerSample | null,
    tick: number,
  ): Promise<void> {
    if (!this.intendedPlaying || this.o.mirrorStalls === false) return;
    if (m && !m.playing) return;

    if (stalled) {
      this.unparkAt = undefined; // a fresh stall cancels any pending resume
      if (!this.slaveParked) {
        this.slaveParked = true;
        this.stallCount++;
        await this.o.slave.pause().catch(() => {});
      }
      return;
    }

    if (!this.slaveParked) return;

    // The master is moving again, but resuming now would leave the slave ahead:
    // it kept playing for however long detection took. Pay that back by staying
    // parked for exactly the surplus, rather than resuming and seeking it off.
    if (this.unparkAt === undefined) {
      const ahead = m && sl && Number.isFinite(m.pos) && Number.isFinite(sl.pos)
        ? sl.pos - (m.pos + this.offset)
        : 0;
      this.unparkAt = tick + Math.min(3, Math.max(0, ahead));
    }
    if (tick < this.unparkAt) return;

    this.slaveParked = false;
    this.unparkAt = undefined;
    await this.o.slave.play().catch(() => {});
    this.slaveEst.reset();
    this.controller.reset();
    this.holdUntil = now() + 1;
  }

  async pauseBoth(): Promise<void> {
    this.intendedPlaying = false;
    this.masterExternallyPaused = false;
    this.holdUntil = now() + 1;
    await Promise.allSettled([this.o.master.pause(), this.o.slave.pause()]);
  }

  async playBoth(): Promise<void> {
    this.intendedPlaying = true;
    this.masterExternallyPaused = false;
    this.masterIdleSince = 0;
    this.slaveParked = false;
    this.unparkAt = undefined;
    this.lastMasterPos = undefined;
    this.lastMasterMoveAt = 0;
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
    await this.o.slave.seek(clampSeekTarget(m.posAt(now()) + this.offset, this.duration));
    this.slaveEst.reset();
    this.controller.reset();
    this.holdUntil = now() + 1.5;
  }

  private async apply(action: Action): Promise<void> {
    if (action.type === 'rate') {
      await this.o.slave.setRate(action.value).catch(() => {});
    } else if (action.type === 'seek') {
      await this.o.slave.seek(clampSeekTarget(action.to, this.duration)).catch(() => {});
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

      // Track raw movement, not the fitted rate: the fit lags by half its window,
      // which is far too slow to notice a stall.
      if (m && Number.isFinite(m.pos)) {
        if (this.lastMasterPos === undefined || Math.abs(m.pos - this.lastMasterPos) > 1e-3) {
          this.lastMasterPos = m.pos;
          this.lastMasterMoveAt = tick;
        }
      }
      if (m?.duration && m.duration > 0) this.duration = m.duration;

      const transport = masterTransportAction(
        this.intendedPlaying,
        this.masterExternallyPaused,
        m,
      );
      if (transport === 'pause-slave') {
        this.masterExternallyPaused = true;
        this.slaveParked = false;
        this.unparkAt = undefined;
        await this.o.slave.pause().catch(() => {});
      } else if (transport === 'resume-slave') {
        this.masterExternallyPaused = false;
        if (Number.isFinite(m?.pos)) {
          await this.o.slave.seek(clampSeekTarget(m!.pos + this.offset, this.duration)).catch(() => {});
        }
        await this.o.slave.play().catch(() => {});
        this.masterEst.reset();
        this.slaveEst.reset();
        this.controller.reset();
        this.lastMasterPos = m?.pos;
        this.lastMasterMoveAt = tick;
        this.holdUntil = now() + 1.5;
      }

      const stall = this.assessMaster(m, tick);
      await this.mirrorStall(stall.stalled, m, s, tick);

      // End of media, or someone stopped playback on the device. Without this
      // the master's position resets to 0 while the slave plays on, and the
      // controller faithfully reports a growing multi-second "error".
      if (transport === 'stop-candidate') {
        if (this.masterIdleSince === 0) this.masterIdleSince = tick;
        else if (tick - this.masterIdleSince > 2) {
          this.endReason = 'master stopped (end of media, or stopped on the device)';
          this.running = false;
          break;
        }
      } else {
        this.masterIdleSince = 0;
      }

      const mf = this.masterEst.fit();
      const sf = this.slaveEst.fit();
      let action: Action = { type: 'none', reason: 'warming up' };

      if (this.masterExternallyPaused) {
        action = { type: 'none', reason: 'paused on Kodi' };
      } else if (this.slaveParked) {
        action = { type: 'none', reason: `master stalled -- ${stall.reason}` };
      } else if (mf && sf && m && s) {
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
        cachePercent: m?.cachePercent,
        throughputMbps: this.o.throughputBps ? this.o.throughputBps() / 1e6 : undefined,
        parked: this.slaveParked,
        masterRttMs: m ? m.rtt * 1000 : undefined,
        slaveRttMs: s ? s.rtt * 1000 : undefined,
        durationSec: this.duration,
        stalls: this.stallCount,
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
            m?.cachePercent?.toFixed(0) ?? '',
            summary.throughputMbps?.toFixed(2) ?? '',
            this.slaveParked ? '1' : '0',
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
    const state = s.parked ? 'STALL ' : s.paused ? 'PAUSED' : 'play  ';
    const buf = s.cachePercent !== undefined ? `buf ${s.cachePercent.toFixed(0).padStart(3)}%  ` : '';
    const net = s.throughputMbps !== undefined ? `${s.throughputMbps.toFixed(1).padStart(5)}Mbps  ` : '';
    return (
      `${state}  ${fmtTime(s.masterPos)}  ${bar} ${err >= 0 ? '+' : ''}${err.toFixed(0).padStart(4)}ms  ` +
      `offset ${s.offsetMs >= 0 ? '+' : ''}${s.offsetMs.toFixed(0)}ms  ` +
      `rate ${s.commandedRate.toFixed(4)}  ${buf}${net}` +
      `${s.action.type !== 'none' ? s.action.type.toUpperCase() : s.action.reason}`
    );
  }
}

/** Little ASCII drift meter: |...<o>...| centred on zero, +/-200ms full scale. */
export function driftBar(errMs: number, width = 21, fullScale = 200): string {
  const mid = Math.floor(width / 2);
  const clamped = Math.max(-fullScale, Math.min(fullScale, errMs));
  const pos = Math.round(mid + (clamped / fullScale) * mid);
  const cells: string[] = Array.from({ length: width }, (_, i) => (i === mid ? '|' : '.'));
  cells[Math.max(0, Math.min(width - 1, pos))] = Math.abs(errMs) <= 25 ? 'o' : 'O';
  return `[${cells.join('')}]`;
}
