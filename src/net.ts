import { networkInterfaces } from 'node:os';

/**
 * Best-guess LAN IPv4 for this machine. The projector needs a concrete address
 * to pull bytes from -- it cannot resolve .local reliably on all Android TV
 * builds, so we hand it a literal IP.
 */
export function lanIp(preferred?: string): string {
  if (preferred) return preferred;
  const ifaces = networkInterfaces();
  // Prefer the usual wifi interface on macOS, then anything non-internal.
  const order = ['en0', 'en1', 'en2'];
  const candidates: string[] = [];
  for (const name of [...order, ...Object.keys(ifaces)]) {
    for (const addr of ifaces[name] ?? []) {
      if (addr.family === 'IPv4' && !addr.internal && !candidates.includes(addr.address)) {
        candidates.push(addr.address);
      }
    }
  }
  const ip = candidates[0];
  if (!ip) throw new Error('No non-internal IPv4 address found -- are you on wifi?');
  return ip;
}
