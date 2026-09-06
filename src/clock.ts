/** Monotonic seconds since process start. Never jumps, unlike Date.now(). */
export const now = (): number => performance.now() / 1000;

export const sleep = (sec: number): Promise<void> =>
  new Promise((r) => setTimeout(r, sec * 1000));

export function fmtTime(sec: number): string {
  if (!Number.isFinite(sec)) return '--:--';
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
}
