import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { emitKeypressEvents } from 'node:readline';
import { serveFile } from './media-server.js';
import { MpvPlayer } from './players/mpv.js';
import { KodiPlayer } from './players/kodi.js';
import { FakePlayer } from './players/fake.js';
import { Session } from './session.js';
import { DEFAULTS } from './sync/controller.js';
import { sleep } from './clock.js';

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
sauna -- synchronized dual-screen playback

  sauna play <file.mkv> --kodi <host> [options]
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
      --slave-audio        do not mute the slave (you almost never want this)
      --windowed           do not fullscreen the slave (handy while developing)
      --no-log             skip the CSV drift log

  sauna probe --kodi <host>
      Check that Kodi answers and report its version.

  sauna sim [--skew <ppm>] [--latency <ms>] [--offset <ms>]
      Run the controller against two simulated players. No hardware needed.

Keys while playing:
  space  pause/resume both      r  hard resync slave to master
  <- ->  offset -/+ 10ms        , .  offset -/+ 100ms
  q      quit
`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (!cmd || args.help === true || args.h === true) { console.log(USAGE); return; }

  if (cmd === 'probe') return probe(args);
  if (cmd === 'sim') return sim(args);
  if (cmd === 'play') return play(args);

  console.error(`Unknown command: ${cmd}\n${USAGE}`);
  process.exitCode = 1;
}

function kodiFromArgs(args: Args): KodiPlayer {
  const host = typeof args.kodi === 'string' ? args.kodi : undefined;
  if (!host) throw new Error('--kodi <host> is required (the Mars 3 address)');
  const [h, p] = host.split(':');
  return new KodiPlayer({
    host: h!,
    port: p ? Number(p) : num(args['kodi-port'], 8080),
    username: typeof args['kodi-user'] === 'string' ? args['kodi-user'] : undefined,
    password: typeof args['kodi-pass'] === 'string' ? args['kodi-pass'] : undefined,
  });
}

async function probe(args: Args): Promise<void> {
  const kodi = kodiFromArgs(args);
  console.log(`Probing ${(args.kodi as string)} ...`);
  console.log(`  ${await kodi.ping()}`);
  const players = await kodi.rpc<Array<{ playerid: number; type: string }>>('Player.GetActivePlayers');
  console.log(`  active players: ${players.length ? JSON.stringify(players) : 'none'}`);
  console.log('  OK -- JSON-RPC is reachable.');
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
  const session = new Session({ master, slave, offsetMs: num(args.offset, 0), pollHz: 4, logPath, config });
  if (logPath) console.log(`log: ${logPath}\n`);
  await master.play();
  await slave.play();
  const render = setInterval(() => process.stdout.write('\r' + session.statusLine().padEnd(110)), 100);
  setTimeout(() => { clearInterval(render); console.log('\n\ndone.'); process.exit(0); }, num(args.seconds, 60) * 1000);
  await session.run();
}

async function play(args: Args): Promise<void> {
  const file = args._[1];
  if (!file) throw new Error('usage: sauna play <file> --kodi <host>');
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`No such file: ${path}`);

  const kodi = kodiFromArgs(args);
  const startAt = num(args.start, 0);

  process.stdout.write('Checking Kodi ... ');
  console.log(await kodi.ping());

  const server = await serveFile(path, { port: num(args.port, 8099) });
  console.log(`Serving ${path}\n     as ${server.url}`);

  console.log('Opening on the projector ...');
  await kodi.open(server.url, startAt);
  await kodi.pause();

  console.log('Starting local mpv ...');
  const mpv = new MpvPlayer({
    source: path, // local read: no reason to round-trip our own bytes over wifi
    screen: num(args.screen, 1),
    startAt,
    audio: args['slave-audio'] === true,
    fullscreen: args.windowed !== true,
  });
  await mpv.start();

  const logPath = args.log === false || args['no-log'] === true
    ? undefined
    : `logs/drift-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;

  const session = new Session({
    master: kodi,
    slave: mpv,
    offsetMs: num(args.offset, 0),
    pollHz: 2,
    logPath,
  });

  console.log(`\nBoth loaded and paused. Starting playback.${logPath ? `\nDrift log: ${logPath}` : ''}\n`);
  await sleep(0.5);
  await session.playBoth();

  const render = setInterval(() => process.stdout.write('\r' + session.statusLine().padEnd(110)), 100);
  const cleanup = async (): Promise<void> => {
    clearInterval(render);
    await session.stop();
    process.stdout.write('\n');
    await Promise.allSettled([mpv.close(), kodi.close(), server.close()]);
  };
  setupKeys(session, cleanup);

  await session.run();
  await cleanup();
}

function setupKeys(session: Session, cleanup: () => Promise<void>): void {
  if (!process.stdin.isTTY) return;
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();

  let paused = false;
  process.stdin.on('keypress', (_str, key: { name?: string; ctrl?: boolean; sequence?: string }) => {
    void (async () => {
      if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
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
  console.error(`\nerror: ${e.message}`);
  process.exit(1);
});
