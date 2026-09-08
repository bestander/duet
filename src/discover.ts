import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { lanIp } from './net.js';
import { onShutdown } from './shutdown.js';

/**
 * Thin wrapper over macOS `dns-sd`. Bonjour is how the projector is actually
 * found: its IP is DHCP-assigned and its MAC is randomised, so an address
 * written down once will eventually be wrong.
 */
function dnssd(args: string[], seconds: number): Promise<string[]> {
  return new Promise((resolve) => {
    const p = spawn('dns-sd', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const unregister = onShutdown(() => { p.kill('SIGKILL'); });
    let out = '';
    p.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    p.on('error', () => resolve([]));
    setTimeout(() => {
      unregister();
      p.kill('SIGTERM');
      resolve(out.split('\n').map((l) => l.trimEnd()).filter(Boolean));
    }, seconds * 1000);
  });
}

export interface Service {
  name: string;
  host?: string;
  port?: number;
  txt: Record<string, string>;
  ip?: string;
}

export async function browse(type: string, seconds = 4): Promise<string[]> {
  const lines = await dnssd(['-B', type, 'local'], seconds);
  const names = new Set<string>();
  for (const line of lines) {
    // "<ts>  Add  <flags>  <if>  local.  <type>.  <instance name>"
    const i = line.indexOf(`${type}.`);
    if (i < 0 || !/\bAdd\b/.test(line)) continue;
    const name = line.slice(i + type.length + 1).trim();
    if (name) names.add(name);
  }
  return [...names];
}

export async function resolve(name: string, type: string, seconds = 4): Promise<Service> {
  // dns-sd wants the instance name escaped the same way it printed it.
  const lines = await dnssd(['-L', name, type, 'local'], seconds);
  const svc: Service = { name, txt: {} };
  for (const line of lines) {
    const m = /can be reached at ([^\s:]+):(\d+)/.exec(line);
    if (m) {
      svc.host = m[1]!.replace(/\.$/, '');
      svc.port = Number(m[2]);
      continue;
    }
    // TXT record line: space-separated key=value pairs.
    if (/\b\w+=/.test(line) && !line.includes('can be reached')) {
      for (const kv of line.trim().split(/\s+(?=[A-Za-z_][\w-]*=)/)) {
        const eq = kv.indexOf('=');
        if (eq > 0) svc.txt[kv.slice(0, eq).trim()] = kv.slice(eq + 1).replace(/\\ /g, ' ').trim();
      }
    }
  }
  if (svc.host) svc.ip = await resolveIp(svc.host, seconds);
  return svc;
}

export async function resolveIp(host: string, seconds = 4): Promise<string | undefined> {
  const lines = await dnssd(['-G', 'v4', host], seconds);
  for (const line of lines) {
    const m = /\s(\d{1,3}(?:\.\d{1,3}){3})\s/.exec(line);
    if (m && !line.includes('...STARTING...')) return m[1];
  }
  return undefined;
}

/**
 * Plain TCP connect test -- ICMP is unreliable on Android TV, ports are not.
 *
 * Closes with FIN rather than RST. Slamming a connection shut the instant it
 * opens is rude, and some media servers (Kodi's JSON-RPC listener among them)
 * have a history of handling an abrupt peer reset badly. A scan should not be
 * capable of destabilising the thing it is scanning.
 */
export function probePort(ip: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: ip, port, timeout: timeoutMs });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    sock.once('connect', () => {
      done(true);
      sock.end(); // graceful FIN
      // Only force it down if the peer will not complete the close.
      const t = setTimeout(() => sock.destroy(), 500);
      sock.once('close', () => clearTimeout(t));
    });
    sock.once('timeout', () => { done(false); sock.destroy(); });
    sock.once('error', () => { done(false); sock.destroy(); });
  });
}

/** Ports that identify what a device is willing to do for us. */
export const SIGNATURE_PORTS = {
  cast: 8009,
  airplayHttp: 7000,
  airplayVideo: 7100,
  kodiHttp: 8080,
} as const;

/**
 * Ports that are safe to sweep while macOS Screen Mirroring is connected.
 * Probing AirPlay 7000/7100 on a live receiver resets the extended display.
 */
export const KODI_DISCOVERY_PORTS = [SIGNATURE_PORTS.kodiHttp];

export interface Host {
  ip: string;
  ports: Set<number>;
  /** Bonjour instance name, when mDNS was willing to say. */
  name?: string;
  model?: string;
  friendly?: string;
}

export type Role = 'projector' | 'airplay-receiver' | 'kodi' | 'unknown';

export function classify(h: Host): Role {
  if (h.model === 'D2333' || (h.name ?? '').startsWith('D2333-')) return 'projector';
  if (h.ports.has(SIGNATURE_PORTS.airplayVideo) || h.ports.has(SIGNATURE_PORTS.airplayHttp)) return 'airplay-receiver';
  if (h.ports.has(SIGNATURE_PORTS.kodiHttp)) return 'kodi';
  if (h.ports.has(SIGNATURE_PORTS.cast)) return 'projector';
  return 'unknown';
}

/**
 * Sweep the local /24 for the ports we care about.
 *
 * mDNS alone is not dependable here: responses are bursty, so a device can be
 * missing from one browse and present in the next, and some receivers (the
 * EZCast module in the ASUS, for one) never advertise the service they are
 * actually running. A direct connect is slower but it does not lie.
 *
 * Default includes AirPlay ports — do not use that default while Screen
 * Mirroring is connected; those probes reset the extended display. Kodi
 * lookup uses KODI_DISCOVERY_PORTS instead.
 */
export async function scanSubnet(
  ports: number[] = Object.values(SIGNATURE_PORTS),
  opts: { concurrency?: number; timeoutMs?: number; base?: string } = {},
): Promise<Map<string, Set<number>>> {
  const me = opts.base ?? lanIp();
  const prefix = me.split('.').slice(0, 3).join('.');
  const jobs: Array<[string, number]> = [];
  for (let i = 1; i < 255; i++) {
    const ip = `${prefix}.${i}`;
    if (ip === me) continue;
    for (const p of ports) jobs.push([ip, p]);
  }

  const found = new Map<string, Set<number>>();
  const concurrency = opts.concurrency ?? 128;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const job = jobs[i];
      if (!job) return;
      const [ip, port] = job;
      if (await probePort(ip, port, opts.timeoutMs ?? 700)) {
        let set = found.get(ip);
        if (!set) { set = new Set(); found.set(ip, set); }
        set.add(port);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return found;
}
