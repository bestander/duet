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
import { ensureDriftTimerClips, ensureOpticalClips } from './optical/clip.js';
import { LATENCY_MENU, driftCheckOffset, shouldRewindTimer } from './latency.js';
import { listCameras, resolveCamera } from './optical/camera.js';
import { confirmCameraFraming } from './optical/framing.js';
import {
  captureTimerValidation,
  measureOptical,
  OpticalCancelled,
} from './optical/run.js';
import { formatLabelPreview } from './optical/preview.js';
import {
  PHONE_VALIDATION_INSTRUCTIONS,
  VALIDATION_LABELS,
  shouldSaveValidation,
  type TimerValidationChoice,
} from './optical/validation.js';
import { spawn } from 'node:child_process';
import { startPlayback, type BothPlayback } from './playback.js';
import type { Player } from './players/types.js';
import { KodiPlayer } from './players/kodi.js';
import { fmtTime, now } from './clock.js';
import { driftBar } from './session.js';
import { pickPlexFile, signOut } from './plex/ui.js';
import { runNetworkTest, formatNettestReport } from './nettest/run.js';
import { resolvePlaybackFile, resolvePlaybackTracks } from './prepare.js';
import { mirrorScaleHeight, describeMirrorScale } from './mirror.js';
import { discoverKodiHosts, pingKodiHost, saveKodiHost } from './kodi-discover.js';

const OFFSET_UNSET = 'not calibrated';

// ---------------------------------------------------------------- devices

/** Find Kodi hosts on the network, so the user never types an IP. */
async function findKodiHosts(c: Config): Promise<Host[]> {
  const ips = await discoverKodiHosts(c, { clearStale: false });
  return ips.map((ip) => ({ ip, ports: new Set([SIGNATURE_PORTS.kodiHttp]) }));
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
    const saved = c.kodiHost.split(':')[0]!;
    if (await pingKodiHost(c, c.kodiHost)) {
      host = saved;
    } else {
      delete c.kodiHost;
      cfgStore.save(c);
    }
  }
  if (!host) {
    candidates = await findKodiHosts(c);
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

function formatDeviceStatus(found: Located, host?: string): string {
  const h = host ?? found.host;
  let projector: string;
  if (h) projector = `Projector ✓ ${h}`;
  else if (found.candidates.length > 1) {
    projector = `Projector · ${found.candidates.length} found — pick one`;
  } else projector = 'Projector ✗ not found';

  const screen = found.display
    ? `Screen ✓ ${found.display.name}`
    : 'Screen ✗ not found';
  return `${projector}  ·  ${screen}`;
}

function formatPlanStatus(plan: PlaybackPlan): string {
  if (plan.mode === 'both') return `Both · ${plan.host} · ${plan.display.name}`;
  if (plan.mode === 'projector') return `Projector · ${plan.host}`;
  return `Screen · ${plan.display.name}`;
}

export type PlaybackPlan =
  | { mode: 'both'; host: string; display: { index: number; name: string } }
  | { mode: 'projector'; host: string }
  | { mode: 'screen'; display: { index: number; name: string } };

async function pickProjectorHost(
  c: Config,
  found: Located,
  hooks?: { suspendUi?: () => void; resumeUi?: () => void; onHost?: (host: string) => void },
): Promise<string | null> {
  let host = found.host;
  if (!host && found.candidates.length > 1) {
    hooks?.suspendUi?.();
    const pick = await select('Which device is the projector?',
      found.candidates.map((h) => ({
        label: h.friendly ?? h.name ?? h.ip,
        value: h.ip,
        hint: `${h.ip}${h.model === 'D2333' ? '  Nebula Mars 3' : ''}`,
      })));
    hooks?.resumeUi?.();
    if (pick === null) return null;
    host = pick;
  }
  if (host && host !== c.kodiHost) { await saveKodiHost(c, host); }
  if (host) hooks?.onHost?.(host);
  return host ?? null;
}

/**
 * Pick where to play: both devices, projector only, or second screen only.
 * When only one device is available, offers to play on it or check again.
 */
async function resolvePlaybackPlan(
  c: Config,
  prelocated?: Promise<Located>,
  hooks?: {
    onLocated?: (found: Located, host?: string) => void;
    suspendUi?: () => void;
    resumeUi?: () => void;
  },
): Promise<PlaybackPlan | null> {
  let pending: Promise<Located> | undefined = prelocated ?? locateWithBusy(c);

  for (;;) {
    const found = await (pending ?? locateWithBusy(c));
    pending = undefined;
    hooks?.onLocated?.(found);

    const host = await pickProjectorHost(c, found, {
      ...hooks,
      onHost: (h) => hooks?.onLocated?.(found, h),
    });
    if (host === null && found.candidates.length > 1) return null;

    const hasProjector = !!host;
    const hasScreen = !!found.display;

    if (hasProjector && hasScreen) {
      hooks?.suspendUi?.();
      const choice = await select('Where to play?', [
        {
          label: 'Both screens',
          value: 'both',
          hint: `${host} · ${found.display!.name}`,
        },
        { label: 'Projector only', value: 'projector', hint: host! },
        { label: 'Second screen only', value: 'screen', hint: found.display!.name },
      ], { footer: '↑↓ move · enter select · esc back' });
      hooks?.resumeUi?.();
      if (choice === null) return null;
      if (choice === 'both') return { mode: 'both', host: host!, display: found.display! };
      if (choice === 'projector') return { mode: 'projector', host: host! };
      return { mode: 'screen', display: found.display! };
    }

    if (hasProjector || hasScreen) {
      const lines: string[] = ['', formatDeviceStatus(found, host ?? undefined), ''];
      if (!hasProjector) {
        lines.push(dim('  Projector:'), ...KODI_HELP.map(dim), '');
      }
      if (!hasScreen) {
        lines.push(dim('  Second screen:'), ...SCREEN_HELP.map(dim), '');
      }

      const items: Array<Item<string>> = [];
      if (hasProjector) {
        items.push({ label: 'Play on projector', value: 'projector', hint: host! });
      }
      if (hasScreen) {
        items.push({ label: 'Play on second screen', value: 'screen', hint: found.display!.name });
      }
      items.push({ label: 'Check again', value: 'retry' });
      items.push({ label: 'Back to menu', value: 'back' });

      const title = hasProjector ? 'Second screen not found' : 'Projector not found';
      hooks?.suspendUi?.();
      const choice = await select(title + lines.join('\n'), items, {
        footer: 'play on what you have, or fix the missing device and check again',
      });
      hooks?.resumeUi?.();
      if (choice === null || choice === 'back') return null;
      if (choice === 'retry') { pending = locateWithBusy(c); continue; }
      if (choice === 'projector') return { mode: 'projector', host: host! };
      return { mode: 'screen', display: found.display! };
    }

    const lines: string[] = [''];
    lines.push(`  ${yellow('✗')} Projector      not found`);
    lines.push(`  ${yellow('✗')} Second screen  not found`);
    lines.push('');
    lines.push(dim('  Projector:'), ...KODI_HELP.map(dim), '');
    lines.push(dim('  Second screen:'), ...SCREEN_HELP.map(dim), '');

    hooks?.suspendUi?.();
    const again = await select('Devices not ready' + lines.join('\n'), [
      { label: 'Check again', value: 'retry' },
      { label: 'Back to menu', value: 'back' },
    ], { footer: 'fix the above, then check again' });
    hooks?.resumeUi?.();
    if (again !== 'retry') return null;
    pending = locateWithBusy(c);
  }
}

async function locateWithBusy(c: Config): Promise<Located> {
  const busy = showBusy('Sync playback devices', [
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
  hooks?: { onLocated?: (found: Located, host?: string) => void },
): Promise<{ host: string; display: { index: number; name: string } } | null> {
  let pending: Promise<Located> | undefined = prelocated ?? locateWithBusy(c);

  for (;;) {
    const found = await (pending ?? locateWithBusy(c));
    pending = undefined;
    hooks?.onLocated?.(found);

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
      hooks?.onLocated?.(found, host);
    }

    if (host && host !== c.kodiHost) { await saveKodiHost(c, host); }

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
async function transport(pb: BothPlayback, opts: { title: string; subtitle: string; calibrating: boolean }): Promise<TransportResult> {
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
async function playbackScreen(
  pb: BothPlayback,
  title: string,
  subtitle: string,
  opts?: { loopRewind?: boolean },
): Promise<number> {
  const { session } = pb;
  void session.run();
  await session.playBoth();

  let paused = false;
  let scrub: Scrub | null = null;
  const COMMIT_AFTER = 0.28;

  for (;;) {
    const s = session.summary;
    if (s) paused = s.paused;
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

    if (
      opts?.loopRewind &&
      !scrub &&
      !paused &&
      s &&
      shouldRewindTimer(s.masterPos, session.durationSec ?? 0)
    ) {
      await session.seekBoth(0);
      await session.playBoth();
      continue;
    }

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

/**
 * Simple transport for single-device playback — no sync offset or drift bar.
 */
async function soloPlaybackScreen(
  player: Player,
  cleanup: () => Promise<void>,
  title: string,
  subtitle: string,
  opts: { throughputMbps?: () => number } = {},
): Promise<void> {
  await player.play();

  let paused = false;
  let scrub: Scrub | null = null;
  let pos = 0;
  let duration: number | undefined;
  let cachePercent: number | undefined;
  const COMMIT_AFTER = 0.28;

  for (;;) {
    const st = await player.getState().catch(() => null);
    if (st) {
      if (st.duration) duration = st.duration;
      cachePercent = st.cachePercent;
      if (!scrub) pos = st.pos;
      paused = !st.playing;
    }

    const state = scrub ? yellow('SEEK  ') : paused ? 'PAUSED' : green('play  ');
    const mbps = opts.throughputMbps?.();
    const stats = [
      `  ${state}  ${fmtTime(pos)}` +
        (duration ? dim(` / ${fmtTime(duration)}`) : ''),
      dim(
        (cachePercent !== undefined ? `buffer ${cachePercent.toFixed(0)}%   ` : '') +
        (mbps !== undefined ? `${mbps.toFixed(1)} Mbps` : ''),
      ),
    ];

    paint([
      bold(`  ${title}`),
      dim(`  ${subtitle}`),
      dim('  space pause · ← → seek 30s (hold to accelerate) · q quit'),
      '',
      ...stats,
      '',
      '  ' + progressBar(pos, duration, width() - 4, fmtTime),
      '',
    ]);

    const key = await readKey(80);

    if (scrub && now() - scrub.lastAt > COMMIT_AFTER) {
      const target = scrub.target;
      scrub = null;
      await player.seek(target);
      if (!paused) await player.play();
      continue;
    }
    if (!key) continue;

    if (key.name === 'left' || key.name === 'right') {
      if (!scrub) {
        scrub = { target: pos, repeats: 0, lastAt: now() };
        await player.pause();
      }
      const step = seekStep(scrub.repeats);
      const max = duration ? duration - 2 : Number.MAX_SAFE_INTEGER;
      scrub.target = Math.min(max, Math.max(0, scrub.target + (key.name === 'right' ? step : -step)));
      scrub.repeats++;
      scrub.lastAt = now();
    } else if (key.name === 'space') {
      paused = !paused;
      if (paused) await player.pause(); else await player.play();
    } else if (key.name === 'q' || key.name === 'escape') break;
  }

  await cleanup();
}

// ---------------------------------------------------------------- flows

async function startMoviePlayback(
  c: Config,
  file: string,
  locating: Promise<Located>,
): Promise<void> {
  const prog = new StepProgress(basename(file), [
    { id: 'prepare', label: 'Check file' },
    { id: 'devices', label: 'Find devices' },
    { id: 'playback', label: 'Start playback' },
  ]);
  prog.start();

  let playFile: string | null = null;
  try {
    prog.go('prepare');
    playFile = await resolvePlaybackFile(c, file, {
      onProgress: (d) => prog.detail('prepare', d),
      suspendUi: () => prog.stop(),
      resumeUi: () => prog.start(),
    });
    if (!playFile) {
      prog.failActive('Cancelled');
      return;
    }

    const resolvedTracks = await resolvePlaybackTracks(playFile, {
      onProgress: (d) => prog.detail('prepare', d),
      suspendUi: () => prog.stop(),
      resumeUi: () => prog.start(),
    });
    if (!resolvedTracks) {
      prog.failActive('Cancelled');
      return;
    }
    prog.done('prepare', basename(playFile));

    prog.go('devices', 'Scanning ...');
    void locating.then((found) => prog.detail('devices', formatDeviceStatus(found)));
    const plan = await resolvePlaybackPlan(c, locating, {
      onLocated: (found, host) => prog.detail('devices', formatDeviceStatus(found, host)),
      suspendUi: () => prog.stop(),
      resumeUi: () => prog.start(),
    });
    if (!plan) {
      prog.failActive('Cancelled');
      return;
    }
    prog.done('devices', formatPlanStatus(plan));

    const mirrorHeight = mirrorScaleHeight(c);
    const mirrorNote = describeMirrorScale(mirrorHeight);

    prog.go('playback');
    switch (plan.mode) {
      case 'both': {
        const pb = await startPlayback({
          file: playFile,
          mode: 'both',
          kodiHost: plan.host,
          kodiPort: c.kodiPort,
          kodiUser: c.kodiUser,
          kodiPass: c.kodiPass,
          screen: plan.display.index,
          offsetMs: c.offsets[plan.display.name] ?? 0,
          mirrorHeight,
          tracks: resolvedTracks.choice,
          mediaTracks: resolvedTracks.media,
          logPath: `logs/drift-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`,
          onProgress: (m) => prog.detail('playback', m),
        });
        prog.done('playback', mirrorNote);
        prog.stop();

        const { display } = plan;
        const offset = c.offsets[display.name];
        const finalOffset = Math.round(await playbackScreen(
          pb,
          basename(playFile),
          offset === undefined
            ? `${display.name}  ·  mirror ${mirrorNote}  ·  ${yellow('not calibrated')} — ↑↓ to adjust`
            : `${display.name}  ·  mirror ${mirrorNote}  ·  offset ${offset >= 0 ? '+' : ''}${offset}ms`,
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
        break;
      }
      case 'projector': {
        const pb = await startPlayback({
          file: playFile,
          mode: 'projector',
          kodiHost: plan.host,
          kodiPort: c.kodiPort,
          kodiUser: c.kodiUser,
          kodiPass: c.kodiPass,
          tracks: resolvedTracks.choice,
          mediaTracks: resolvedTracks.media,
          onProgress: (m) => prog.detail('playback', m),
        });
        prog.done('playback');
        prog.stop();
        await soloPlaybackScreen(
          pb.kodi,
          () => pb.cleanup(),
          basename(playFile),
          `Projector · ${plan.host}`,
          { throughputMbps: () => pb.server.throughputBps() / 1e6 },
        );
        break;
      }
      case 'screen': {
        const pb = await startPlayback({
          file: playFile,
          mode: 'screen',
          screen: plan.display.index,
          mirrorHeight,
          tracks: resolvedTracks.choice,
          mediaTracks: resolvedTracks.media,
          onProgress: (m) => prog.detail('playback', m),
        });
        prog.done('playback', mirrorNote);
        prog.stop();
        await soloPlaybackScreen(
          pb.mpv,
          () => pb.cleanup(),
          basename(playFile),
          `${plan.display.name}  ·  ${mirrorNote}`,
        );
        break;
      }
    }
  } catch (e) {
    prog.failActive((e as Error).message);
    await pause('Could not start', [(e as Error).message]);
  }
}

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

  await startMoviePlayback(c, file, locating);
}

async function playFromPlex(c: Config): Promise<void> {
  const locating = locateDevices(c).catch((): Located => ({ candidates: [], displays: [] }));
  const file = await pickPlexFile(c);
  if (!file) { void locating; return; }
  await startMoviePlayback(cfgStore.load(), file, locating);
}

async function plexMenu(c: Config): Promise<void> {
  const items: Array<Item<string>> = [
    {
      label: 'Download and play',
      value: 'download',
      hint: c.plex?.token ? 'browse library' : 'sign in first',
    },
  ];
  if (c.plex?.token) {
    items.push({
      label: 'Sign out',
      value: 'signout',
      hint: c.plex.email ?? c.plex.username,
    });
  }
  const choice = await select('Download from Plex', items, {
    footer: '↑↓ move · enter select · esc back',
  });
  if (choice === 'download') await playFromPlex(c);
  else if (choice === 'signout') {
    signOut(c);
    await pause('Signed out', [dim('Plex token removed from config.')]);
  }
}

async function testLatency(c: Config): Promise<void> {
  const ds = await listDisplays();
  const screen = c.screen ?? (ds.length > 1 ? 1 : 0);
  const name = ds[screen]?.name;
  const offset = name ? c.offsets[name] : undefined;
  const choice = await select(LATENCY_MENU.title, [
    {
      label: LATENCY_MENU.sync,
      value: 'sync',
      hint: offset !== undefined ? `${name}: ${offset >= 0 ? '+' : ''}${offset}ms` : (name ?? OFFSET_UNSET),
    },
    {
      label: LATENCY_MENU.drift,
      value: 'drift',
      hint: '60s timers, saved offset, does not save',
    },
    { label: LATENCY_MENU.network, value: 'net', hint: '5 GHz, Kodi, HTTP, AirPlay' },
    { label: LATENCY_MENU.back, value: 'back' },
  ], { footer: '↑↓ move · enter select · esc back' });
  if (choice === null || choice === 'back') return;
  if (choice === 'sync') return syncDevices(c);
  if (choice === 'drift') return verifyPlaybackDrift(c);
  return testNetwork(c);
}

async function verifyPlaybackDrift(c: Config): Promise<void> {
  const devices = await deviceGate(c);
  if (!devices) return;
  const { host, display } = devices;
  const applied = driftCheckOffset(c, display.name);

  await pause(LATENCY_MENU.drift, [
    `  Projector    ${host}`,
    `  Second screen ${display.name}  (--screen ${display.index})`,
    `  Offset       ${applied.calibrated
      ? `${applied.offsetMs >= 0 ? '+' : ''}${applied.offsetMs} ms`
      : OFFSET_UNSET}`,
    '',
    '  Both screens play matching timers with the saved offset and live correction.',
    '  If the numbers stay together, the current sync is holding.',
    '  A rewind near 60 seconds is expected and is not drift.',
    '',
    dim('  Quit does not change the stored offset.'),
  ], 'press any key to start');

  const prog = new StepProgress(LATENCY_MENU.drift, [
    { id: 'clip', label: 'Timer clips' },
    { id: 'players', label: 'Open on both screens' },
  ]);
  prog.start();
  let pb: BothPlayback | undefined;
  try {
    prog.go('clip');
    const clips = await ensureDriftTimerClips((m) => prog.detail('clip', m));
    prog.done('clip', 'ready');
    prog.go('players', 'starting');
    pb = await startPlayback({
      file: clips.projector,
      projectorFile: clips.projector,
      screenFile: clips.screen,
      mode: 'both',
      kodiHost: host,
      kodiPort: c.kodiPort,
      kodiUser: c.kodiUser,
      kodiPass: c.kodiPass,
      screen: display.index,
      offsetMs: applied.offsetMs,
      mirrorHeight: mirrorScaleHeight(c),
      onProgress: (m) => prog.detail('players', m),
    });
    prog.done('players', 'loaded');
    prog.stop();
    await playbackScreen(
      pb,
      LATENCY_MENU.drift,
      applied.calibrated
        ? `${display.name}  ·  offset ${applied.offsetMs >= 0 ? '+' : ''}${applied.offsetMs}ms  ·  matching timers = holding; rewind is not drift`
        : `${display.name}  ·  ${OFFSET_UNSET}  ·  matching timers = holding; rewind is not drift`,
      { loopRewind: true },
    );
  } catch (e) {
    prog.stop();
    if (pb) await pb.cleanup();
    await pause('Drift check failed', [(e as Error).message]);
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

  const mode = await select('Sync playback devices', [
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
  const listing = showBusy('Sync playback devices', [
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
    'First you will get a camera snapshot of the red projector card and the',
    'green second-screen card so you can confirm both are fully visible.',
    '',
    'Place the screens side by side at the same height. Dim lights.',
    'Turn off projector dynamic contrast / eco / interpolation.',
  ], 'press any key to start');

  const prog = new StepProgress('Sync playback devices', [
    { id: 'clip', label: 'Coded optical clips' },
    { id: 'players', label: 'Open on both screens' },
    { id: 'camera', label: 'Frame both screens' },
    { id: 'label-master', label: 'Label projector' },
    { id: 'label-slave', label: 'Label second screen' },
    { id: 'characterize-projector', label: 'Measure projector spill' },
    { id: 'characterize-screen', label: 'Measure screen signal' },
    { id: 'lock', label: 'Lock playback clocks' },
    { id: 'measure', label: 'Measure coded delay' },
    { id: 'apply', label: 'Apply offset' },
    { id: 'check', label: 'Verify residual' },
    { id: 'timer', label: 'Visual timer check' },
  ]);
  prog.start();
  prog.go('clip', 'checking');

  let pb: BothPlayback | undefined;
  try {
    const clips = await ensureOpticalClips((m) => prog.detail('clip', m));
    prog.done('clip', 'ready');
    prog.go('players', 'starting');

    pb = await startPlayback({
      file: clips.projector,
      projectorFile: clips.projector,
      screenFile: clips.screen,
      mode: 'both',
      kodiHost: host,
      kodiPort: c.kodiPort,
      kodiUser: c.kodiUser,
      kodiPass: c.kodiPass,
      screen: display.index,
      offsetMs: 0,
      mirrorHeight: mirrorScaleHeight(c),
      onProgress: (m) => prog.detail('players', m),
    });
    prog.done('players', 'loaded, paused');

    prog.go('camera', 'take a snapshot');
    const framed = await confirmCameraFraming(pb, cam.index, async (imagePath) => {
      prog.stop();
      spawn('open', ['-g', imagePath], { stdio: 'ignore' }).on('error', () => {});
      const choice = await select(
        'Frame both screens in the camera',
        [
          { label: 'Both screens fully visible — continue', value: 'ok' as const },
          { label: 'Take another snapshot', value: 'refresh' as const },
          { label: 'Cancel', value: 'cancel' as const },
        ],
        { footer: 'side by side · same height · dim lights · Preview: RED projector + GREEN second screen' },
      );
      prog.start();
      if (choice === 'ok') prog.go('camera', 'confirmed');
      else if (choice === 'refresh') prog.go('camera', 'another snapshot');
      else prog.go('camera', 'cancelled');
      return choice ?? 'cancel';
    });
    if (!framed) {
      prog.stop();
      await pb.cleanup();
      return;
    }
    prog.done('camera', 'both visible');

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
        else prog.go('characterize-projector', 'measuring projector spill');
        return choice;
      },
    });
    prog.done('check', `residual ${r.residualMs >= 0 ? '+' : ''}${r.residualMs}ms`);

    prog.stop();
    await pause('Phone recording check', [
      ...PHONE_VALIDATION_INSTRUCTIONS.map((line) => `  ${line}`),
      '',
      dim('  Start recording now, then press any key to begin validation.'),
    ]);
    prog.start();

    let validationChoice: TimerValidationChoice = 'reject';
    for (;;) {
      prog.go('timer', 'capturing running-to-FREEZE transition');
      try {
        const imagePath = await captureTimerValidation(pb, cam.index);
        prog.done('timer', 'preview ready');
        prog.stop();
        spawn('open', ['-g', imagePath], { stdio: 'ignore' }).on('error', () => {});
        validationChoice = await select(
          'Timer validation',
          [
            {
              label: VALIDATION_LABELS.match,
              value: 'match' as const,
              hint: `offset ${r.offsetMs >= 0 ? '+' : ''}${r.offsetMs}ms · residual ${r.residualMs >= 0 ? '+' : ''}${r.residualMs}ms`,
            },
            {
              label: VALIDATION_LABELS.reject,
              value: 'reject' as const,
            },
            {
              label: VALIDATION_LABELS.override,
              value: 'override' as const,
              hint: 'bypass the phone recording check',
            },
          ],
          {
            footer: `Preview: ${imagePath} · verify the transition in your phone recording; ` +
              'final frozen equality alone is not enough',
          },
        ) ?? 'reject';
        break;
      } catch (error) {
        prog.stop();
        const message = (error as Error).message;
        const recovery = await select(
          'Timer snapshot failed',
          [
            { label: 'Retry snapshot', value: 'retry' as const },
            { label: 'Save calibration anyway', value: 'override' as const },
            { label: 'Cancel without saving', value: 'reject' as const },
          ],
          { footer: message },
        );
        if (recovery === 'retry') {
          prog.start();
          continue;
        }
        validationChoice = recovery ?? 'reject';
        break;
      }
    }

    if (!shouldSaveValidation(validationChoice)) {
      await pb.cleanup();
      pb = undefined;
      await pause('Calibration not saved', [
        '  The phone freeze-transition check was rejected.',
        '',
        dim('  Your previously saved offset was not changed.'),
      ]);
      return;
    }

    prog.stop();
    await pb.cleanup();
    pb = undefined;
    c.offsets[display.name] = Math.round(r.offsetMs);
    cfgStore.save(c);
    await pause('Saved', [
      `  ${display.name}: ${green(`${r.offsetMs >= 0 ? '+' : ''}${Math.round(r.offsetMs)} ms`)}`,
      '',
      dim(`  residual ${r.residualMs >= 0 ? '+' : ''}${r.residualMs}ms  ·  spill ${r.spillRatio.toFixed(1)}×  ·  condition ${r.condition.toFixed(1)}`),
      dim(`  code correlation projector ${r.projectorR.toFixed(2)} / screen ${r.screenR.toFixed(2)}`),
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
      dim('  You can retry, or use Sync playback devices → By eye.'),
    ]);
  }
}

async function syncByEye(
  c: Config,
  host: string,
  display: { index: number; name: string },
): Promise<void> {
  await pause('Sync playback devices', [
    `  Projector    ${host}`,
    `  Second screen ${display.name}  (--screen ${display.index})`,
    '',
    'A white bar will sweep across both screens once every ' + SWEEP_SECONDS + 's.',
    'Position both screens so you can see them at the same time, then nudge',
    'until the two bars line up.',
    '',
    dim('  By eye, expect to land within about one frame (~42ms).'),
  ], 'press any key to start');

  const prog = new StepProgress('Sync playback devices', [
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
    mode: 'both',
    kodiHost: host,
    kodiPort: c.kodiPort,
    kodiUser: c.kodiUser,
    kodiPass: c.kodiPass,
    screen: display.index,
    offsetMs: c.offsets[display.name] ?? 0,
    mirrorHeight: mirrorScaleHeight(c),
    onProgress: (m) => prog.detail('players', m),
  });
  prog.done('players', 'loaded');
  prog.stop();

  const r = await transport(pb, {
    title: 'Sync playback devices',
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

async function testNetwork(c: Config): Promise<void> {
  let busy: { stop: () => void } | undefined;
  const showLine = (line: string): void => {
    busy?.stop();
    busy = showBusy('Network test', [
      line,
      dim('AirPlay legs go fullscreen on the second screen.'),
    ]);
  };
  showLine('Checking wifi, projector, HTTP pull, and AirPlay.');
  try {
    const report = await runNetworkTest(c, {
      height: c.nettest?.height,
      onProgress: showLine,
      suspendUi: () => { busy?.stop(); busy = undefined; },
      resumeUi: showLine,
    });
    busy?.stop();
    await pause(
      report.allOk ? 'Network test' : 'Network test — issues found',
      [
        ...formatNettestReport(report),
        '',
        dim('  If Screen Mirroring dropped during the mirror tests, reconnect from Control Centre.'),
      ],
      'press any key',
    );
  } catch (e) {
    busy?.stop();
    await pause('Network test failed', [(e as Error).message]);
  }
}

// ---------------------------------------------------------------- menu

export async function runApp(): Promise<void> {
  if (!process.stdin.isTTY) {
    console.error('The menu needs an interactive terminal. Use `duet play ...` instead.');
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
          label: 'Download from Plex',
          value: 'plex',
          hint: c.plex?.email ?? (c.plex?.token ? 'signed in' : 'sign in first'),
        },
        {
          label: LATENCY_MENU.title,
          value: 'latency',
          hint: offset !== undefined ? `${name}: ${offset >= 0 ? '+' : ''}${offset}ms` : 'sync, drift check, network',
        },
        { label: 'Quit', value: 'quit' },
      ];

      const title = `duet\n${dim(c.kodiHost ? `projector ${c.kodiHost}` : 'projector not yet found')}`;
      const choice = await select(title, items, { footer: '↑↓ move · enter select · q quit' });

      if (choice === null || choice === 'quit') return;
      if (choice === 'play') await playMovie(c);
      else if (choice === 'plex') await plexMenu(c);
      else if (choice === 'latency') await testLatency(c);
    }
  } finally {
    stopInput();
    clear();
  }
}
