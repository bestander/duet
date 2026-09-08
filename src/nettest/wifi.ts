import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface WifiInfo {
  interface: string;
  ssid: string;
  channel: string;
  band: '5GHz' | '2.4GHz' | 'unknown';
  widthMHz?: number;
  phyMode?: string;
  txRateMbps?: number;
  signalNoise?: string;
  is5GHz: boolean;
}

interface RawWifiJson {
  SPAirPortDataType?: Array<{
    spairport_airport_interfaces?: Array<{
      _name?: string;
      spairport_current_network_information?: {
        _name?: string;
        spairport_network_channel?: string;
        spairport_network_phymode?: string;
        spairport_network_rate?: number;
        spairport_signal_noise?: string;
      };
    }>;
  }>;
}

/** Parse "153 (5GHz, 80MHz)" into band and width. */
export function parseChannel(channel: string): { band: WifiInfo['band']; widthMHz?: number } {
  const is5 = /5\s*GHz/i.test(channel);
  const is24 = /2\s*GHz/i.test(channel) || /2\.4\s*GHz/i.test(channel);
  const width = /(\d+)\s*MHz/.exec(channel);
  if (is5) return { band: '5GHz', widthMHz: width ? Number(width[1]) : undefined };
  if (is24) return { band: '2.4GHz', widthMHz: width ? Number(width[1]) : undefined };
  const ch = Number(/^\s*(\d+)/.exec(channel)?.[1]);
  if (ch >= 1 && ch <= 14) return { band: '2.4GHz', widthMHz: width ? Number(width[1]) : undefined };
  if (ch >= 36) return { band: '5GHz', widthMHz: width ? Number(width[1]) : undefined };
  return { band: 'unknown', widthMHz: width ? Number(width[1]) : undefined };
}

export function parseWifiJson(raw: RawWifiJson): WifiInfo | null {
  for (const block of raw.SPAirPortDataType ?? []) {
    for (const iface of block.spairport_airport_interfaces ?? []) {
      const cur = iface.spairport_current_network_information;
      if (!cur?._name || !cur.spairport_network_channel) continue;
      const { band, widthMHz } = parseChannel(cur.spairport_network_channel);
      return {
        interface: iface._name ?? 'en0',
        ssid: cur._name,
        channel: cur.spairport_network_channel,
        band,
        widthMHz,
        phyMode: cur.spairport_network_phymode,
        txRateMbps: cur.spairport_network_rate,
        signalNoise: cur.spairport_signal_noise,
        is5GHz: band === '5GHz',
      };
    }
  }
  return null;
}

export async function readWifi(): Promise<WifiInfo | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await run('system_profiler', ['SPAirPortDataType', '-json'], { maxBuffer: 8 << 20 });
    return parseWifiJson(JSON.parse(stdout) as RawWifiJson);
  } catch {
    return null;
  }
}

export function formatWifi(w: WifiInfo | null): { ok: boolean; line: string; hint?: string } {
  if (!w) {
    return { ok: false, line: 'Mac wifi     ✗  could not read (macOS only)', hint: 'Connect to wifi and retry.' };
  }
  const bandOk = w.is5GHz;
  const mark = bandOk ? '✓' : '✗';
  const rate = w.txRateMbps !== undefined ? `${w.txRateMbps} Mbps tx` : 'tx rate unknown';
  const width = w.widthMHz ? `${w.widthMHz}MHz` : '';
  const line =
    `Mac wifi     ${mark}  ${w.band}  ch ${w.channel}  ${width}  ${rate}  ${w.ssid}`;
  const hint = bandOk
    ? undefined
    : '5 GHz is required for dual-screen playback — switch AP band or move to 5 GHz SSID.';
  return { ok: bandOk, line, hint };
}
