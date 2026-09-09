import { spawn, type ChildProcess } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep } from '../clock.js';
import { onShutdown } from '../shutdown.js';
import type { Diagnostics, Player, PlayerState } from './types.js';

export interface MpvOptions {
  /** Local file path or URL. Local paths avoid a needless network hop. */
  source: string;
  /** Display index for fullscreen. 0 = built-in, 1 = the AirPlay'd ASUS. */
  screen?: number;
  startAt?: number;
  /** The slave is muted: two audio sources at 20ms offset comb-filter badly. */
  audio?: boolean;
  fullscreen?: boolean;
  binary?: string;
  /** Extra mpv flags, e.g. window geometry for the self-test. */
  extraArgs?: string[];
  /** Window title, so two instances are tellable apart on screen. */
  title?: string;
  /** Override the frame-timing mode. See the note on --video-sync below. */
  videoSync?: string;
  /** Scale output to this height (width follows aspect ratio). */
  scaleHeight?: number;
  /** mpv --aid */
  audioId?: number;
  /** mpv --sid, or 'no' to disable. */
  subtitleId?: number | 'no';
}

export function fullscreenTransition(
  fullscreen: boolean | undefined,
): readonly boolean[] {
  return fullscreen === false ? [] : [false, true];
}

export function displayArgs(
  options: Pick<MpvOptions, 'screen' | 'fullscreen'>,
): string[] {
  const args: string[] = [];
  if (options.screen !== undefined) args.push(`--screen=${options.screen}`);
  if (options.fullscreen !== false) {
    if (options.screen !== undefined) args.push(`--fs-screen=${options.screen}`);
    args.push('--macos-geometry-calculation=whole');
    // Native macOS fullscreen on AirPlay often tiles to half the panel.
    // Borderless covering fullscreen still fills the display.
    args.push('--no-native-fs', '--fullscreen=yes');
  }
  return args;
}

export function videoFilterArgs(
  options: Pick<MpvOptions, 'scaleHeight'>,
): string[] {
  if (options.scaleHeight && options.scaleHeight > 0) {
    return [`--vf=scale=-2:${options.scaleHeight}:force_original_aspect_ratio=decrease`];
  }
  return [];
}

export function trackArgs(
  options: Pick<MpvOptions, 'audioId' | 'subtitleId'>,
): string[] {
  const args: string[] = [];
  if (options.audioId !== undefined) args.push(`--aid=${options.audioId}`);
  if (options.subtitleId === 'no') args.push('--sid=no');
  else if (options.subtitleId !== undefined) args.push(`--sid=${options.subtitleId}`);
  return args;
}

/**
 * The slave player.
 *
 * mpv earns this role over VLC because it reports the displayed frame's PTS
 * (not whole seconds), seeks frame-exact rather than to the nearest keyframe,
 * and accepts an arbitrary float `speed`. All fine sync correction happens
 * here; the master is never touched after start.
 */
export function absoluteSeekSeconds(sec: number): number {
  return Math.max(0, sec);
}

export class MpvPlayer implements Player {
  readonly name = 'mpv';
  readonly supportsRate = true;

  private proc?: ChildProcess;
  private sock?: Socket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buf = '';
  private sockPath: string;
  private commandedRate = 1;
  private closed = false;
  private unregister?: () => void;

  constructor(private opts: MpvOptions) {
    this.sockPath = join(tmpdir(), `duet-mpv-${process.pid}-${Date.now()}.sock`);
  }

  async start(): Promise<void> {
    const o = this.opts;
    const args = [
      `--input-ipc-server=${this.sockPath}`,
      '--idle=no',
      '--force-window=yes',
      '--keep-open=yes',
      '--pause=yes',
      `--start=${o.startAt ?? 0}`,
      '--hwdec=videotoolbox',
      // NOT display-resample. That mode slaves playback to the display's
      // refresh clock and ignores `speed` outright -- measured 1.0009 actual
      // for both 1.008 and 0.992 commanded, i.e. the rate control this whole
      // design depends on silently does nothing. mpv's default tracks
      // commanded speed to within 0.1 ms/s.
      `--video-sync=${o.videoSync ?? 'audio'}`,
      '--osc=no',
      '--no-osd-bar',
      '--no-input-default-bindings',
      '--no-terminal',
    ];
    if (o.audio === false || o.audio === undefined) args.push('--no-audio');
    if (o.title) args.push(`--title=${o.title}`);
    args.push(...videoFilterArgs(o));
    args.push(...trackArgs(o));
    if (o.extraArgs) args.push(...o.extraArgs);
    args.push(...displayArgs(o));
    args.push('--', o.source);

    this.proc = spawn(o.binary ?? 'mpv', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    // An orphaned mpv keeps a fullscreen window over the user's screen.
    this.unregister = onShutdown(() => { this.proc?.kill('SIGKILL'); });
    let stderr = '';
    this.proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
    this.proc.on('exit', (code) => {
      if (!this.closed && code !== 0) {
        console.error(`\n[mpv] exited with code ${code}${stderr ? `:\n${stderr.trim()}` : ''}`);
      }
      this.failAllPending(new Error('mpv exited'));
    });
    this.proc.on('error', (e) => {
      this.failAllPending(new Error(`failed to launch mpv: ${e.message} -- is it installed? (brew install mpv)`));
    });

    await this.connectSocket();
    await this.waitForVideoOutput();
    for (const fullscreen of fullscreenTransition(o.fullscreen)) {
      await this.setFullscreen(fullscreen);
      if (!fullscreen) await sleep(0.4);
    }
  }

  private async waitForVideoOutput(): Promise<void> {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const w = await this.get_('osd-width').catch(() => 0);
      if (typeof w === 'number' && w > 0) return;
      await sleep(0.1);
    }
  }

  private async connectSocket(): Promise<void> {
    // mpv creates the socket a beat after launch; retry rather than racing it.
    const deadline = Date.now() + 8000;
    let lastErr: Error | undefined;
    while (Date.now() < deadline) {
      if (this.proc?.exitCode !== null && this.proc?.exitCode !== undefined) {
        throw new Error(`mpv exited before the IPC socket appeared (code ${this.proc.exitCode})`);
      }
      try {
        this.sock = await new Promise<Socket>((resolve, reject) => {
          const s = connect(this.sockPath);
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
        this.sock.on('data', (d: Buffer) => this.onData(d));
        this.sock.on('error', () => {});
        this.sock.on('close', () => this.failAllPending(new Error('mpv IPC closed')));
        return;
      } catch (e) {
        lastErr = e as Error;
        await sleep(0.15);
      }
    }
    throw new Error(`could not connect to mpv IPC: ${lastErr?.message ?? 'timeout'}`);
  }

  private onData(chunk: Buffer): void {
    this.buf += chunk.toString('utf8');
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: { request_id?: number; error?: string; data?: unknown; event?: string };
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event !== undefined) continue; // async events -- unused in M1
      const id = msg.request_id;
      if (id === undefined) continue;
      const waiter = this.pending.get(id);
      if (!waiter) continue;
      this.pending.delete(id);
      if (msg.error && msg.error !== 'success') waiter.reject(new Error(`mpv: ${msg.error}`));
      else waiter.resolve(msg.data);
    }
  }

  private failAllPending(err: Error): void {
    for (const [, w] of this.pending) w.reject(err);
    this.pending.clear();
  }

  private command(cmd: unknown[]): Promise<unknown> {
    const sock = this.sock;
    if (!sock || sock.destroyed) return Promise.reject(new Error('mpv IPC not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      sock.write(JSON.stringify({ command: cmd, request_id: id }) + '\n', (e) => {
        if (e) { this.pending.delete(id); reject(e); }
      });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`mpv command timed out: ${JSON.stringify(cmd)}`));
      }, 3000);
    });
  }

  private get_(prop: string): Promise<unknown> { return this.command(['get_property', prop]); }
  private set_(prop: string, value: unknown): Promise<unknown> { return this.command(['set_property', prop, value]); }

  async play(): Promise<void> { await this.set_('pause', false); }
  async pause(): Promise<void> { await this.set_('pause', true); }

  /** Re-assert fullscreen on the configured display (macOS sometimes opens windowed). */
  async setFullscreen(on = true): Promise<void> {
    await this.set_('macos-geometry-calculation', 'whole').catch(() => {});
    await this.set_('native-fs', false).catch(() => {});
    if (this.opts.screen !== undefined) {
      await this.set_('fs-screen', this.opts.screen).catch(() => {});
    }
    if (on) {
      await this.set_('fullscreen', false);
      await sleep(0.4);
    }
    await this.set_('fullscreen', on);
  }

  async seek(sec: number): Promise<void> {
    // absolute+exact: decode to the precise frame rather than the nearest keyframe.
    await this.command(['seek', absoluteSeekSeconds(sec), 'absolute+exact']);
  }

  async osd(text: string, ms = 6000): Promise<void> {
    try {
      await this.set_('osd-font-size', 72);
      await this.command(['show-text', text, ms]);
    } catch { /* osd is diagnostic, never fatal */ }
  }

  async setRate(rate: number): Promise<void> {
    this.commandedRate = rate;
    await this.set_('speed', rate);
  }

  async getState(): Promise<PlayerState> {
    const [posRaw, pausedRaw, speedRaw, durRaw] = await Promise.all([
      this.get_('time-pos').catch(() => null),
      this.get_('pause').catch(() => true),
      this.get_('speed').catch(() => this.commandedRate),
      this.get_('duration').catch(() => null),
    ]);
    const pos = typeof posRaw === 'number' ? posRaw : NaN;
    const rate = typeof speedRaw === 'number' ? speedRaw : this.commandedRate;
    return {
      pos,
      playing: pausedRaw === false,
      rate,
      ready: Number.isFinite(pos),
      duration: typeof durRaw === 'number' ? durRaw : undefined,
    };
  }

  /**
   * Frame health, which separates three different faults that all look like
   * "skipping" to the eye:
   *   frame-drop-count       -- decoder cannot keep up
   *   vo-delayed-frame-count -- frames missed their vsync deadline, i.e. the
   *                             output path (here, the AirPlay encoder) stalled
   *   neither, at 23.976 on a 60Hz display -- inherent 3:2 pulldown judder,
   *                             which no setting removes
   */
  async getDiagnostics(): Promise<Diagnostics> {
    const props = [
      'frame-drop-count',
      'vo-delayed-frame-count',
      'display-fps',
      'estimated-vf-fps',
      'container-fps',
      'width',
      'height',
    ];
    const values = await Promise.all(props.map((p) => this.get_(p).catch(() => undefined)));
    const out: Diagnostics = {};
    props.forEach((p, i) => {
      const v = values[i];
      if (typeof v === 'number' || typeof v === 'string') out[p] = v;
    });
    return out;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unregister?.();
    try { await this.command(['quit']); } catch { /* already gone */ }
    this.sock?.destroy();
    if (this.proc && this.proc.exitCode === null) {
      await sleep(0.2);
      if (this.proc.exitCode === null) this.proc.kill('SIGTERM');
    }
    try { unlinkSync(this.sockPath); } catch { /* fine */ }
  }
}
