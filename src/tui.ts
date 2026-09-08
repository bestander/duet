import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline';
import { readdirSync, statSync } from 'node:fs';
import { join, resolve, basename, dirname } from 'node:path';
import { shutdown, onShutdown } from './shutdown.js';

export interface Key { name?: string; ctrl?: boolean; shift?: boolean; sequence?: string }

const ESC = '\x1b';
export const clear = (): void => { process.stdout.write(`${ESC}[2J${ESC}[H`); };
export const hideCursor = (): void => { process.stdout.write(`${ESC}[?25l`); };
export const showCursor = (): void => { process.stdout.write(`${ESC}[?25h`); };

/** Terminal width, with a sane floor for very narrow windows. */
export const width = (): number => Math.max(48, process.stdout.columns ?? 80);

/**
 * Repaint without clearing first.
 *
 * A full clear-then-draw flickers badly at 10Hz. Homing the cursor and clearing
 * each line as it is rewritten leaves no blank frame on screen.
 */
export function paint(lines: string[]): void {
  const out = [`${ESC}[H`];
  for (const l of lines) out.push(l, `${ESC}[K`, '\n');
  out.push(`${ESC}[J`); // drop anything left below from a taller previous frame
  process.stdout.write(out.join(''));
}

export const dim = (s: string): string => `${ESC}[2m${s}${ESC}[0m`;
export const bold = (s: string): string => `${ESC}[1m${s}${ESC}[0m`;
export const invert = (s: string): string => `${ESC}[7m${s}${ESC}[0m`;
export const green = (s: string): string => `${ESC}[32m${s}${ESC}[0m`;
export const yellow = (s: string): string => `${ESC}[33m${s}${ESC}[0m`;

let rawActive = false;
let unregisterRestore: (() => void) | undefined;

/**
 * Ctrl-C in raw mode arrives as byte 0x03, not SIGINT, so it must be caught
 * here. This listener stays attached for the whole session -- a per-prompt
 * listener would miss every interrupt that lands while the app is busy doing
 * something other than waiting for a key.
 */
function onAnyKey(_s: string, key: Key): void {
  if (key?.ctrl && key.name === 'c') void shutdown();
}

/** Put the terminal in raw mode once; every prompt below shares it. */
export function startInput(): void {
  if (rawActive || !process.stdin.isTTY) return;
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('keypress', onAnyKey);
  rawActive = true;
  hideCursor();
  unregisterRestore = onShutdown(() => { stopInput(); process.stdout.write('\n'); });
}

export function stopInput(): void {
  if (!rawActive) return;
  process.stdin.off('keypress', onAnyKey);
  process.stdin.setRawMode(false);
  process.stdin.pause();
  rawActive = false;
  showCursor();
  unregisterRestore?.();
  unregisterRestore = undefined;
}

/**
 * Await a single keypress, optionally giving up after `timeoutMs` and
 * returning null. The timeout lets a caller interleave key handling with
 * something else it needs to poll, without leaking listeners.
 *
 * Ctrl-C always exits, from anywhere.
 */
export function readKey(timeoutMs?: number): Promise<Key | null> {
  return new Promise((res) => {
    let timer: NodeJS.Timeout | undefined;
    const onKey = (_s: string, key: Key): void => {
      if (timer) clearTimeout(timer);
      process.stdin.off('keypress', onKey);
      res(key);
    };
    process.stdin.on('keypress', onKey);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => { process.stdin.off('keypress', onKey); res(null); }, timeoutMs);
    }
  });
}

export interface Item<T> {
  label: string;
  value: T;
  hint?: string;
  disabled?: boolean;
}

/**
 * Arrow-key list picker. Returns null if the user backs out.
 *
 * Redraws the whole frame each keystroke -- these lists are short, and a full
 * repaint avoids a class of cursor-positioning bugs that are tedious to chase.
 */
export async function select<T>(
  title: string,
  items: Array<Item<T>>,
  opts: { footer?: string; start?: number } = {},
): Promise<T | null> {
  let i = Math.min(Math.max(0, opts.start ?? 0), Math.max(0, items.length - 1));
  const rows = Math.max(5, (process.stdout.rows ?? 24) - 8);

  for (;;) {
    clear();
    console.log(bold(title) + '\n');
    if (items.length === 0) console.log(dim('  (nothing here)'));

    // Keep the cursor inside a scrolling window for long directories.
    const from = Math.max(0, Math.min(i - Math.floor(rows / 2), items.length - rows));
    const to = Math.min(items.length, Math.max(rows, from + rows));
    if (from > 0) console.log(dim('  ...'));
    for (let n = Math.max(0, from); n < to; n++) {
      const it = items[n]!;
      const text = it.hint ? `${it.label}  ${dim(it.hint)}` : it.label;
      if (n === i) console.log(invert(` ${it.label} `) + (it.hint ? `  ${dim(it.hint)}` : ''));
      else console.log(`  ${it.disabled ? dim(text) : text}`);
    }
    if (to < items.length) console.log(dim('  ...'));
    console.log('\n' + dim(opts.footer ?? '↑↓ move · enter select · esc back'));

    const key = await readKey();
    if (!key) continue;
    if (key.name === 'up' || key.name === 'k') i = (i - 1 + items.length) % items.length;
    else if (key.name === 'down' || key.name === 'j') i = (i + 1) % items.length;
    else if (key.name === 'return' || key.name === 'space') {
      const it = items[i];
      if (it && !it.disabled) return it.value;
    } else if (key.name === 'escape' || key.name === 'q') return null;
  }
}

const VIDEO = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.webm', '.ts', '.m2ts']);
const isVideo = (name: string): boolean => VIDEO.has(name.slice(name.lastIndexOf('.')).toLowerCase());

interface Entry { path: string; label: string; dir: boolean; hint?: string }

function listDir(dir: string): Entry[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const dirs: Entry[] = [];
  const files: Entry[] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (name.startsWith('.')) continue;
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) dirs.push({ path, label: `${name}/`, dir: true });
    else if (isVideo(name)) {
      files.push({ path, label: name, dir: false, hint: `${(st.size / 1e9).toFixed(2)} GB` });
    }
  }
  return [...dirs, ...files];
}

/** Directory walker that only surfaces folders and video files. */
export async function browseForVideo(startDir: string): Promise<string | null> {
  let dir = resolve(startDir);
  let cursor = 0;
  for (;;) {
    const entries = listDir(dir);
    const items: Array<Item<Entry | 'up'>> = [
      { label: '../', value: 'up', hint: dirname(dir) === dir ? '' : basename(dirname(dir)) },
      ...entries.map((e) => ({ label: e.label, value: e, hint: e.hint })),
    ];
    const picked = await select(`Choose movie\n${dim(dir)}`, items, {
      footer: '↑↓ move · enter open/select · ← up a level · esc cancel',
      start: cursor,
    });
    if (picked === null) return null;
    if (picked === 'up') { cursor = 0; dir = dirname(dir); continue; }
    if (picked.dir) { cursor = 0; dir = picked.path; continue; }
    return picked.path;
  }
}

/** Blocking message with a single acknowledgement key. */
export async function pause(title: string, body: string[], footer = 'press any key'): Promise<void> {
  clear();
  console.log(bold(title) + '\n');
  for (const line of body) console.log(line);
  console.log('\n' + dim(footer));
  await readKey();
}

/**
 * A scrub bar with the current time riding the playhead and the total pinned
 * right:
 *
 *   [━━━━━━━ 0:05:35 ──────────────────────────────── 1:29:58]
 */
export function progressBar(
  posSec: number,
  durationSec: number | undefined,
  cols: number,
  fmt: (s: number) => string,
): string {
  const inner = Math.max(20, cols - 2);
  const total = durationSec && durationSec > 0 ? durationSec : undefined;
  const totLabel = total ? fmt(total) : '--:--';
  const curLabel = fmt(Math.max(0, posSec));

  // The total's slot is reserved first; the current time may never overrun it.
  const totStart = inner - totLabel.length - 1;
  const curLen = curLabel.length + 2;
  const frac = total ? Math.min(1, Math.max(0, posSec / total)) : 0;
  const wanted = Math.round(frac * inner) - Math.floor(curLen / 2);
  const curStart = Math.min(Math.max(0, wanted), Math.max(0, totStart - curLen - 1));

  const gap = Math.max(0, totStart - curStart - curLen);
  return (
    '[' +
    green('━'.repeat(curStart)) +
    bold(` ${curLabel} `) +
    dim('─'.repeat(gap)) +
    dim(` ${totLabel}`) +
    ']'
  );
}

/** Encode / download style bar: `[━━━━━━ 42% ────────────────]` */
export function percentBar(pct: number, cols: number): string {
  const inner = Math.max(20, cols - 2);
  const pctLabel = `${Math.min(100, Math.max(0, pct)).toFixed(0)}%`;
  const pctStart = inner - pctLabel.length - 1;
  const filled = Math.round((pct / 100) * inner);
  const barFill = Math.min(Math.max(0, filled), pctStart);
  const gap = Math.max(0, pctStart - barFill);
  return (
    '[' +
    green('━'.repeat(barFill)) +
    dim('─'.repeat(gap)) +
    dim(` ${pctLabel}`) +
    ']'
  );
}

const SPIN = ['|', '/', '-', '\\'] as const;

/**
 * Full-screen spinner for a long wait with no steps yet (device discovery).
 * Stop it before any other prompt, or the interval will keep painting over it.
 */
export function showBusy(title: string, lines: string[]): { stop: () => void } {
  let i = 0;
  const draw = (): void => {
    const spin = SPIN[i++ % SPIN.length];
    paint([
      bold(`  ${title}`),
      '',
      `  ${spin}  ${lines[0] ?? ''}`,
      ...lines.slice(1).map((l) => `     ${l}`),
      '',
      dim('  ctrl-c cancel'),
    ]);
  };
  draw();
  const timer = setInterval(draw, 120);
  return {
    stop: (): void => { clearInterval(timer); },
  };
}

export type StepState = 'wait' | 'run' | 'done' | 'fail';

export interface ProgressStep {
  id: string;
  label: string;
}

/**
 * Live checklist. `go(id)` marks that step running and earlier ones done.
 * A timer spins the active row so a 20s capture does not look frozen.
 */
export class StepProgress {
  private spin = 0;
  private timer?: ReturnType<typeof setInterval>;
  private state = new Map<string, { status: StepState; detail?: string }>();

  constructor(
    private title: string,
    private steps: ProgressStep[],
    private footnote = 'ctrl-c cancel',
  ) {
    for (const s of steps) this.state.set(s.id, { status: 'wait' });
  }

  start(): void {
    this.timer = setInterval(() => { this.spin++; this.draw(); }, 120);
    this.draw();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  go(id: string, detail?: string): void {
    const idx = this.steps.findIndex((s) => s.id === id);
    if (idx < 0) return;
    this.steps.forEach((s, i) => {
      const cur = this.state.get(s.id)!;
      if (i < idx && cur.status !== 'fail') this.state.set(s.id, { status: 'done', detail: cur.detail });
      else if (i === idx) this.state.set(s.id, { status: 'run', detail });
      else this.state.set(s.id, { status: 'wait' });
    });
    this.draw();
  }

  detail(id: string, detail: string): void {
    const cur = this.state.get(id);
    if (!cur) return;
    this.state.set(id, { ...cur, detail });
    this.draw();
  }

  done(id: string, detail?: string): void {
    const cur = this.state.get(id);
    if (!cur) return;
    this.state.set(id, { status: 'done', detail: detail ?? cur.detail });
    this.draw();
  }

  fail(id: string, detail?: string): void {
    const cur = this.state.get(id);
    if (!cur) return;
    this.state.set(id, { status: 'fail', detail: detail ?? cur.detail });
    this.stop();
    this.draw();
  }

  failActive(detail?: string): void {
    const running = this.steps.find((s) => this.state.get(s.id)?.status === 'run');
    if (running) this.fail(running.id, detail);
    else this.stop();
  }

  private draw(): void {
    const spin = SPIN[this.spin % SPIN.length];
    const rows: string[] = [bold(`  ${this.title}`), ''];
    for (const s of this.steps) {
      const st = this.state.get(s.id)!;
      const mark =
        st.status === 'done' ? green('✓') :
        st.status === 'fail' ? yellow('x') :
        st.status === 'run' ? spin :
        dim('·');
      const label = st.status === 'wait' ? dim(s.label) : s.label;
      const extra = st.detail ? dim(`  ${st.detail}`) : '';
      rows.push(`  ${mark}  ${label}${extra}`);
    }
    rows.push('', dim(`  ${this.footnote}`));
    paint(rows);
  }
}

/**
 * Line input outside raw mode — for search queries.
 * Returns null if the user submits an empty line and no default is set.
 */
export async function promptLine(
  label: string,
  opts: { secret?: boolean; defaultValue?: string } = {},
): Promise<string | null> {
  const wasRaw = rawActive;
  if (wasRaw) stopInput();
  try {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>((resolve) => {
      rl.question(label, resolve);
    });
    rl.close();
    const trimmed = answer.trim();
    if (!trimmed) return opts.defaultValue ?? null;
    return trimmed;
  } finally {
    if (wasRaw) startInput();
  }
}
