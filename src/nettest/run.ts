import { sleep } from '../clock.js';
import { basename } from 'node:path';
import { serveFile } from '../media-server.js';
import { KodiPlayer } from '../players/kodi.js';
import { MpvPlayer } from '../players/mpv.js';
import { captureAirPlayStats } from '../airplay.js';
import { listDisplays } from '../displays.js';
import type { Config } from '../config.js';
import { readWifi, formatWifi } from './wifi.js';
import { nettestMediaPath, nettestDimensions, sampleThroughput } from './media.js';
import { mirrorScaleHeight, DEFAULT_MIRROR_HEIGHT } from '../mirror.js';
import { discoverKodiHost, saveKodiHost } from '../kodi-discover.js';

export interface NettestOptions {
  kodiHost?: string;
  kodiPort?: number;
  kodiUser?: string;
  kodiPass?: string;
  screen?: number;
  /** Test clip height in pixels (default 540). */
  height?: number;
  /** Seconds per HTTP / AirPlay leg. */
  seconds?: number;
  skipAirplay?: boolean;
  skipContention?: boolean;
  onProgress?: (line: string) => void;
  /** Hide the TUI while mpv is fullscreen on the second screen. */
  suspendUi?: () => void;
  resumeUi?: (line: string) => void;
}

export interface NettestLine {
  ok: boolean;
  text: string;
  hint?: string;
}

export interface NettestReport {
  lines: NettestLine[];
  allOk: boolean;
}

async function measureRpcRtt(kodi: KodiPlayer, samples = 12): Promise<{ median: number; p95: number }> {
  const rtts: number[] = [];
  for (let i = 0; i < samples; i++) {
    const t0 = Date.now();
    try {
      await kodi.ping();
      rtts.push(Date.now() - t0);
    } catch {
      rtts.push(9999);
    }
    await sleep(0.05);
  }
  rtts.sort((a, b) => a - b);
  const median = rtts[Math.floor(rtts.length / 2)] ?? 9999;
  const p95 = rtts[Math.floor(rtts.length * 0.95)] ?? 9999;
  return { median, p95 };
}

async function measureHttpPull(
  kodi: KodiPlayer,
  file: string,
  seconds: number,
): Promise<{ meanMbps: number; minMbps: number; cache?: number }> {
  const server = await serveFile(file, { port: 8098 });
  const samples: number[] = [];
  try {
    await kodi.open(server.url, 0);
    await kodi.play();
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      samples.push(server.throughputBps());
      const st = await kodi.getState();
      if (samples.length === 1 && st.cachePercent !== undefined) {
        // cache tracked on last sample only for report simplicity
      }
      await sleep(0.5);
    }
    const st = await kodi.getState();
    const { meanMbps, minMbps } = sampleThroughput(samples.filter((s) => s > 0));
    return { meanMbps, minMbps, cache: st.cachePercent };
  } finally {
    await kodi.close();
    await server.close();
  }
}

async function startNettestMpv(screen: number, file: string): Promise<MpvPlayer> {
  const mpv = new MpvPlayer({
    source: file,
    screen,
    audio: false,
    fullscreen: true,
    title: 'sauna network test',
    extraArgs: ['--keepaspect=no', '--no-border'],
  });
  await mpv.start();
  await mpv.setFullscreen(true);
  await mpv.play();
  return mpv;
}

/**
 * AirPlay + contention in one mpv session. Starting and stopping mpv twice
 * mid-test often drops macOS Screen Mirroring; one window for both legs avoids that.
 */
async function measureMirrorTests(
  kodi: KodiPlayer,
  screen: number,
  file: string,
  airSec: number,
  contSec: number,
  ui?: Pick<NettestOptions, 'suspendUi' | 'resumeUi'>,
): Promise<{
  airplay: { meanMbps: number; sinkDrops: number; sustainedDrops: boolean };
  contention: { meanMbps: number; sinkDrops: number; sustainedDrops: boolean };
}> {
  ui?.suspendUi?.();
  let mpv: MpvPlayer | undefined;
  let server: Awaited<ReturnType<typeof serveFile>> | undefined;
  try {
    const capAir = captureAirPlayStats(0);
    mpv = await startNettestMpv(screen, file);
    await sleep(airSec);
    const airStats = await capAir.stop();

    if (contSec <= 0) {
      return {
        airplay: {
          meanMbps: airStats.meanMbps,
          sinkDrops: airStats.totals.sinkDrops,
          sustainedDrops: airStats.totals.sinkDrops > 0 && !airStats.startupOnly,
        },
        contention: { meanMbps: 0, sinkDrops: 0, sustainedDrops: false },
      };
    }

    server = await serveFile(file, { port: 8097 });
    const capCont = captureAirPlayStats(0);
    await kodi.open(server.url, 0);
    await kodi.play();
    const samples: number[] = [];
    const deadline = Date.now() + contSec * 1000;
    while (Date.now() < deadline) {
      samples.push(server.throughputBps());
      await sleep(0.5);
    }
    const contStats = await capCont.stop();
    await kodi.close().catch(() => {});
    await server.close();
    server = undefined;

    const { meanMbps } = sampleThroughput(samples.filter((s) => s > 0));
    return {
      airplay: {
        meanMbps: airStats.meanMbps,
        sinkDrops: airStats.totals.sinkDrops,
        sustainedDrops: airStats.totals.sinkDrops > 0 && !airStats.startupOnly,
      },
      contention: {
        meanMbps,
        sinkDrops: contStats.totals.sinkDrops,
        sustainedDrops: contStats.totals.sinkDrops > 0 && !contStats.startupOnly,
      },
    };
  } finally {
    await mpv?.close().catch(() => {});
    await server?.close().catch(() => {});
    ui?.resumeUi?.('Mirror tests done');
  }
}

export async function runNetworkTest(c: Config, opts: NettestOptions = {}): Promise<NettestReport> {
  const say = opts.onProgress ?? ((): void => {});
  const seconds = opts.seconds ?? 15;
  const height = opts.height ?? c.nettest?.height ?? mirrorScaleHeight(c) ?? DEFAULT_MIRROR_HEIGHT;
  const lines: NettestLine[] = [];

  say('Reading wifi ...');
  const wifi = await readWifi();
  const wf = formatWifi(wifi);
  lines.push({ ok: wf.ok, text: wf.line, hint: wf.hint });

  say('Finding projector ...');
  const savedHost = c.kodiHost?.split(':')[0];
  const host = await discoverKodiHost(c, { preferred: opts.kodiHost, onProgress: say });
  if (!host) {
    lines.push({
      ok: false,
      text: 'Projector    ✗  not found',
      hint: 'Open Kodi on the Mars 3 and enable Settings > Services > Control.',
    });
    return { lines, allOk: false };
  }

  const kodi = new KodiPlayer({
    host,
    port: opts.kodiPort ?? c.kodiPort,
    username: opts.kodiUser ?? c.kodiUser,
    password: opts.kodiPass ?? c.kodiPass,
  });

  say('Probing Kodi ...');
  let version = '';
  try {
    version = await kodi.ping();
    if (host !== savedHost) {
      await saveKodiHost(c, host);
      if (savedHost) {
        lines.push({
          ok: true,
          text: `Projector    ·  re-discovered ${host}  (was ${savedHost})`,
        });
      }
    }
  } catch (e) {
    lines.push({
      ok: false,
      text: `Projector    ✗  ${host} — ${(e as Error).message}`,
    });
    return { lines, allOk: false };
  }

  say('Measuring JSON-RPC latency ...');
  const rtt = await measureRpcRtt(kodi);
  const rpcOk = rtt.median < 100;
  lines.push({
    ok: rpcOk,
    text: `Projector    ${rpcOk ? '✓' : '✗'}  ${host}  ${version}  RPC ${rtt.median}ms median (${rtt.p95}ms p95)`,
    hint: rpcOk ? undefined : 'High RPC latency usually means 2.4 GHz or a congested link.',
  });

  const media = await nettestMediaPath(height, say);
  const { width, height: clipH } = nettestDimensions(height);
  const resLabel = `${width}×${clipH}`;
  lines.push({ ok: true, text: `Test clip    ·  ${resLabel}  ${basename(media)}` });
  say(`HTTP pull test (${seconds}s) ...`);
  try {
    const http = await measureHttpPull(kodi, media, seconds);
    const httpOk = http.meanMbps >= 8;
    const buf = http.cache !== undefined ? `  buffer ${http.cache.toFixed(0)}%` : '';
    lines.push({
      ok: httpOk,
      text: `HTTP pull    ${httpOk ? '✓' : '✗'}  mean ${http.meanMbps.toFixed(1)} Mbps  (min ${http.minMbps.toFixed(1)})${buf}`,
      hint: httpOk ? undefined : 'Projector is not receiving bytes fast enough for a typical rip.',
    });
  } catch (e) {
    lines.push({
      ok: false,
      text: `HTTP pull    ✗  ${(e as Error).message}`,
      hint: 'Can Kodi reach the Mac media server? Check AP client isolation.',
    });
  }

  const displays = await listDisplays();
  const screen = opts.screen ?? c.screen ?? (displays.length > 1 ? 1 : 0);
  const hasAirplay = displays.length > 1 && screen < displays.length;

  if (opts.skipAirplay || !hasAirplay) {
    lines.push({
      ok: true,
      text: `AirPlay      ·  skipped${hasAirplay ? '' : ' — start Screen Mirroring first'}`,
      hint: hasAirplay ? undefined : 'Control Center > Screen Mirroring > ZenScreen, then re-run.',
    });
  } else {
    const contSec = opts.skipContention ? 0 : Math.min(seconds, 20);
    say(`Mirror tests on ${displays[screen]?.name} (${seconds}s AirPlay` +
      (contSec > 0 ? ` + ${contSec}s contention` : '') + `, ${resLabel}) ...`);
    try {
      const mirror = await measureMirrorTests(kodi, screen, media, seconds, contSec, opts);
      const apOk = !mirror.airplay.sustainedDrops;
      lines.push({
        ok: apOk,
        text: `AirPlay      ${apOk ? '✓' : '✗'}  ${displays[screen]?.name}  ${mirror.airplay.meanMbps.toFixed(1)} Mbps  sink drops ${mirror.airplay.sinkDrops}`,
        hint: apOk ? undefined : 'Sustained sink overflow — radio or receiver cannot keep up with the mirror.',
      });
      if (contSec > 0) {
        const contOk = !mirror.contention.sustainedDrops && mirror.contention.meanMbps >= 6;
        lines.push({
          ok: contOk,
          text: `Contention   ${contOk ? '✓' : '✗'}  HTTP ${mirror.contention.meanMbps.toFixed(1)} Mbps + mirror  sink drops ${mirror.contention.sinkDrops}`,
          hint: contOk ? undefined : 'Both streams on the same radio — try Ethernet on the Mac for file serving.',
        });
      }
    } catch (e) {
      lines.push({ ok: false, text: `Mirror tests  ✗  ${(e as Error).message}` });
    }
  }

  const allOk = lines.every((l) => l.ok);
  return { lines, allOk };
}

export function formatNettestReport(r: NettestReport): string[] {
  const out = ['', ...r.lines.map((l) => l.text)];
  for (const l of r.lines) {
    if (l.hint) out.push('', `  ${l.hint}`);
  }
  out.push('', r.allOk ? 'All checks passed.' : 'Some checks failed — see hints above.');
  return out;
}
