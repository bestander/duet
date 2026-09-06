import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface Display {
  name: string;
  resolution?: string;
  main: boolean;
  mirrored: boolean;
  internal: boolean;
}

interface RawScreen {
  _name?: string;
  _spdisplays_resolution?: string;
  spdisplays_resolution?: string;
  spdisplays_main?: string;
  spdisplays_mirror?: string;
  spdisplays_connection_type?: string;
}

/**
 * Displays macOS currently has, in mpv's `--screen` order.
 *
 * mpv indexes NSScreen.screens, where index 0 is the screen holding the menu
 * bar. system_profiler flags that one as the main display, so put it first and
 * keep the rest in the order reported.
 *
 * An AirPlay receiver only appears here once the user has started mirroring or
 * extending from Control Center -- there is no public API to initiate AirPlay,
 * so sauna cannot do it for them.
 */
export async function listDisplays(): Promise<Display[]> {
  let stdout: string;
  try {
    ({ stdout } = await run('system_profiler', ['SPDisplaysDataType', '-json'], { maxBuffer: 8 << 20 }));
  } catch {
    return [];
  }
  let parsed: { SPDisplaysDataType?: Array<{ spdisplays_ndrvs?: RawScreen[] }> };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    return [];
  }

  const out: Display[] = [];
  for (const gpu of parsed.SPDisplaysDataType ?? []) {
    for (const s of gpu.spdisplays_ndrvs ?? []) {
      out.push({
        name: s._name ?? 'unknown',
        resolution: s._spdisplays_resolution ?? s.spdisplays_resolution,
        main: s.spdisplays_main === 'spdisplays_yes',
        mirrored: s.spdisplays_mirror === 'spdisplays_on',
        internal: s.spdisplays_connection_type === 'spdisplays_internal',
      });
    }
  }
  out.sort((a, b) => Number(b.main) - Number(a.main));
  return out;
}

export function describeDisplays(ds: Display[]): string {
  if (ds.length === 0) return '  (could not enumerate displays)';
  return ds
    .map((d, i) => {
      const tags = [d.main ? 'main' : null, d.mirrored ? 'mirrored' : null, d.internal ? 'built-in' : null]
        .filter(Boolean)
        .join(', ');
      return `  --screen ${i}  ${d.name}${d.resolution ? `  ${d.resolution}` : ''}${tags ? `  [${tags}]` : ''}`;
    })
    .join('\n');
}

export const AIRPLAY_HELP = `
sauna cannot start AirPlay for you -- macOS exposes no API for it. Start it by
hand, then re-run:

  Control Center -> Screen Mirroring -> MB16AWP-F514188B

Then choose how it is used:

  Extended display  the ZenScreen becomes a second screen. Pass --screen 1, and
                    mpv goes fullscreen there while your Mac screen stays free.

  Mirror built-in   the ZenScreen shows a copy of the Mac screen. Leave --screen
                    at 0 (the default); the Mac shows the film too, which is
                    harmless. Use this if macOS does not offer Extend for this
                    receiver.`;
