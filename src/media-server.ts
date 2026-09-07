import { createServer, type Server } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { lanIp } from './net.js';
import { onShutdown } from './shutdown.js';

const MIME: Record<string, string> = {
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.ts': 'video/mp2t',
};

export interface MediaServer {
  url: string;
  port: number;
  /** Total bytes pushed to clients since start. */
  bytesServed(): number;
  /** Recent throughput in bits/sec, over roughly the last 5 seconds. */
  throughputBps(): number;
  close(): Promise<void>;
}

/**
 * A deliberately dumb range-capable static file server.
 *
 * This is the "pull" half of the design: it serves bytes on demand and has no
 * idea what the projector is doing with them. Seeking happens entirely on the
 * client -- it reads the container index and asks for a different byte range.
 * No transcoding, no encoding, no per-client state.
 */
export function serveFile(path: string, opts: { port?: number; host?: string } = {}): Promise<MediaServer> {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`Not a file: ${path}`);
  const size = stat.size;
  const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';

  // Throughput accounting: when the projector stalls, the question is always
  // "is it not getting bytes, or not decoding them?" -- this answers the first half.
  let bytesServed = 0;
  const marks: Array<{ t: number; bytes: number }> = [];
  const mark = (): void => {
    const t = Date.now();
    marks.push({ t, bytes: bytesServed });
    while (marks.length > 1 && t - marks[0]!.t > 5000) marks.shift();
  };
  const count = (n: number): void => { bytesServed += n; };

  const server: Server = createServer((req, res) => {
    res.on('finish', mark);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    // Any path serves the one file; keeps the URL we hand to Kodi stable and
    // free of characters that would need escaping.
    const common = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `inline; filename="${basename(path).replace(/"/g, '')}"`,
    };

    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { ...common, 'Content-Length': String(size) });
      if (req.method === 'HEAD') return res.end();
      const full = createReadStream(path);
      full.on('data', (c) => count(c.length));
      full.pipe(res);
      return;
    }

    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const [, rawStart, rawEnd] = m;
    let start: number;
    let end: number;
    if (rawStart === '') {
      // Suffix range: "bytes=-500" means the last 500 bytes.
      const suffix = Number(rawEnd);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
        return;
      }
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(rawStart);
      end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }

    res.writeHead(206, {
      ...common,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
    });
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(path, { start, end });
    stream.on('data', (c) => count(c.length));
    stream.pipe(res);
    // A seek makes the client drop the connection mid-transfer. Expected, not an error.
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
  });

  const host = opts.host ?? '0.0.0.0';
  const port = opts.port ?? 8099;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = (server.address() as { port: number }).port;
      const close = (): Promise<void> =>
        new Promise<void>((res) => {
          server.closeAllConnections?.();
          server.close(() => res());
        });
      const unregister = onShutdown(close);
      resolve({
        url: `http://${lanIp()}:${actual}/media`,
        port: actual,
        bytesServed: () => bytesServed,
        throughputBps: () => {
          mark();
          const first = marks[0];
          const last = marks[marks.length - 1];
          if (!first || !last || last.t === first.t) return 0;
          return ((last.bytes - first.bytes) * 8) / ((last.t - first.t) / 1000);
        },
        close: async () => { unregister(); await close(); },
      });
    });
  });
}
