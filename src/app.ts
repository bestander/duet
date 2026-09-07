import { basename, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import * as cfgStore from './config.js';
import type { Config } from './config.js';
import {
  select, browseForVideo, pause, readKey, startInput, stopInput,
  clear, bold, dim, green, yellow, type Item,
} from './tui.js';
import { listDisplays, describeDisplays, AIRPLAY_HELP } from './displays.js';
import { browse, resolve as resolveSvc, probePort, scanSubnet, classify, SIGNATURE_PORTS, type Host } from './discover.js';
import { ensureCalibrationClip, haveFfmpeg, SWEEP_SECONDS } from './calibrate.js';
import { startPlayback, type Playback } from './playback.js';
import { fmtTime } from './clock.js';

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

async function ensureKodi(c: Config): Promise<string | null> {
  if (c.kodiHost) return c.kodiHost;

  clear();
  console.log(bold('Finding the projector') + '\n');
  console.log(dim('Scanning the network for a Kodi that answers ...'));
  const hosts = await findKodiHosts();

  if (hosts.length === 0) {
    await pause('No Kodi found', [
      'Nothing on this network is serving Kodi\'s JSON-RPC on port 8080.',
      '',
      'On the projector: open Kodi and leave it in the foreground, set',
      'Settings > System to Advanced level, then enable all three options',
      'under Settings > Services > Control.',
      '',
      dim('Kodi\'s web server only runs while Kodi is actually running.'),
    ]);
    return null;
  }

  const pick = await select('Which device is the projector?',
    hosts.map((h) => ({
      label: h.friendly ?? h.name ?? h.ip,
      value: h.ip,
      hint: `${h.ip}${h.model === 'D2333' ? '  Nebula Mars 3' : ''}`,
    })));
  if (pick === null) return null;

  c.kodiHost = pick;
  cfgStore.save(c);
  return pick;
}

/** The slave display, and the key its calibration is stored under. */
async function slaveDisplay(c: Config): Promise<{ index: number; name: string } | null> {
  const ds = await listDisplays();
  const index = c.screen ?? (ds.length > 1 ? 1 : 0);
  const d = ds[index];
  if (!d) {
    await pause('Second screen not found', [
      `Wanted display ${index}, but macOS reports ${ds.length}:`,
      '',
      describeDisplays(ds),
      AIRPLAY_HELP,
    ]);
    return null;
  }
  return { index, name: d.name };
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
      console.log(dim('  ← → ±10ms   , . ±100ms   space pause   enter save   esc cancel'));
    } else {
      console.log(dim('  space pause   ← → ±10ms   , . ±100ms   r resync   q stop'));
    }

    const key = await readKey(150);
    if (session.stopReason) break;
    if (!key) continue;

    if (key.name === 'left') session.nudgeOffsetMs(-10);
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

// ---------------------------------------------------------------- flows

async function chooseMovie(c: Config): Promise<void> {
  const start = c.lastDir && existsSync(c.lastDir) ? c.lastDir : process.cwd();
  const file = await browseForVideo(start);
  if (!file) return;
  c.lastFile = file;
  c.lastDir = dirname(file);
  cfgStore.save(c);
}

async function syncDevices(c: Config): Promise<void> {
  const host = await ensureKodi(c);
  if (!host) return;
  const display = await slaveDisplay(c);
  if (!display) return;

  if (!(await haveFfmpeg())) {
    await pause('ffmpeg missing', ['The calibration clip is generated with ffmpeg.', '', '  brew install ffmpeg']);
    return;
  }

  await pause('Sync devices', [
    `  Projector    ${host}`,
    `  Second screen ${display.name}  (--screen ${display.index})`,
    '',
    'A white bar will sweep across both screens once every ' + SWEEP_SECONDS + 's.',
    'Position both screens so you can see them at the same time, then nudge',
    'until the two bars line up.',
    '',
    yellow('  Optional, for a more accurate result later:'),
    '  Film both screens together on a phone at the highest frame rate it',
    '  offers. Stepping through that footage resolves offsets far finer than',
    '  the eye can, and the recording is the raw material for the automatic',
    '  measurement described in docs/OPTICAL-SYNC.md.',
    '',
    dim('  By eye, expect to land within about one frame (~42ms).'),
  ], 'press any key to start');

  clear();
  console.log(bold('Sync devices') + '\n');
  const clip = await ensureCalibrationClip((m) => console.log(dim('  ' + m)));

  const pb = await startPlayback({
    file: clip,
    kodiHost: host,
    kodiPort: c.kodiPort,
    kodiUser: c.kodiUser,
    kodiPass: c.kodiPass,
    screen: display.index,
    offsetMs: c.offsets[display.name] ?? 0,
    onProgress: (m) => console.log(dim('  ' + m)),
  });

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

async function startMovie(c: Config): Promise<void> {
  if (!c.lastFile || !existsSync(c.lastFile)) {
    await pause('No movie chosen', ['Pick one with "Choose movie" first.']);
    return;
  }
  const host = await ensureKodi(c);
  if (!host) return;
  const display = await slaveDisplay(c);
  if (!display) return;

  const offset = c.offsets[display.name];
  clear();
  console.log(bold('Starting') + '\n');

  const pb = await startPlayback({
    file: c.lastFile,
    kodiHost: host,
    kodiPort: c.kodiPort,
    kodiUser: c.kodiUser,
    kodiPass: c.kodiPass,
    screen: display.index,
    offsetMs: offset ?? 0,
    logPath: `logs/drift-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`,
    onProgress: (m) => console.log(dim('  ' + m)),
  });

  await transport(pb, {
    title: basename(c.lastFile),
    subtitle: offset === undefined
      ? `${display.name}  ·  ${yellow('not calibrated')} — run Sync devices`
      : `${display.name}  ·  offset ${offset >= 0 ? '+' : ''}${offset}ms`,
    calibrating: false,
  });

  if (pb.session.stalls > 0) {
    await pause('Finished', [
      `  ${pb.session.stalls} projector stall${pb.session.stalls === 1 ? '' : 's'} mirrored onto the second screen.`,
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
          label: 'Choose movie',
          value: 'choose',
          hint: c.lastFile ? basename(c.lastFile) : 'none selected',
        },
        {
          label: 'Sync devices',
          value: 'sync',
          hint: offset !== undefined ? `${name}: ${offset >= 0 ? '+' : ''}${offset}ms` : (name ?? OFFSET_UNSET),
        },
        {
          label: 'Start movie',
          value: 'start',
          hint: c.lastFile ? undefined : 'choose a movie first',
          disabled: !c.lastFile,
        },
        { label: 'Quit', value: 'quit' },
      ];

      const title = `sauna\n${dim(c.kodiHost ? `projector ${c.kodiHost}` : 'projector not yet found')}`;
      const choice = await select(title, items, { footer: '↑↓ move · enter select · q quit' });

      if (choice === null || choice === 'quit') return;
      if (choice === 'choose') await chooseMovie(c);
      else if (choice === 'sync') await syncDevices(c);
      else if (choice === 'start') await startMovie(c);
    }
  } finally {
    stopInput();
    clear();
  }
}
