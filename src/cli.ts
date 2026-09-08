import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { emitKeypressEvents } from 'node:readline';
import { serveFile } from './media-server.js';
import { MpvPlayer } from './players/mpv.js';
import { KodiPlayer } from './players/kodi.js';
import { FakePlayer } from './players/fake.js';
import { Session } from './session.js';
import { DEFAULTS } from './sync/controller.js';
import { sleep } from './clock.js';
import { browse, resolve as resolveSvc, probePort, scanSubnet, classify, SIGNATURE_PORTS, type Host } from './discover.js';
import { lanIp } from './net.js';
import { listDisplays, describeDisplays, AIRPLAY_HELP } from './displays.js';
import { captureAirPlayStats, formatAirPlayStats } from './airplay.js';
import { startPlayback } from './playback.js';
import { mirrorScaleHeight } from './mirror.js';
import { runApp } from './app.js';
import { installSignalHandlers, shutdown, isShuttingDown } from './shutdown.js';
import * as cfgStore from './config.js';
import { haveFfmpeg } from './calibrate.js';
import { ensureOpticalClips } from './optical/clip.js';
import { listCameras, resolveCamera } from './optical/camera.js';
import { confirmCameraFraming } from './optical/framing.js';
import { captureTimerValidation, measureOptical } from './optical/run.js';
import { formatLabelPreview } from './optical/preview.js';
import {
  PHONE_VALIDATION_INSTRUCTIONS,
  VALIDATION_LABELS,
  shouldSaveValidation,
  type TimerValidationChoice,
} from './optical/validation.js';
import { selftestCorrelate } from './optical/correlate.js';
import {
  plexSignIn, plexSignOut, plexServers, plexSearch, plexDownload,
} from './plex/cmd.js';
import { runNetworkTest, formatNettestReport } from './nettest/run.js';

interface Args { _: string[]; [k: string]: string | boolean | string[] }

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1]!.startsWith('--')) out[a.slice(2)] = argv[++i]!;
      else out[a.slice(2)] = true;
    } else out._.push(a);
  }
  return out;
}

const num = (v: unknown, d: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const USAGE = `
duet -- synchronized dual-screen playback

  duet
      Interactive menu: choose a movie, calibrate the second screen, play.

  duet play <file.mkv> --kodi <host> [options]
      Serve the file over HTTP, have Kodi on the projector pull it, mirror a
      muted local mpv onto the AirPlay'd monitor, and keep the two in sync.

      --kodi <host>        Mars 3 address, e.g. 192.168.2.50   (required)
      --kodi-port <n>      Kodi JSON-RPC port          (default 8080)
      --kodi-user <u>      Kodi username, if auth is on
      --kodi-pass <p>      Kodi password
      --screen <n>         mpv fullscreen display index (default 1)
      --offset <ms>        slave target = master + offset (default 0)
      --start <sec>        start position               (default 0)
      --port <n>           media server port            (default 8099)
      --poll-hz <n>        master poll rate             (default 8)
      --seconds <n>        stop after n seconds (for bounded test runs)
      --airplay-stats      report macOS AirPlay frame stats when the run ends
      --no-mirror-stalls   let the slave run through a master stall and seek
                           afterwards, instead of pausing to match it
      --slave-audio        do not mute the slave (you almost never want this)
      --windowed           do not fullscreen the slave (handy while developing)
      --no-log             skip the CSV drift log

  duet discover
      Find the projector and any AirPlay screens on the network via Bonjour,
      then report which control ports are actually listening.

  duet screentest <file> --screen <n> [--seconds <n>]
      Play only the local slave on a chosen display and report frame health.
      Isolates the AirPlay path from the sync loop, and compares frame-timing
      modes so judder can be told apart from real dropped frames.

  duet airplay-stats [--seconds <n>]
      Read macOS's own AirPlay pipeline counters, which separate encoder stalls
      from transport back-pressure. Run it while something is mirroring.

  duet cameras
      List Mac cameras ffmpeg can open (built-in, Continuity Camera, USB).

  duet displays
      List the displays macOS currently has, with the --screen index for each.

  duet optical [--camera <index|name>] [--kodi <host>] [--screen <n>]
      Calibrate the on-screen offset with the Mac camera. Writes the same
      per-receiver constant as Sync playback devices. --selftest checks the correlator
      with a synthetic delay (no camera).

  duet probe --kodi <host>
      Check that Kodi answers and report its version.

  duet sim [--skew <ppm>] [--latency <ms>] [--offset <ms>]
      Run the controller against two simulated players. No hardware needed.
      --stall-every <s> --stall-for <s> freezes the master periodically, to
      exercise stall mirroring.

  duet selftest <file> [--seconds <n>]
      Sync two real mpv windows on this Mac: one reads the file directly, the
      other pulls it over HTTP from our own media server. Exercises everything
      except the projector -- mpv IPC, exact seeking, rate control, range
      requests, the estimator and the controller.

  duet plex sign-in
      Open plex.tv in your browser to sign in (Google, Apple, and 2FA all work).
      Stores an auth token in ~/.config/duet/config.json.

  duet plex sign-out
      Remove the stored Plex token.

  duet plex servers
      List Plex servers available to this account.

  duet plex search [--server <name>] [--refresh] [query]
      Search movies using the local library cache (refresh pulls from Plex).

  duet plex download <ratingKey> [--server <name>] [--part-key <key>]
      Download a movie to the Plex download folder and print the local path.

  duet nettest [--kodi <host>] [--screen <n>] [--height <p>] [--seconds <n>] [--skip-airplay]
      Check Mac wifi band, Kodi RPC latency, HTTP pull throughput, AirPlay
      health, and (when mirroring) both streams at once. Uses a synthetic
      540p clip by default (--height 540).

Keys while playing:
  space  pause/resume both      r  hard resync slave to master
  <- ->  offset -/+ 10ms        , .  offset -/+ 100ms
  q      quit
`;

async function main(): Promise<void> {
  installSignalHandlers();
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (args.help === true || args.h === true) { console.log(USAGE); return; }
  if (!cmd || cmd === 'menu') return runApp();

  if (cmd === 'discover') return discover();
  if (cmd === 'displays') return displays();
  if (cmd === 'cameras') return camerasCmd();
  if (cmd === 'optical') return optical(args);
  if (cmd === 'airplay-stats') return airplayStats(args);
  if (cmd === 'screentest') return screentest(args);
  if (cmd === 'probe') return probe(args);
  if (cmd === 'sim') return sim(args);
  if (cmd === 'selftest') return selftest(args);
  if (cmd === 'play') return play(args);
  if (cmd === 'plex') return plexCmd(args);
  if (cmd === 'nettest') return nettest(args);

  console.error(`Unknown command: ${cmd}\n${USAGE}`);
  process.exitCode = 1;
}

interface KodiArgs { host: string; port: number; username?: string; password?: string }

function kodiArgsFrom(args: Args): KodiArgs {
  const spec = typeof args.kodi === 'string' ? args.kodi : undefined;
  if (!spec) throw new Error('--kodi <host> is required (the Mars 3 address)');
  const [h, p] = spec.split(':');
  const password = typeof args['kodi-pass'] === 'string' ? args['kodi-pass'] : undefined;
  const username = typeof args['kodi-user'] === 'string'
    ? args['kodi-user']
    : password !== undefined ? 'kodi' : undefined;
  return { host: h!, port: p ? Number(p) : num(args['kodi-port'], 8080), username, password };
}

function kodiFromArgs(args: Args): KodiPlayer {
  const host = typeof args.kodi === 'string' ? args.kodi : undefined;
  if (!host) throw new Error('--kodi <host> is required (the Mars 3 address)');
  const [h, p] = host.split(':');
  const password = typeof args['kodi-pass'] === 'string' ? args['kodi-pass'] : undefined;
  // Kodi 19+ effectively requires a password on the web server, and its default
  // account is "kodi" -- so a password alone is enough to mean business.
  const username = typeof args['kodi-user'] === 'string'
    ? args['kodi-user']
    : password !== undefined ? 'kodi' : undefined;
  return new KodiPlayer({
    host: h!,
    port: p ? Number(p) : num(args['kodi-port'], 8080),
    username,
    password,
  });
}

async function nettest(args: Args): Promise<void> {
  const c = cfgStore.load();
  const explicitKodi = typeof args.kodi === 'string' ? args.kodi : undefined;
  const [h, p] = (explicitKodi ?? '').split(':');
  const seconds = num(args.seconds ?? args._[1], 15);
  console.log('Running network test ...\n');
  const report = await runNetworkTest(c, {
    kodiHost: h || undefined,
    kodiPort: p ? Number(p) : c.kodiPort,
    kodiUser: typeof args['kodi-user'] === 'string' ? args['kodi-user'] : c.kodiUser,
    kodiPass: typeof args['kodi-pass'] === 'string' ? args['kodi-pass'] : c.kodiPass,
    screen: num(args.screen, c.screen ?? 1),
    height: num(args.height, c.nettest?.height ?? 540),
    seconds,
    skipAirplay: args['skip-airplay'] === true,
    skipContention: args['skip-contention'] === true,
    onProgress: (line) => console.log(`  ${line}`),
  });
  for (const line of formatNettestReport(report)) console.log(line);
  if (!report.allOk) process.exitCode = 1;
}

async function plexCmd(args: Args): Promise<void> {
  const sub = args._[1];
  if (!sub || sub === 'help') {
    console.log(`
Plex commands:
  duet plex sign-in
  duet plex sign-out
  duet plex servers
  duet plex search [--server <name>] [--refresh] [query]
  duet plex download <ratingKey> [--server <name>] [--part-key <key>]
`);
    return;
  }
  if (sub === 'sign-in') {
    await plexSignIn();
    return;
  }
  if (sub === 'sign-out') { plexSignOut(); return; }
  if (sub === 'servers') { await plexServers(); return; }
  if (sub === 'search') {
    await plexSearch({
      server: typeof args.server === 'string' ? args.server : undefined,
      query: args._[2],
      refresh: args.refresh === true,
    });
    return;
  }
  if (sub === 'download') {
    const ratingKey = args._[2];
    if (!ratingKey) throw new Error('usage: duet plex download <ratingKey>');
    await plexDownload({
      ratingKey,
      server: typeof args.server === 'string' ? args.server : undefined,
      partKey: typeof args['part-key'] === 'string' ? args['part-key'] : undefined,
    });
    return;
  }
  throw new Error(`unknown plex command: ${sub}`);
}

async function probe(args: Args): Promise<void> {
  const kodi = kodiFromArgs(args);
  const host = (args.kodi as string).split(':')[0]!;
  console.log(`Probing ${args.kodi as string} ...`);
  try {
    console.log(`  ${await kodi.ping()}`);
  } catch (e) {
    // Say what is and is not listening, so the failure is actionable.
    console.error(`  ${(e as Error).message}\n`);
    const ports: Array<[number, string]> = [
      [8009, 'Chromecast   -- the device itself is up and reachable'],
      [8080, 'Kodi HTTP    -- JSON-RPC, what we need'],
      [9090, 'Kodi TCP RPC'],
      [9777, 'Kodi EventServer'],
    ];
    console.error(`  port scan of ${host}:`);
    const results = await Promise.all(ports.map(async ([p, label]) => [p, label, await probePort(host, p)] as const));
    for (const [p, label, open] of results) {
      console.error(`    ${String(p).padEnd(5)} ${open ? 'OPEN  ' : 'closed'}  ${label}`);
    }
    const castUp = results.find(([p]) => p === 8009)?.[2];
    console.error(
      castUp
        ? '\n  The device is reachable, so this is Kodi, not the network.\n' +
          '  Open Kodi on the projector and leave it in the foreground, then in\n' +
          '  Settings > System raise the settings level to Standard, and in\n' +
          '  Settings > Services > Control enable all three remote-control options.'
        : '\n  Nothing answered. Run `duet discover` to find the right address.',
    );
    process.exitCode = 1;
    return;
  }
  const players = await kodi.rpc<Array<{ playerid: number; type: string }>>('Player.GetActivePlayers');
  console.log(`  active players: ${players.length ? JSON.stringify(players) : 'none'}`);
  console.log('  OK -- JSON-RPC is reachable.');
}

async function airplayStats(args: Args): Promise<void> {
  const seconds = num(args.seconds, 25);
  console.log(`Watching the AirPlay pipeline for ${seconds}s ...\n`);
  const cap = captureAirPlayStats(seconds + 2);
  await sleep(seconds);
  console.log(formatAirPlayStats(await cap.stop()));
}

async function screentest(args: Args): Promise<void> {
  const file = args._[1];
  if (!file) throw new Error('usage: duet screentest <file> --screen <n>');
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`No such file: ${path}`);
  const screen = num(args.screen, 1);
  const seconds = num(args.seconds, 20);

  const ds = await listDisplays();
  if (screen >= ds.length) {
    console.error(`--screen ${screen} does not exist.\n\n${describeDisplays(ds)}\n${AIRPLAY_HELP}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Testing on: ${ds[screen]?.name}  (${seconds}s per mode)\n`);

  for (const mode of ['audio', 'display-resample']) {
    const mpv = new MpvPlayer({ source: path, screen, audio: false, videoSync: mode });
    await mpv.start();
    await mpv.play();
    await sleep(3); // ignore startup transients

    const before = await mpv.getDiagnostics();
    const t0 = Date.now();
    await sleep(seconds);
    const after = await mpv.getDiagnostics();
    const elapsed = (Date.now() - t0) / 1000;
    await mpv.close();

    const delta = (k: string): number =>
      Number(after[k] ?? 0) - Number(before[k] ?? 0);
    const dropped = delta('frame-drop-count');
    const delayed = delta('vo-delayed-frame-count');
    const fps = Number(after['container-fps'] ?? 0);
    const expected = fps * elapsed;

    console.log(`  --video-sync=${mode}`);
    console.log(`    display ${after['display-fps'] ?? '?'}Hz, content ${fps.toFixed(3)}fps, ` +
      `${after.width}x${after.height}`);
    console.log(`    dropped frames  ${dropped}  (${(100 * dropped / expected).toFixed(2)}% of ${expected.toFixed(0)})`);
    console.log(`    delayed frames  ${delayed}  (${(100 * delayed / expected).toFixed(2)}%)  <- output path missing vsync`);
  }

  console.log(`
Reading it:
  dropped > 0        the decoder cannot keep up
  delayed > 0        frames missed their vsync deadline; with an AirPlay screen
                     that means the wireless output path is stalling
  both ~0            mpv delivered every frame on time

These counters only see as far as the macOS compositor. Anything the AirPlay
encoder, the wireless link or the receiver drops downstream is invisible here.
If both counters are ~0 and you still see stutter, run the same test with
--screen 0 and compare by eye:

  looks identical on the built-in panel   3:2 pulldown judder -- inherent to
                                          23.976fps content on a 60Hz display,
                                          and no mpv setting removes it
  smooth on built-in, stutters on AirPlay the wireless path is dropping frames`);
}

async function displays(): Promise<void> {
  const ds = await listDisplays();
  console.log(`${ds.length} display${ds.length === 1 ? '' : 's'}:\n`);
  console.log(describeDisplays(ds));
  if (ds.length < 2) console.log(AIRPLAY_HELP);
}

async function camerasCmd(): Promise<void> {
  const cams = await listCameras();
  if (cams.length === 0) {
    console.log('No AVFoundation cameras. Unlock an iPhone on the same Apple ID for Continuity Camera.');
    return;
  }
  console.log(`${cams.length} camera${cams.length === 1 ? '' : 's'}:\n`);
  for (const c of cams) console.log(`  [${c.index}]  ${c.name}`);
  console.log('\n  duet optical --camera 0');
  console.log('  Continuity Camera appears here when the iPhone is unlocked nearby.');
}

async function optical(args: Args): Promise<void> {
  if (args.selftest === true) {
    selftestCorrelate();
    console.log('optical correlator ok (recovered a 83ms synthetic delay)');
    return;
  }
  if (!(await haveFfmpeg())) throw new Error('ffmpeg not found — brew install ffmpeg');

  const c = cfgStore.load();
  const kodiSpec = typeof args.kodi === 'string' ? args.kodi : c.kodiHost;
  if (!kodiSpec) throw new Error('--kodi <host> is required (or set it once via the menu)');
  const [h, p] = kodiSpec.split(':');
  const password = typeof args['kodi-pass'] === 'string' ? args['kodi-pass'] : c.kodiPass;
  const username = typeof args['kodi-user'] === 'string'
    ? args['kodi-user']
    : password !== undefined ? (c.kodiUser ?? 'kodi') : c.kodiUser;
  const screen = num(args.screen, c.screen ?? 1);

  const ds = await listDisplays();
  if (screen >= ds.length) {
    throw new Error(`--screen ${screen} does not exist.\n\n${describeDisplays(ds)}`);
  }
  const displayName = ds[screen]?.name ?? `screen ${screen}`;

  const cams = await listCameras();
  const camSpec = typeof args.camera === 'string' ? args.camera : undefined;
  const cam = resolveCamera(camSpec, cams);
  console.log(`Camera: ${cam.name}  [${cam.index}]`);
  console.log(`Slave display: ${displayName}`);
  console.log('First you will get a camera snapshot to frame both screens, then calibration runs.\n');

  const clips = await ensureOpticalClips((m) => console.log(m));
  const pb = await startPlayback({
    file: clips.projector,
    projectorFile: clips.projector,
    screenFile: clips.screen,
    mode: 'both',
    kodiHost: h!,
    kodiPort: p ? Number(p) : num(args['kodi-port'], c.kodiPort ?? 8080),
    kodiUser: username,
    kodiPass: password,
    screen,
    offsetMs: 0,
    mirrorHeight: mirrorScaleHeight(c),
    onProgress: (m) => console.log(m),
  });

  try {
    const framed = await confirmCameraFraming(pb, cam.index, async (imagePath) => {
      spawn('open', ['-g', imagePath], { stdio: 'ignore' }).on('error', () => {});
      console.log(`\n  preview ${imagePath}`);
      const readline = await import('node:readline/promises');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        for (;;) {
          const ans = await rl.question('  [c]ontinue · [r]efresh snapshot · [q]uit: ');
          const key = ans.trim().toLowerCase()[0];
          if (key === 'c') return 'ok';
          if (key === 'q') return 'cancel';
          if (key === 'r') return 'refresh';
        }
      } finally {
        rl.close();
      }
    });
    if (!framed) {
      console.log('cancelled');
      return;
    }

    let lastPhase = '';
    const r = await measureOptical(pb, cam.index, ({ phase, detail }) => {
      if (phase !== lastPhase) {
        lastPhase = phase;
        process.stdout.write('\n');
      }
      process.stdout.write(`\r  ${phase}: ${detail}`.padEnd(80));
    }, {
      slaveName: displayName,
      confirm: async (preview) => {
        process.stdout.write('\n\n');
        console.log(formatLabelPreview(preview).join('\n'));
        console.log(`  preview ${preview.imagePath}`);
        console.log('');
        return 'ok';
      },
    });
    process.stdout.write('\n');

    console.log('\nPhone recording check:');
    for (const line of PHONE_VALIDATION_INSTRUCTIONS) console.log(`  ${line}`);
    const readline = await import('node:readline/promises');
    const ready = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      await ready.question('  Start recording, then press Enter: ');
    } finally {
      ready.close();
    }

    let validationChoice: TimerValidationChoice = 'reject';
    for (;;) {
      try {
        console.log('Capturing the running-to-FREEZE transition ...');
        const imagePath = await captureTimerValidation(pb, cam.index);
        spawn('open', ['-g', imagePath], { stdio: 'ignore' }).on('error', () => {});
        console.log(`  preview ${imagePath}`);
        console.log('  Verify the transition in your phone recording.');
        console.log('  Final frozen equality alone is not enough.');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          console.log(`  [m] ${VALIDATION_LABELS.match}`);
          console.log(`  [r] ${VALIDATION_LABELS.reject}`);
          console.log(`  [s] ${VALIDATION_LABELS.override}`);
          const answer = (await rl.question(
            '  Choose m, r, or s: ',
          )).trim().toLowerCase();
          validationChoice =
            answer === 'm' ? 'match' : answer === 's' ? 'override' : 'reject';
        } finally {
          rl.close();
        }
        break;
      } catch (error) {
        console.error(`Timer snapshot failed: ${(error as Error).message}`);
        const readline = await import('node:readline/promises');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answer = (await rl.question(
            '  [t]ry snapshot again · [s]ave anyway · [c]ancel: ',
          )).trim().toLowerCase();
          if (answer === 't') continue;
          validationChoice = answer === 's' ? 'override' : 'reject';
        } finally {
          rl.close();
        }
        break;
      }
    }

    if (!shouldSaveValidation(validationChoice)) {
      console.log('Calibration not saved; the previous offset is unchanged.');
      return;
    }

    c.offsets[displayName] = Math.round(r.offsetMs);
    cfgStore.save(c);
    console.log(`\nsaved ${displayName}: ${r.offsetMs >= 0 ? '+' : ''}${Math.round(r.offsetMs)} ms`);
    console.log(`  residual ${r.residualMs >= 0 ? '+' : ''}${r.residualMs}ms  spill ${r.spillRatio.toFixed(1)}x  condition ${r.condition.toFixed(1)}`);
    console.log(`  code r=${r.projectorR.toFixed(2)}/${r.screenR.toFixed(2)}  ${r.logPath}`);
  } finally {
    await pb.cleanup();
  }
}

async function discover(): Promise<void> {
  console.log('Scanning the network (about 20s) ...\n');

  // mDNS for names, a port sweep for truth. Neither alone is reliable: mDNS is
  // bursty and some receivers do not advertise what they run, while a port
  // sweep knows addresses but not friendly names.
  // Sequenced deliberately: running the sweep alongside the dns-sd subprocesses
  // made it come back empty. The sweep is fast, so there is nothing to gain.
  const selfIp = lanIp();
  let scan = await scanSubnet();
  if (scan.size === 0) scan = await scanSubnet(undefined, { concurrency: 64, timeoutMs: 1500 });
  const [castNames, airplayNames] = await Promise.all([
    browse('_googlecast._tcp', 8),
    browse('_airplay._tcp', 8),
  ]);

  const hosts = new Map<string, Host>();
  for (const [ip, ports] of scan) hosts.set(ip, { ip, ports });

  for (const [names, type] of [[castNames, '_googlecast._tcp'], [airplayNames, '_airplay._tcp']] as const) {
    for (const name of names) {
      const svc = await resolveSvc(name, type, 4);
      // Our own machine advertises AirPlay too, and resolves to loopback.
      if (!svc.ip || svc.ip.startsWith('127.') || svc.ip === selfIp) continue;
      const h = hosts.get(svc.ip) ?? { ip: svc.ip, ports: new Set<number>() };
      h.name = name;
      h.model ??= svc.txt.md;
      h.friendly ??= svc.txt.fn;
      hosts.set(svc.ip, h);
    }
  }

  // The broad sweep is fast but lossy -- a single 700ms probe across 1000 targets
  // drops hosts intermittently. Re-probe just the handful we found, patiently,
  // so the reported port state is trustworthy.
  await Promise.all(
    [...hosts.values()].map(async (h) => {
      const results = await Promise.all(
        Object.values(SIGNATURE_PORTS).map(async (p) => [p, await probePort(h.ip, p, 2000)] as const),
      );
      h.ports = new Set(results.filter(([, open]) => open).map(([p]) => p));
    }),
  );

  const byRole = { projector: [] as Host[], 'airplay-receiver': [] as Host[], kodi: [] as Host[], unknown: [] as Host[] };
  for (const h of hosts.values()) byRole[classify(h)].push(h);

  const portList = (h: Host): string =>
    Object.entries(SIGNATURE_PORTS)
      .map(([n, p]) => `${n}:${p} ${h.ports.has(p) ? 'OPEN' : '-'}`)
      .join('  ');

  console.log('Projector:');
  if (byRole.projector.length === 0) console.log('  not found');
  for (const h of byRole.projector) {
    const model = h.model === 'D2333' ? ' [Nebula Mars 3]' : h.model ? ` [${h.model}]` : '';
    console.log(`  ${h.friendly ?? h.name ?? h.ip}${model}`);
    console.log(`    ${h.ip}`);
    console.log(`    ${portList(h)}`);
    if (h.ports.has(SIGNATURE_PORTS.kodiHttp)) {
      console.log(`    ready:  npm run duet -- play <file> --kodi ${h.ip}`);
    } else {
      console.log('    Kodi is not listening. Open Kodi on the projector, raise the settings');
      console.log('    level to Standard, and enable Settings > Services > Control.');
    }
  }

  console.log('\nAirPlay receivers:');
  if (byRole['airplay-receiver'].length === 0) console.log('  none found');
  for (const h of byRole['airplay-receiver']) {
    console.log(`  ${h.friendly ?? h.name ?? h.ip}`);
    console.log(`    ${h.ip}`);
    console.log(`    ${portList(h)}`);
    if (!h.name) {
      // Ports open but nothing on Bonjour: macOS will not offer it as a target.
      console.log('    Serving AirPlay, but not advertising _airplay._tcp on this network,');
      console.log('    so macOS will not list it in Screen Mirroring. Check the receiver\'s');
      console.log('    default mode setting (AirPlay vs Miracast).');
    }
  }

  if (byRole.unknown.length > 0) {
    console.log('\nOther hosts with interesting ports:');
    for (const h of byRole.unknown) console.log(`  ${h.ip}  ${portList(h)}`);
  }
}

async function sim(args: Args): Promise<void> {
  const skewPpm = num(args.skew, 40);
  const latency = num(args.latency, 30) / 1000;
  console.log(`Simulating: master free-running, slave ${skewPpm}ppm off, ${latency * 1000}ms control latency.\n`);

  const master = new FakePlayer({
    name: 'sim-master',
    latency,
    jitter: num(args.jitter, 20) / 1000,
    quantize: num(args.quantize, 1) / 1000,
    supportsRate: false,
    stallEvery: num(args['stall-every'], 0) || undefined,
    stallFor: num(args['stall-for'], 1.5) || undefined,
    reportCache: args['no-cache-report'] !== true,
  });
  const slave = new FakePlayer({
    name: 'sim-slave',
    clockFactor: 1 + skewPpm / 1e6,
    latency: 0.002,
    jitter: 0.001,
    // Start deliberately wrong so you can watch it converge.
    startAt: 0.8,
  });

  const logPath = args['no-log'] === true ? undefined : `logs/sim-${Date.now()}.csv`;
  const config = {
    ...DEFAULTS,
    kp: num(args.kp, DEFAULTS.kp),
    ki: num(args.ki, DEFAULTS.ki),
    deadband: num(args.deadband, DEFAULTS.deadband * 1000) / 1000,
  };
  const session = new Session({
    master, slave, offsetMs: num(args.offset, 0), pollHz: num(args.pollHz, 4), logPath, config,
    mirrorStalls: args['no-mirror-stalls'] !== true,
  });
  if (logPath) console.log(`log: ${logPath}\n`);
  // Go through playBoth, not the players directly: it is what marks the session
  // as intending to play, which the stall mirroring keys off.
  await session.playBoth();
  const render = setInterval(() => process.stdout.write('\r' + session.statusLine().padEnd(120)), 100);
  setTimeout(() => {
    clearInterval(render);
    console.log(`\n\ndone. ${session.stalls} stall(s) mirrored.`);
    process.exit(0);
  }, num(args.seconds, 60) * 1000);
  await session.run();
}

async function selftest(args: Args): Promise<void> {
  const file = args._[1];
  if (!file) throw new Error('usage: duet selftest <file>');
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`No such file: ${path}`);

  const server = await serveFile(path, { port: num(args.port, 8099) });
  console.log(`Serving ${path}\n     as ${server.url}\n`);

  // The slave deliberately pulls over HTTP so the media server's range handling
  // is exercised by real seeks, exactly as the projector will exercise it.
  const master = new MpvPlayer({
    source: path,
    fullscreen: false,
    audio: false,
    title: 'duet MASTER (local file)',
    extraArgs: ['--geometry=640x360+40+80', '--ontop=no'],
  });
  const slave = new MpvPlayer({
    source: server.url,
    fullscreen: false,
    audio: false,
    title: 'duet SLAVE (over HTTP)',
    extraArgs: ['--geometry=640x360+700+80', '--ontop=no'],
  });

  console.log('Launching two mpv windows ...');
  await master.start();
  await slave.start();

  const logPath = `logs/selftest-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  const session = new Session({ master, slave, offsetMs: num(args.offset, 0), pollHz: 2, logPath });
  console.log(`Drift log: ${logPath}\n`);

  await session.playBoth();
  const render = setInterval(() => process.stdout.write('\r' + session.statusLine().padEnd(110)), 100);
  const cleanup = async (): Promise<void> => {
    clearInterval(render);
    await session.stop();
    process.stdout.write('\n');
    await Promise.allSettled([master.close(), slave.close(), server.close()]);
  };
  setupKeys(session, cleanup);

  const seconds = num(args.seconds, 60);
  setTimeout(() => { void cleanup().then(() => process.exit(0)); }, seconds * 1000);
  await session.run();
}

async function play(args: Args): Promise<void> {
  const file = args._[1];
  if (!file) throw new Error('usage: duet play <file> --kodi <host>');
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`No such file: ${path}`);

  const kodiArgs = kodiArgsFrom(args);
  const windowed = args.windowed === true;
  const screen = num(args.screen, windowed ? 0 : 1);

  // Check the display before touching the projector: landing silently on the
  // built-in panel looks exactly like the flag being ignored.
  let displayName: string | undefined;
  if (!windowed) {
    const ds = await listDisplays();
    if (screen >= ds.length) {
      console.error(
        `\n--screen ${screen} was requested, but macOS reports ` +
        `${ds.length} display${ds.length === 1 ? '' : 's'}:\n\n${describeDisplays(ds)}\n${AIRPLAY_HELP}\n`,
      );
      process.exitCode = 1;
      return;
    }
    displayName = ds[screen]?.name;
    console.log(`Slave display: ${displayName ?? `screen ${screen}`}`);
  }

  const cfg = cfgStore.load();
  const storedOffset = displayName ? cfg.offsets[displayName] : undefined;
  const offsetMs = args.offset !== undefined ? num(args.offset, 0) : (storedOffset ?? 0);
  if (storedOffset !== undefined && args.offset === undefined) {
    console.log(`Using stored offset for ${displayName}: ${storedOffset >= 0 ? '+' : ''}${storedOffset} ms`);
  }

  const logPath = args['no-log'] === true
    ? undefined
    : `logs/drift-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;

  const pb = await startPlayback({
    file: path,
    mode: 'both',
    kodiHost: kodiArgs.host,
    kodiPort: kodiArgs.port,
    kodiUser: kodiArgs.username,
    kodiPass: kodiArgs.password,
    screen,
    windowed,
    offsetMs,
    mirrorHeight: windowed ? undefined : mirrorScaleHeight(cfg),
    startAt: num(args.start, 0),
    port: num(args.port, 8099),
    // Kodi's position only refreshes in ~205ms steps, so the estimator is
    // averaging down quantisation noise. Polling faster genuinely helps:
    // measured 10.5ms mean error at 2Hz vs 4.1ms at 8Hz, and each RPC is ~8ms.
    pollHz: num(args['poll-hz'], 8),
    mirrorStalls: args['no-mirror-stalls'] !== true,
    logPath,
    onProgress: (m) => console.log(m),
  });
  const { session } = pb;

  console.log(`\nBoth loaded and paused. Starting playback.${logPath ? `\nDrift log: ${logPath}` : ''}\n`);
  // Capturing during the real session matters: measuring the mirror on its own
  // misses the contention with the projector's stream on the same radio.
  const airplay = args['airplay-stats'] === true ? captureAirPlayStats(0) : undefined;
  await sleep(0.5);
  await session.playBoth();

  const render = setInterval(() => process.stdout.write('\r' + session.statusLine().padEnd(120)), 100);
  const cleanup = async (): Promise<void> => {
    clearInterval(render);
    process.stdout.write('\n');
    await pb.cleanup();
  };
  setupKeys(session, cleanup);

  const limit = num(args.seconds, 0);
  if (limit > 0) setTimeout(() => { void cleanup().then(() => process.exit(0)); }, limit * 1000);

  await session.run();
  if (session.stopReason) console.log(`\n${session.stopReason}`);
  if (session.stalls > 0) {
    console.log(`${session.stalls} master stall${session.stalls === 1 ? '' : 's'} mirrored onto the slave.`);
  }

  if (displayName && args.offset === undefined) {
    const finalOffset = Math.round(session.offsetMs);
    if (finalOffset !== (storedOffset ?? 0)) {
      cfg.offsets[displayName] = finalOffset;
      cfgStore.save(cfg);
      console.log(`Saved offset for ${displayName}: ${finalOffset >= 0 ? '+' : ''}${finalOffset} ms`);
    }
  }

  await cleanup();
  if (airplay) {
    console.log('\nAirPlay pipeline during this session:');
    console.log(formatAirPlayStats(await airplay.stop()));
  }
}

function setupKeys(session: Session, cleanup: () => Promise<void>): void {
  if (!process.stdin.isTTY) return;
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();

  let paused = false;
  process.stdin.on('keypress', (_str, key: { name?: string; ctrl?: boolean; sequence?: string }) => {
    void (async () => {
      if (key.ctrl && key.name === 'c') {
        await shutdown();
      } else if (key.name === 'q') {
        await cleanup();
        process.exit(0);
      } else if (key.name === 'space') {
        paused = !paused;
        if (paused) await session.pauseBoth();
        else await session.playBoth();
      } else if (key.name === 'r') {
        await session.resync();
      } else if (key.name === 'left') {
        session.nudgeOffsetMs(-10);
      } else if (key.name === 'right') {
        session.nudgeOffsetMs(10);
      } else if (key.sequence === ',') {
        session.nudgeOffsetMs(-100);
      } else if (key.sequence === '.') {
        session.nudgeOffsetMs(100);
      }
    })();
  });
}

main().catch((e: Error) => {
  // A shutdown in progress tears down mid-flight work; those errors are noise.
  if (isShuttingDown()) return;
  console.error(`\nerror: ${e.message}`);
  process.exit(1);
});
