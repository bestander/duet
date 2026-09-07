import { basename, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import * as cfgStore from './config.js';
import type { Config } from './config.js';
import {
  select, browseForVideo, pause, readKey, startInput, stopInput,
  clear, bold, dim, green, yellow, paint, width, progressBar, showBusy, StepProgress, type Item,
} from './tui.js';
import { listDisplays, type Display } from './displays.js';
import { browse, resolve as resolveSvc, probePort, scanSubnet, SIGNATURE_PORTS, type Host } from './discover.js';
import { ensureCalibrationClip, haveFfmpeg, SWEEP_SECONDS } from './calibrate.js';
import { ensureOpticalClip } from './optical/clip.js';
import { listCameras, resolveCamera } from './optical/camera.js';
import { measureOptical, OpticalCancelled } from './optical/run.js';
import { formatLabelPreview } from './optical/preview.js';
import { spawn } from 'node:child_process';
import { startPlayback, type Playback } from './playback.js';
import { KodiPlayer } from './players/kodi.js';
import { fmtTime, now } from './clock.js';
import { driftBar } from './session.js';

const OFFSET_UNSET = 'not calibrated';

// ---------------------------------------------------------------- devices

/** Find Kodi hosts on the network, so the user never types an IP. */
async function findKodiHosts(): Promise<Host[]> {
  const scan = await scanSubnet();
  const hosts = new Map<string, Host>();
  for (const [ip, ports] of scan) hosts.set(ip, { ip, ports });
  for (const name of await browse('_googlecast._tcp', 6)) {
    const svc = await resolveSvc(name, '_googlecast._tcp', 4);
    if (!svc.ip) continue;
    const h = hosts.get(svc.ip) ?? { ip: svc.ip, ports: new Set<number>() };
    h.name = name;
    h.model ??= svc.txt.md;
    h.friendly ??= svc.txt.fn;
    hosts.set(svc.ip, h);
  }
  await Promise.all([...hosts.values()].map(async (h) => {
    h.ports = new Set(
      (await Promise.all(Object.values(SIGNATURE_PORTS).map(async (p) =>
        [p, await probePort(h.ip, p, 2000)] as const)))
        .filter(([, open]) => open).map(([p]) => p),
    );
  }));
  return [...hosts.values()].filter((h) => h.ports.has(SIGNATURE_PORTS.kodiHttp));
}

export interface Located {
  /** A Kodi that answered. */
  host?: string;
  /** Everything Kodi-shaped found, for when there is a choice to make. */
  candidates: Host[];
  display?: { index: number; name: string };
  displays: Display[];
}

/**
 * Look for both devices without prompting, so this can run while the user is
 * still browsing for a file. Discovery is the slow part -- a subnet sweep plus
 * Bonjour is ~20s -- and choosing a film takes about that long anyway.
 */
export async function locateDevices(c: Config): Promise<Located> {
  const displaysP = listDisplays();

  let host: string | undefined;
  let candidates: Host[] = [];

  // A known-good address is worth a fast check before falling back to a sweep.
  if (c.kodiHost) {
    try {
      await new KodiPlayer({
        host: c.kodiHost, port: c.kodiPort, username: c.kodiUser, password: c.kodiPass,
      }).ping();
      host = c.kodiHost;
    } catch {
      host = undefined;
    }
  }
  if (!host) {
    candidates = await findKodiHosts();
    if (candidates.length === 1) host = candidates[0]!.ip;
  }

  const displays = await displaysP;
  const index = c.screen ?? (displays.length > 1 ? 1 : 0);
  const d = displays[index];

  return {
    host,
    candidates,
    // A single display means nothing is being mirrored or extended yet.
    display: d && displays.length > 1 ? { index, name: d.name } : undefined,
    displays,
  };
}

const KODI_HELP = [
  '    On the projector, open Kodi and leave it in the foreground.',
  '    Settings > System: set the level (bottom left) to Advanced.',
  '    Settings > Services > Control: enable all three remote options.',
];

const SCREEN_HELP = [
  '    Control Centre > Screen Mirroring > pick the receiver.',
  '    Choose "Extended display" so it becomes a second screen.',
  '    (If macOS only offers mirroring, that works too.)',
];

async function locateWithBusy(c: Config): Promise<Located> {
  const busy = showBusy('Sync devices', [
    'Looking for the projector and second screen.',
    dim('Subnet scan and Bonjour — about 20 seconds.'),
  ]);
  try {
    return await locateDevices(c);
  } finally {
    busy.stop();
  }
}

/**
 * Ensure both devices are usable, explaining whatever is missing and
 * re-checking on demand. Returns null if the user gives up.
 */
async function deviceGate(
  c: Config,
  prelocated?: Promise<Located>,
): Promise<{ host: string; display: { index: number; name: string } } | null> {
  let pending: Promise<Located> | undefined = prelocated ?? locateWithBusy(c);

  for (;;) {
    const found = await (pending ?? locateWithBusy(c));
    pending = undefined;

    // Several projectors: ask, rather than guessing.
    let host = found.host;
    if (!host && found.candidates.length > 1) {
      const pick = await select('Which device is the projector?',
        found.candidates.map((h) => ({
          label: h.friendly ?? h.name ?? h.ip,
          value: h.ip,
          hint: `${h.ip}${h.model === 'D2333' ? '  Nebula Mars 3' : ''}`,
        })));
      if (pick === null) return null;
      host = pick;
    }

    if (host && host !== c.kodiHost) { c.kodiHost = host; cfgStore.save(c); }

    if (host && found.display) return { host, display: found.display };

    const lines: string[] = [''];
    lines.push(host
      ? `  ${green('✓')} Projector      ${host}`
      : `  ${yellow('✗')} Projector      not found`);
    lines.push(found.display
      ? `  ${green('✓')} Second screen  ${found.display.name}`
      : `  ${yellow('✗')} Second screen  not found`);
    lines.push('');
    if (!host) { lines.push(dim('  Projector:')); lines.push(...KODI_HELP.map(dim)); lines.push(''); }
    if (!found.display) { lines.push(dim('  Second screen:')); lines.push(...SCREEN_HELP.map(dim)); lines.push(''); }

    const again = await select('Devices not ready' + lines.join('\n'), [
      { label: 'Check again', value: 'retry' },
      { label: 'Back to menu', value: 'back' },
    ], { footer: 'fix the above, then check again' });
    if (again !== 'retry') return null;
    pending = locateWithBusy(c);
  }
}

// ---------------------------------------------------------------- transport

interface TransportResult { accepted: boolean; offsetMs: number }

/**
 * Live playback screen. Shared by calibration and normal viewing: the only
 * difference is whether enter means "save this offset".
 */
async function transport(pb: Playback, opts: { title: string; subtitle: string; calibrating: boolean }): Promise<TransportResult> {
  const { session } = pb;
  void session.run();
  await session.playBoth();

  let paused = false;
  let accepted = false;

  for (;;) {
    clear();
    console.log(bold(opts.title));
    console.log(dim(opts.subtitle) + '\n');
    console.log('  ' + session.statusLine());
    const s = session.summary;
    if (s) {
      console.log('  ' + dim(`master ${fmtTime(s.masterPos)}`));
    }
    console.log('');
    if (opts.calibrating) {
      console.log(dim('  Watch both screens. Nudge until the two bars line up.'));
      console.log(dim('  ↑ ↓ ±50ms   ← → ±10ms   , . ±100ms   space pause   enter save   esc cancel'));
    } else {
      console.log(dim('  space pause   ← → ±10ms   , . ±100ms   r resync   q stop'));
    }

    const key = await readKey(150);
    if (session.stopReason) break;
    if (!key) continue;

    if (key.name === 'up') session.nudgeOffsetMs(50);
    else if (key.name === 'down') session.nudgeOffsetMs(-50);
    else if (key.name === 'left') session.nudgeOffsetMs(-10);
    else if (key.name === 'right') session.nudgeOffsetMs(10);
    else if (key.sequence === ',') session.nudgeOffsetMs(-100);
    else if (key.sequence === '.') session.nudgeOffsetMs(100);
    else if (key.name === 'space') {
      paused = !paused;
      if (paused) await session.pauseBoth(); else await session.playBoth();
    } else if (key.name === 'r') await session.resync();
    else if (key.name === 'return' && opts.calibrating) { accepted = true; break; }
    else if (key.name === 'q' || key.name === 'escape') break;
  }

  const offsetMs = session.offsetMs;
  await pb.cleanup();
  return { accepted, offsetMs };
}

/** Seek step grows the longer an arrow is held down. */
function seekStep(repeats: number): number {
  return Math.min(300, 30 * 2 ** Math.floor(repeats / 4));
}

interface Scrub { target: number; repeats: number; lastAt: number }

/**
 * The playback screen.
 *
 * Terminals have no key-up event, so "holding" an arrow is inferred from
 * auto-repeat and "releasing" from the absence of a repeat. Seeks are therefore
 * accumulated locally and committed once the key goes quiet -- one seek per
 * gesture rather than one per repeat, which the projector could not keep up
 * with anyway.
 */
async function playbackScreen(pb: Playback, title: string, subtitle: string): Promise<number> {
  const { session } = pb;
  void session.run();
  await session.playBoth();

  let paused = false;
  let scrub: Scrub | null = null;
  const COMMIT_AFTER = 0.28;

  for (;;) {
    const s = session.summary;
    const cols = width();
    const pos = scrub ? scrub.target : (s?.masterPos ?? 0);

    const err = s ? s.errorMs : 0;
    const state = scrub ? yellow('SEEK  ') : s?.parked ? yellow('STALL ') : paused ? 'PAUSED' : green('play  ');

    const stats = [
      `  ${state}  ` +
        `${driftBar(err)} ${err >= 0 ? '+' : ''}${err.toFixed(0).padStart(4)}ms   ` +
        `offset ${s ? (s.offsetMs >= 0 ? '+' : '') + s.offsetMs.toFixed(0) : '0'}ms   ` +
        `rate ${s ? s.commandedRate.toFixed(4) : '1.0000'}`,
      dim(`  master  ping ${s?.masterRttMs !== undefined ? s.masterRttMs.toFixed(0) : '--'}ms` +
        `   buffer ${s?.cachePercent !== undefined ? s.cachePercent.toFixed(0) + '%' : 'n/a'}` +
        `   ${s?.throughputMbps !== undefined ? s.throughputMbps.toFixed(1) + ' Mbps' : ''}` +
        `   stalls ${s?.stalls ?? 0}`),
      dim(`  slave   ping ${s?.slaveRttMs !== undefined ? s.slaveRttMs.toFixed(0) : '--'}ms` +
        `   ${s ? (s.action.type !== 'none' ? s.action.type : s.action.reason) : ''}`),
    ];

    paint([
      bold(`  ${title}`),
      dim(`  ${subtitle}`),
      dim('  space pause · ← → seek 30s (hold to accelerate)'),
      dim('  ↑ ↓ second screen earlier/later 50ms · , . fine 10ms · r resync · q quit'),
      '',
      ...stats,
      '',
      '  ' + progressBar(pos, session.durationSec, cols - 4, fmtTime),
      '',
    ]);

    const key = await readKey(80);
    if (session.stopReason) break;

    // No key-up event exists: a quiet gap is what "released" looks like.
    if (scrub && now() - scrub.lastAt > COMMIT_AFTER) {
      const target = scrub.target;
      scrub = null;
      await session.seekBoth(target);
      paused = false;
      await session.playBoth();
      continue;
    }
    if (!key) continue;

    if (key.name === 'left' || key.name === 'right') {
      if (!scrub) {
        scrub = { target: s?.masterPos ?? 0, repeats: 0, lastAt: now() };
        await session.pauseBoth();
      }
      const step = seekStep(scrub.repeats);
      const max = session.durationSec ? session.durationSec - 2 : Number.MAX_SAFE_INTEGER;
      scrub.target = Math.min(max, Math.max(0, scrub.target + (key.name === 'right' ? step : -step)));
      scrub.repeats++;
      scrub.lastAt = now();
    } else if (key.name === 'space') {
      paused = !paused;
      if (paused) await session.pauseBoth(); else await session.playBoth();
    } else if (key.name === 'r') {
      await session.resync();
    } else if (key.name === 'up' || key.name === 'down') {
      // The slave's target is master + offset, so a larger offset drives the
      // second screen further ahead in the film and its picture lands sooner.
      // Up therefore means "earlier", which is what compensates AirPlay delay.
      session.nudgeOffsetMs(key.name === 'up' ? 50 : -50);
    } else if (key.sequence === ',') session.nudgeOffsetMs(-10);
    else if (key.sequence === '.') session.nudgeOffsetMs(10);
    else if (key.name === 'q' || key.name === 'escape') break;
  }

  const finalOffset = session.offsetMs;
  await pb.cleanup();
  return finalOffset;
}

// ---------------------------------------------------------------- flows

async function playMovie(c: Config): Promise<void> {
  // Kick discovery off first: it takes about as long as choosing a film, so
  // doing them concurrently makes it free.
  const locating = locateDevices(c).catch((): Located => ({ candidates: [], displays: [] }));

  const start = c.lastDir && existsSync(c.lastDir) ? c.lastDir : process.cwd();
  const file = await browseForVideo(start);
  if (!file) { void locating; return; }
  c.lastFile = file;
  c.lastDir = dirname(file);
  cfgStore.save(c);

  const devices = await deviceGate(c, locating);
  if (!devices) return;
  const { host, display } = devices;

  const offset = c.offsets[display.name];
  clear();
  console.log(bold('Starting') + '\n');

  const pb = await startPlayback({
    file,
    kodiHost: host,
    kodiPort: c.kodiPort,
    kodiUser: c.kodiUser,
    kodiPass: c.kodiPass,
    screen: display.index,
    offsetMs: offset ?? 0,
    logPath: `logs/drift-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`,
    onProgress: (m) => console.log(dim('  ' + m)),
  });

  const finalOffset = Math.round(await playbackScreen(
    pb,
    basename(file),
    offset === undefined
      ? `${display.name}  ·  ${yellow('not calibrated')} — ↑↓ to adjust, or run Sync devices`
      : `${display.name}  ·  offset ${offset >= 0 ? '+' : ''}${offset}ms`,
  ));

  if (finalOffset !== (offset ?? 0)) {
    c.offsets[display.name] = finalOffset;
    cfgStore.save(c);
    await pause('Offset updated', [
      `  ${display.name}: ${green(`${finalOffset >= 0 ? '+' : ''}${finalOffset} ms`)}` +
        dim(offset === undefined ? '' : `   (was ${offset >= 0 ? '+' : ''}${offset} ms)`),
      '',
      dim('  Adjusted during playback and kept for next time.'),
    ]);
  }
}

async function syncDevices(c: Config): Promise<void> {
  const devices = await deviceGate(c);
  if (!devices) return;
  const { host, display } = devices;

  if (!(await haveFfmpeg())) {
    await pause('ffmpeg missing', ['Calibration uses ffmpeg to generate the test clip and to read the camera.', '', '  brew install ffmpeg']);
    return;
  }

  const mode = await select('Sync devices', [
    { label: 'Mac camera', value: 'camera', hint: 'automatic, about a minute' },
    { label: 'By eye', value: 'eye', hint: 'sweeping bar, nudge with arrows' },
  ], { footer: '↑↓ move · enter select · esc back' });
  if (mode === null) return;
  if (mode === 'eye') return syncByEye(c, host, display);
  return syncByCamera(c, host, display);
}

async function syncByCamera(
  c: Config,
  host: string,
  display: { index: number; name: string },
): Promise<void> {
  const listing = showBusy('Sync devices', [
    'Looking for cameras.',
    dim('ffmpeg is listing AVFoundation devices.'),
  ]);
  let cameras;
  try {
    cameras = await listCameras();
  } catch (e) {
    listing.stop();
    await pause('Camera list failed', [(e as Error).message]);
    return;
  }
  listing.stop();
  if (cameras.length === 0) {
    await pause('No camera', [
      'ffmpeg did not list any AVFoundation video devices.',
      'Continuity Camera: unlock the iPhone, same Apple ID, and look again.',
    ]);
    return;
  }

  let cam = cameras[0]!;
  if (cameras.length > 1) {
    const picked = await select('Which camera?', cameras.map((d) => ({
      label: d.name,
      value: String(d.index),
      hint: `[${d.index}]`,
    })));
    if (picked === null) return;
    cam = resolveCamera(picked, cameras);
  }

  await pause('Mac camera', [
    `  Projector     ${host}`,
    `  Second screen ${display.name}`,
    `  Camera        ${cam.name}`,
    '',
    'The projector will BLINK then freeze on a red PROJECTOR card. Then the',
    'second screen blinks and freezes on a green SECOND SCREEN card. If a',
    'screen stays black, the camera is not the problem — that player is.',
    '',
    'Point the camera at both screens, side by side, same height. Dim lights.',
    'Turn off projector dynamic contrast / eco / interpolation.',
  ], 'press any key to start');

  const prog = new StepProgress('Sync devices', [
    { id: 'clip', label: 'Optical clip' },
    { id: 'players', label: 'Open on both screens' },
    { id: 'label-master', label: 'Label projector' },
    { id: 'label-slave', label: 'Label second screen' },
    { id: 'lock-1', label: 'Lock clocks · 10s ramp' },
    { id: 'cap-1', label: 'Watch 10s ramp' },
    { id: 'lock-2', label: 'Lock clocks · 1s ramp' },
    { id: 'cap-2', label: 'Watch 1s ramp' },
    { id: 'check', label: 'Check leftover' },
  ]);
  prog.start();
  prog.go('clip', 'checking');

  let pb: Playback | undefined;
  try {
    const clip = await ensureOpticalClip((m) => prog.detail('clip', m));
    prog.done('clip', 'ready');
    prog.go('players', 'starting');

    pb = await startPlayback({
      file: clip,
      kodiHost: host,
      kodiPort: c.kodiPort,
      kodiUser: c.kodiUser,
      kodiPass: c.kodiPass,
      screen: display.index,
      offsetMs: 0,
      onProgress: (m) => prog.detail('players', m),
    });
    prog.done('players', 'loaded, paused');

    const r = await measureOptical(pb, cam.index, ({ phase, detail }) => {
      prog.go(phase, detail);
    }, {
      slaveName: display.name,
      confirm: async (preview) => {
        prog.stop();
        spawn('open', ['-g', preview.imagePath], { stdio: 'ignore' }).on('error', () => {});
        const choice = await select(
          'Camera sees two screens?\n\n' + formatLabelPreview(preview).join('\n'),
          [
            { label: 'Looks right — continue', value: 'ok' as const },
            { label: 'Retry labeling', value: 'retry' as const, hint: 'reposition the camera first' },
            { label: 'Cancel', value: 'abort' as const },
          ],
          { footer: 'Look at the screens: RED=projector GREEN=second · enter select' },
        );
        if (choice === null || choice === 'abort') return 'abort';
        prog.start();
        if (choice === 'retry') prog.go('label-master', 'retrying');
        else prog.go('lock-1', 'waiting for clocks');
        return choice;
      },
    });
    prog.done('check', `leftover ${r.checkMs.toFixed(0)}ms`);
    prog.stop();
    await pb.cleanup();
    pb = undefined;
    c.offsets[display.name] = Math.round(r.offsetMs);
    cfgStore.save(c);
    await pause('Saved', [
      `  ${display.name}: ${green(`${r.offsetMs >= 0 ? '+' : ''}${Math.round(r.offsetMs)} ms`)}`,
      '',
      dim(`  10s stage ${r.stage10Ms.toFixed(0)}ms  ·  1s residual ${r.residual1Ms.toFixed(0)}ms  ·  leftover ${r.checkMs.toFixed(0)}ms`),
      dim(`  correlation r=${r.r10.toFixed(2)} / ${r.r1.toFixed(2)}`),
      dim(`  traces: ${r.logPath}`),
      dim(`  stored in ${cfgStore.configPath()}`),
    ]);
  } catch (e) {
    if (e instanceof OpticalCancelled) {
      prog.stop();
      if (pb) await pb.cleanup();
      return;
    }
    const msg = (e as Error).message;
    prog.failActive(msg);
    if (pb) await pb.cleanup();
    await pause('Camera calibration failed', [
      `  ${msg}`,
      '',
      dim('  You can retry, or use Sync devices → By eye.'),
    ]);
  }
}

async function syncByEye(
  c: Config,
  host: string,
  display: { index: number; name: string },
): Promise<void> {
  await pause('Sync devices', [
    `  Projector    ${host}`,
    `  Second screen ${display.name}  (--screen ${display.index})`,
    '',
    'A white bar will sweep across both screens once every ' + SWEEP_SECONDS + 's.',
    'Position both screens so you can see them at the same time, then nudge',
    'until the two bars line up.',
    '',
    dim('  By eye, expect to land within about one frame (~42ms).'),
  ], 'press any key to start');

  const prog = new StepProgress('Sync devices', [
    { id: 'clip', label: 'Calibration clip' },
    { id: 'players', label: 'Open on both screens' },
  ]);
  prog.start();
  prog.go('clip');
  const clip = await ensureCalibrationClip((m) => prog.detail('clip', m));
  prog.done('clip', 'ready');
  prog.go('players', 'starting');

  const pb = await startPlayback({
    file: clip,
    kodiHost: host,
    kodiPort: c.kodiPort,
    kodiUser: c.kodiUser,
    kodiPass: c.kodiPass,
    screen: display.index,
    offsetMs: c.offsets[display.name] ?? 0,
    onProgress: (m) => prog.detail('players', m),
  });
  prog.done('players', 'loaded');
  prog.stop();

  const r = await transport(pb, {
    title: 'Sync devices',
    subtitle: `${display.name}  ·  saved offset applies to this receiver`,
    calibrating: true,
  });

  if (r.accepted) {
    c.offsets[display.name] = Math.round(r.offsetMs);
    cfgStore.save(c);
    await pause('Saved', [
      `  ${display.name}: ${green(`${r.offsetMs >= 0 ? '+' : ''}${Math.round(r.offsetMs)} ms`)}`,
      '',
      dim(`  Stored in ${cfgStore.configPath()}`),
    ]);
  }
}

// ---------------------------------------------------------------- menu

export async function runApp(): Promise<void> {
  if (!process.stdin.isTTY) {
    console.error('The menu needs an interactive terminal. Use `sauna play ...` instead.');
    process.exitCode = 1;
    return;
  }
  startInput();
  try {
    for (;;) {
      const c = cfgStore.load();
      const ds = await listDisplays();
      const screen = c.screen ?? (ds.length > 1 ? 1 : 0);
      const name = ds[screen]?.name;
      const offset = name ? c.offsets[name] : undefined;

      const items: Array<Item<string>> = [
        {
          label: 'Play movie',
          value: 'play',
          hint: c.lastFile ? `last: ${basename(c.lastFile)}` : 'browse and start',
        },
        {
          label: 'Sync devices',
          value: 'sync',
          hint: offset !== undefined ? `${name}: ${offset >= 0 ? '+' : ''}${offset}ms` : (name ?? OFFSET_UNSET),
        },
        { label: 'Quit', value: 'quit' },
      ];

      const title = `sauna\n${dim(c.kodiHost ? `projector ${c.kodiHost}` : 'projector not yet found')}`;
      const choice = await select(title, items, { footer: '↑↓ move · enter select · q quit' });

      if (choice === null || choice === 'quit') return;
      if (choice === 'play') await playMovie(c);
      else if (choice === 'sync') await syncDevices(c);
    }
  } finally {
    stopInput();
    clear();
  }
}
