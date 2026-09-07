import { spawn, type ChildProcess } from 'node:child_process';
import { onShutdown } from './shutdown.js';

export interface AirPlaySecond {
  submits: number;
  encodes: number;
  /** Frames the encoder could not keep up with. */
  encDrops: number;
  /** Frames dropped because the encoder's queue backed up. */
  encQDrops: number;
  /** Frames dropped because the transport/receiver could not absorb them. */
  sinkDrops: number;
  bytes: number;
}

export interface AirPlayStats {
  seconds: AirPlaySecond[];
  totals: { submits: number; encodes: number; encDrops: number; encQDrops: number; sinkDrops: number };
  meanMbps: number;
  /** Drops confined to the opening seconds are macOS's start-up bitrate burst. */
  startupOnly: boolean;
}

/**
 * Read macOS's own AirPlay pipeline counters.
 *
 * mpv's frame counters stop at the compositor, so they cannot see anything the
 * mirroring path does. macOS logs it: FigVirtualDisplayProcessor emits a
 * per-second report separating encoder stalls (EncDrops/EncQDrops) from
 * transport back-pressure (SinkODrops, "dropped N frames due to sink
 * overflow"). That distinction is the whole diagnosis -- one means the Mac is
 * too slow, the other means the wireless link or the receiver is.
 */
export function captureAirPlayStats(seconds: number): { stop: () => Promise<AirPlayStats> } {
  // Match on the process, not the subsystem: the per-second pipeline report is
  // emitted by FigVirtualDisplayProcessor under com.apple.coremedia, while only
  // the "sink overflow" notices carry the com.apple.airplay subsystem. Filtering
  // on subsystem alone silently misses every statistic.
  const proc: ChildProcess = spawn('log', [
    'stream', '--style', 'compact',
    '--predicate',
    'process == "AirPlayXPCHelper" OR process == "replayd" OR subsystem CONTAINS[c] "airplay"',
  ], { stdio: ['ignore', 'pipe', 'ignore'] });

  const rows: AirPlaySecond[] = [];
  let buf = '';
  proc.stdout?.on('data', (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = /stats\/sec:\s*(.*)$/.exec(line);
      if (!m) continue;
      const v: Record<string, number> = {};
      for (const field of m[1]!.split('|')) {
        const kv = /^\s*(\w+)\s+(\d+)\s*$/.exec(field);
        if (kv) v[kv[1]!] = Number(kv[2]);
      }
      // Idle seconds report all zeros; they say nothing about playback.
      if ((v.Submits ?? 0) === 0) continue;
      rows.push({
        submits: v.Submits ?? 0,
        encodes: v.Encodes ?? 0,
        encDrops: v.EncDrops ?? 0,
        encQDrops: v.EncQDrops ?? 0,
        sinkDrops: v.SinkODrops ?? 0,
        bytes: v.Bytes ?? 0,
      });
    }
  });

  const timer = seconds > 0 ? setTimeout(() => proc.kill('SIGTERM'), seconds * 1000) : undefined;
  const unregister = onShutdown(() => { proc.kill('SIGTERM'); });

  return {
    stop: async (): Promise<AirPlayStats> => {
      if (timer) clearTimeout(timer);
      unregister();
      proc.kill('SIGTERM');
      await new Promise((r) => proc.once('exit', r));
      const totals = rows.reduce(
        (a, r) => ({
          submits: a.submits + r.submits,
          encodes: a.encodes + r.encodes,
          encDrops: a.encDrops + r.encDrops,
          encQDrops: a.encQDrops + r.encQDrops,
          sinkDrops: a.sinkDrops + r.sinkDrops,
        }),
        { submits: 0, encodes: 0, encDrops: 0, encQDrops: 0, sinkDrops: 0 },
      );
      const meanMbps = rows.length
        ? (rows.reduce((a, r) => a + r.bytes, 0) * 8) / rows.length / 1e6
        : 0;
      const lastDrop = rows.reduce((a, r, i) => (r.sinkDrops > 0 ? i : a), -1);
      return { seconds: rows, totals, meanMbps, startupOnly: lastDrop >= 0 && lastDrop < 5 };
    },
  };
}

export function formatAirPlayStats(s: AirPlayStats): string {
  if (s.seconds.length === 0) {
    return [
      '  No AirPlay frames submitted. Either nothing is mirroring or extending,',
      '  or the mirrored screen was static -- the pipeline only submits frames',
      '  when the screen content changes. Run this during playback.',
    ].join('\n');
  }
  const t = s.totals;
  const pct = (n: number): string => `${((100 * n) / Math.max(1, t.submits)).toFixed(1)}%`;
  const timeline = s.seconds.map((r) => (r.sinkDrops > 0 ? 'X' : '.')).join('');
  const lines = [
    `  ${s.seconds.length} active seconds, mean ${s.meanMbps.toFixed(1)} Mbps`,
    `  submitted ${t.submits} frames`,
    `  encoder drops       ${t.encDrops} (${pct(t.encDrops)})   queue drops ${t.encQDrops} (${pct(t.encQDrops)})`,
    `  sink overflow drops ${t.sinkDrops} (${pct(t.sinkDrops)})  <- transport or receiver back-pressure`,
    `  per-second  ${timeline}   (X = a second with drops)`,
  ];
  if (t.sinkDrops === 0) {
    lines.push('\n  The mirroring path delivered every frame. Visible stutter is not');
    lines.push('  frame loss -- most likely 3:2 pulldown judder from 23.976fps content');
    lines.push('  on a 60Hz display, which the receiver reproduces on its own clock.');
  } else if (s.startupOnly) {
    lines.push("\n  Drops are confined to the opening seconds: that is macOS's start-up");
    lines.push('  bitrate burst settling, not a steady-state problem.');
  } else {
    lines.push('\n  Sustained sink overflow: the wireless link or the receiver cannot keep');
    lines.push('  up. Move file serving to Ethernet so the radio carries only the mirror,');
    lines.push('  and lower the AirPlay display resolution.');
  }
  if (t.encDrops + t.encQDrops > 0) {
    lines.push('  Encoder drops present too: the Mac itself is struggling to encode.');
  }
  return lines.join('\n');
}
