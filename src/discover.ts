import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';

/**
 * Thin wrapper over macOS `dns-sd`. Bonjour is how the projector is actually
 * found: its IP is DHCP-assigned and its MAC is randomised, so an address
 * written down once will eventually be wrong.
 */
function dnssd(args: string[], seconds: number): Promise<string[]> {
  return new Promise((resolve) => {
    const p = spawn('dns-sd', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    p.on('error', () => resolve([]));
    setTimeout(() => {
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

/** Plain TCP connect test -- ICMP is unreliable on Android TV, ports are not. */
export function probePort(ip: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: ip, port, timeout: timeoutMs });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}
