import type { Player, PlayerState } from './types.js';
import { sleep } from '../clock.js';
import { onShutdown } from '../shutdown.js';

export interface KodiOptions {
  host: string;
  port?: number;
  username?: string;
  password?: string;
}

interface KodiTime { hours: number; minutes: number; seconds: number; milliseconds: number }

/** Turn Node's opaque "fetch failed" into something that names the actual fault. */
export function explainNetworkError(e: unknown): string {
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const code = cause?.code;
  switch (code) {
    case 'ECONNREFUSED':
      return 'connection refused -- nothing is listening on that port. Is Kodi ' +
        'running in the foreground, and is Settings > Services > Control > ' +
        '"Allow remote control via HTTP" enabled? (Raise the settings level to ' +
        'Standard or higher to see it.)';
    case 'EHOSTUNREACH':
      return 'host unreachable -- wrong address, or the two devices are on ' +
        'different networks. Try `duet discover`.';
    case 'ENOTFOUND':
      return 'name does not resolve. Try the numeric IP, or `duet discover`.';
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'timed out -- the host did not answer. Often wifi client isolation ' +
        'on the router, or the device is asleep.';
    default:
      break;
  }
  if (e instanceof Error && e.name === 'TimeoutError') return 'request timed out';
  return cause?.message ?? (e instanceof Error ? e.message : String(e));
}

const toSec = (t: KodiTime): number =>
  t.hours * 3600 + t.minutes * 60 + t.seconds + t.milliseconds / 1000;

function toKodiTime(sec: number): KodiTime {
  const clamped = Math.max(0, sec);
  const whole = Math.floor(clamped);
  return {
    hours: Math.floor(whole / 3600),
    minutes: Math.floor((whole % 3600) / 60),
    seconds: whole % 60,
    milliseconds: Math.round((clamped - whole) * 1000),
  };
}

/**
 * The master player, running on the Nebula Mars 3.
 *
 * Kodi is used rather than the Chromecast default receiver because the latter
 * cannot play Matroska at all, and rather than VLC-for-Android because Kodi
 * exposes a real documented control API with millisecond position resolution.
 *
 * Note it has no usable fine rate control (Player.SetSpeed takes integers,
 * SetTempo moves in 0.1 steps), which is exactly why the master free-runs and
 * the slave absorbs every correction.
 */
export class KodiPlayer implements Player {
  readonly name = 'kodi';
  readonly supportsRate = false;

  private endpoint: string;
  private auth?: string;
  private nextId = 1;
  private playerId: number | null = null;
  /** Whether this Kodi reports cachepercentage. Probed once, then remembered. */
  private cacheSupported: boolean | undefined = undefined;
  private unregister?: () => void;

  constructor(opts: KodiOptions) {
    this.endpoint = `http://${opts.host}:${opts.port ?? 8080}/jsonrpc`;
    if (opts.username) {
      this.auth = 'Basic ' + Buffer.from(`${opts.username}:${opts.password ?? ''}`).toString('base64');
    }
  }

  async rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 4000): Promise<T> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params: params ?? {} });
    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.auth ? { Authorization: this.auth } : {}),
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // Node collapses every transport failure into "fetch failed"; the useful
      // detail is one level down in `cause`.
      throw new Error(`${this.endpoint}: ${explainNetworkError(e)}`);
    }
    if (!res.ok) {
      if (res.status === 401) {
        throw new Error('Kodi rejected the request (401) -- set --kodi-user/--kodi-pass, or turn off auth in Kodi.');
      }
      throw new Error(`Kodi HTTP ${res.status} for ${method}`);
    }
    const json = (await res.json()) as { result?: T; error?: { message: string; code: number } };
    if (json.error) throw new Error(`Kodi ${method}: ${json.error.message} (${json.error.code})`);
    return json.result as T;
  }

  async ping(): Promise<string> {
    const r = await this.rpc<{ version: { major: number; minor: number } }>('Application.GetProperties', {
      properties: ['version', 'name'],
    });
    return `Kodi ${r.version.major}.${r.version.minor}`;
  }

  private async activePlayerId(): Promise<number | null> {
    const players = await this.rpc<Array<{ playerid: number; type: string }>>('Player.GetActivePlayers');
    const video = players.find((p) => p.type === 'video') ?? players[0];
    this.playerId = video?.playerid ?? null;
    return this.playerId;
  }

  /** Hand Kodi the URL and let it do the pulling. This is the whole "push" step. */
  async getAudioStreams(): Promise<Array<{ index: number; language: string; name: string }>> {
    const r = await this.rpc<{ audiostreams: Array<{ index: number; language: string; name: string }> }>(
      'Player.GetProperties',
      { playerid: await this.id(), properties: ['audiostreams'] },
    );
    return r.audiostreams ?? [];
  }

  async getSubtitleStreams(): Promise<Array<{ index: number; language: string; name: string }>> {
    const r = await this.rpc<{ subtitlestreams: Array<{ index: number; language: string; name: string }> }>(
      'Player.GetProperties',
      { playerid: await this.id(), properties: ['subtitlestreams'] },
    );
    return r.subtitlestreams ?? [];
  }

  async setAudioStream(index: number): Promise<void> {
    await this.rpc('Player.SetAudioStream', { playerid: await this.id(), stream: index });
  }

  async setSubtitleStream(index: number | 'off'): Promise<void> {
    const params = index === 'off'
      ? { playerid: await this.id(), subtitle: 'off' }
      : { playerid: await this.id(), subtitle: index, enable: true };
    await this.rpc('Player.SetSubtitle', params);
  }

  async open(url: string, startAt = 0): Promise<void> {
    await this.rpc('Player.Open', { item: { file: url } });
    // Kodi needs a moment to spin up a player before it will answer about it.
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if ((await this.activePlayerId()) !== null) {
        // Leaving the projector playing after the CLI dies is worse than useless.
        this.unregister ??= onShutdown(() => this.stop());
        if (startAt > 0) await this.seek(startAt);
        return;
      }
      await sleep(0.25);
    }
    throw new Error('Kodi opened the URL but never reported an active player -- can it reach the media server?');
  }

  private async id(): Promise<number> {
    if (this.playerId !== null) return this.playerId;
    const id = await this.activePlayerId();
    if (id === null) throw new Error('no active Kodi player');
    return id;
  }

  async play(): Promise<void> {
    await this.rpc('Player.PlayPause', { playerid: await this.id(), play: true });
  }

  async pause(): Promise<void> {
    await this.rpc('Player.PlayPause', { playerid: await this.id(), play: false });
  }

  async seek(sec: number): Promise<void> {
    await this.rpc('Player.Seek', { playerid: await this.id(), value: { time: toKodiTime(sec) } });
  }

  /** On-screen toast. Small, but survives when the picture is a flat colour. */
  async osd(text: string, ms = 6000): Promise<void> {
    try {
      await this.rpc('GUI.ShowNotification', {
        title: 'duet',
        message: text,
        displaytime: ms,
      });
    } catch { /* older Kodi builds omit this */ }
  }

  async setRate(): Promise<void> {
    // Deliberately a no-op: Kodi cannot do fine rate control, and the master
    // must free-run anyway. Throwing here would just make callers special-case it.
  }

  async getState(): Promise<PlayerState> {
    let id: number;
    try {
      id = await this.id();
    } catch {
      return { pos: NaN, playing: false, rate: 0, ready: false };
    }

    const props = ['time', 'speed', 'totaltime'];
    if (this.cacheSupported !== false) props.push('cachepercentage');

    try {
      const r = await this.rpc<{
        time: KodiTime; totaltime: KodiTime; speed: number; cachepercentage?: number;
      }>('Player.GetProperties', { playerid: id, properties: props });
      if (this.cacheSupported === undefined) {
        this.cacheSupported = typeof r.cachepercentage === 'number';
      }
      return {
        pos: toSec(r.time),
        playing: r.speed !== 0,
        rate: r.speed,
        ready: true,
        cachePercent: typeof r.cachepercentage === 'number' ? r.cachepercentage : undefined,
        duration: r.totaltime ? toSec(r.totaltime) : undefined,
      };
    } catch (e) {
      // Kodi rejects the whole request if any property is unknown, so an older
      // build would fail every poll. Find out once, then stop asking.
      if (this.cacheSupported === undefined) {
        this.cacheSupported = false;
        return this.getState();
      }
      // Playback ended or the player went away; force a re-lookup next poll.
      this.playerId = null;
      throw e;
    }
  }

  async stop(): Promise<void> {
    try { await this.rpc('Player.Stop', { playerid: await this.id() }); } catch { /* already stopped */ }
  }

  async close(): Promise<void> {
    this.unregister?.();
    this.unregister = undefined;
    await this.stop();
  }
}
