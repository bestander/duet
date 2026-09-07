export interface PlayerState {
  /** Playback position in seconds. */
  pos: number;
  playing: boolean;
  /** Commanded playback rate. 1 = normal. */
  rate: number;
  /** False while the player has not yet produced a usable position. */
  ready: boolean;
  /** Read-ahead buffer level, 0-100, where the player reports one. */
  cachePercent?: number;
  /** Total media length in seconds, where the player knows it. */
  duration?: number;
}

export interface Player {
  readonly name: string;
  /** Whether setRate() does anything. Kodi: no. mpv: yes. */
  readonly supportsRate: boolean;

  play(): Promise<void>;
  pause(): Promise<void>;
  /** Absolute seek, seconds. Should be frame-exact where the player allows it. */
  seek(sec: number): Promise<void>;
  setRate(rate: number): Promise<void>;
  getState(): Promise<PlayerState>;
  close(): Promise<void>;
}

/** Player-specific health counters, for diagnosing bad playback. */
export interface Diagnostics {
  [key: string]: number | string | undefined;
}

export class NotSupported extends Error {}
