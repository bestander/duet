import { mkdirSync, writeFileSync } from 'node:fs';
import type { BothPlayback } from '../playback.js';
import { sleep } from '../clock.js';
import { CLIP } from './clip.js';
import { captureGray, CAPTURE_FPS } from './camera.js';
import { averageFrames, largestBrightBlob, lumaSeries, meanMasked, FRAME_H, FRAME_W, type Blob } from './image.js';
import { xcorrPeak, zscore } from './correlate.js';
import { writeLabelPreview, type LabelPreview } from './preview.js';

export interface OpticalResult {
  offsetMs: number;
  stage10Ms: number;
  residual1Ms: number;
  checkMs: number;
  r10: number;
  r1: number;
  logPath: string;
}

function dropWarmup(frames: Uint8Array[], sec: number): Uint8Array[] {
  const n = Math.round(sec * CAPTURE_FPS);
  return frames.length > n + 10 ? frames.slice(n) : frames;
}

async function showStill(
  pb: BothPlayback,
  masterT: number,
  slaveT: number,
): Promise<void> {
  await Promise.all([pb.kodi.seek(masterT), pb.mpv.seek(slaveT)]);
  await Promise.all([pb.kodi.pause(), pb.mpv.pause()]);
  await sleep(0.9);
}

/** Strobe one player while the other stays black, then freeze on its colour card. */
async function blinkThenHold(pb: BothPlayback, who: 'master' | 'slave'): Promise<void> {
  const on = who === 'master' ? pb.kodi : pb.mpv;
  const off = who === 'master' ? pb.mpv : pb.kodi;
  const flash = who === 'master' ? CLIP.projFlash : CLIP.slaveFlash;
  const card = who === 'master' ? CLIP.projCard : CLIP.slaveCard;

  await off.seek((CLIP.black.start + CLIP.black.end) / 2);
  await off.pause();
  await on.seek(flash.start);
  await on.play();
  await on.osd(who === 'master' ? 'PROJECTOR — blinking' : 'SECOND SCREEN — blinking', 3500);
  await sleep(Math.max(0.8, flash.end - flash.start - 0.2));
  await on.seek((card.start + card.end) / 2);
  await on.pause();
  await on.osd(
    who === 'master' ? 'PROJECTOR — red card, hold still' : 'SECOND SCREEN — green card, hold still',
    8000,
  );
  await sleep(0.5);
}

async function holdLabelCards(pb: BothPlayback): Promise<void> {
  await showStill(
    pb,
    (CLIP.projCard.start + CLIP.projCard.end) / 2,
    (CLIP.slaveCard.start + CLIP.slaveCard.end) / 2,
  );
  await Promise.all([
    pb.kodi.osd('If you can read PROJECTOR, this screen is live', 12000),
    pb.mpv.osd('If you can read SECOND SCREEN, this screen is live', 12000),
  ]);
}

async function waitReady(
  pb: BothPlayback,
  timeoutSec: number,
  onTick?: (detail: string) => void,
): Promise<void> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const s = pb.session.summary;
    if (
      s &&
      Number.isFinite(s.errorMs) &&
      Math.abs(s.errorMs) < 60 &&
      !s.parked &&
      s.action.reason !== 'warming up' &&
      s.action.reason !== 'hold'
    ) {
      return;
    }
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const err = s && Number.isFinite(s.errorMs)
      ? `${s.errorMs >= 0 ? '+' : ''}${s.errorMs.toFixed(0)}ms`
      : 'warming up';
    onTick?.(`clocks ${err}  ·  ${left}s`);
    await sleep(0.25);
  }
}

function lagMs(master: number[], slave: number[], maxLagSec: number): { ms: number; r: number } {
  const peak = xcorrPeak(
    zscore(master),
    zscore(slave),
    Math.round(maxLagSec * CAPTURE_FPS),
  );
  if (peak.r < -0.35) {
    throw new Error(
      `the two screens' brightness moved in opposite directions (r=${peak.r.toFixed(2)}). ` +
        'Usually camera auto-exposure: dim the room, fill more of the frame with the two ' +
        'displays, and confirm the RED/GREEN cards matched the real screens.',
    );
  }
  if (peak.r < 0.25) {
    throw new Error(
      `correlation too weak (r=${peak.r.toFixed(2)}). Both labelled cards must stay in ` +
        'the camera frame; turn off projector dynamic contrast / eco modes.',
    );
  }
  return { ms: (peak.lag / CAPTURE_FPS) * 1000, r: peak.r };
}

export class OpticalCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'OpticalCancelled';
  }
}

export type OpticalPhase =
  | 'label-master'
  | 'label-slave'
  | 'lock-1'
  | 'cap-1'
  | 'lock-2'
  | 'cap-2'
  | 'check';

export async function measureOptical(
  pb: BothPlayback,
  cameraIndex: number,
  report: (ev: { phase: OpticalPhase; detail: string }) => void,
  opts: {
    slaveName?: string;
    confirm?: (preview: LabelPreview) => Promise<'ok' | 'retry' | 'abort'>;
  } = {},
): Promise<OpticalResult> {
  const slaveName = opts.slaveName ?? 'second screen';

  const capTick = (phase: OpticalPhase) => (elapsed: number, total: number): void => {
    report({ phase, detail: `${elapsed.toFixed(0)} / ${total.toFixed(0)}s` });
  };

  let masterBlob: Blob;
  let slaveBlob: Blob;
  for (;;) {
    report({ phase: 'label-master', detail: 'projector blinking, then red PROJECTOR card' });
    await blinkThenHold(pb, 'master');
    const masterFrames = dropWarmup(await captureGray(cameraIndex, 1.4, capTick('label-master')), 0.35);
    const masterStill = averageFrames(masterFrames);
    masterBlob = largestBrightBlob(masterStill, FRAME_W, FRAME_H);
    await pb.kodi.osd('Camera tagged this as PROJECTOR', 5000);

    report({ phase: 'label-slave', detail: 'second screen blinking, then green card' });
    await blinkThenHold(pb, 'slave');
    const slaveFrames = dropWarmup(await captureGray(cameraIndex, 1.4, capTick('label-slave')), 0.35);
    const slaveStill = averageFrames(slaveFrames);
    slaveBlob = largestBrightBlob(slaveStill, FRAME_W, FRAME_H);
    await pb.mpv.osd('Camera tagged this as SECOND SCREEN', 5000);

    const overlap = overlapFrac(masterBlob.mask, slaveBlob.mask);
    if (overlap > 0.5) {
      throw new Error(
        'the two lit regions overlap — the camera is not seeing two separate screens. ' +
          'Place them side by side, both fully in frame.',
      );
    }

    const preview = await writeLabelPreview(masterStill, slaveStill, masterBlob, slaveBlob, slaveName);
    report({
      phase: 'label-slave',
      detail: `P ${preview.projector.side} ${preview.projector.areaPct.toFixed(0)}%   ` +
        `S ${preview.slave.side} ${preview.slave.areaPct.toFixed(0)}%`,
    });
    await holdLabelCards(pb);
    if (!opts.confirm) break;
    const verdict = await opts.confirm(preview);
    if (verdict === 'ok') break;
    if (verdict === 'abort') throw new OpticalCancelled();
  }

  const watch = (phase: OpticalPhase, total: number) => {
    let elapsed = 0;
    return {
      tick: (e: number, t: number): void => {
        elapsed = e;
        report({ phase, detail: `${e.toFixed(0)} / ${t.toFixed(0)}s` });
      },
      frame: (f: Uint8Array): void => {
        const p = meanMasked(f, masterBlob.mask);
        const s = meanMasked(f, slaveBlob.mask);
        report({
          phase,
          detail: `${elapsed.toFixed(0)} / ${total}s   projector ${p.toFixed(0)}   ${slaveName} ${s.toFixed(0)}`,
        });
      },
    };
  };

  mkdirSync('logs', { recursive: true });
  const logPath = `logs/optical-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;

  void pb.session.run();
  pb.session.setOffsetMs(0);
  await pb.session.seekBoth(CLIP.tri10.start + 2);
  await pb.session.playBoth();
  report({ phase: 'lock-1', detail: 'waiting for clocks to lock' });
  await waitReady(pb, 20, (d) => report({ phase: 'lock-1', detail: d }));

  const w1 = watch('cap-1', 22);
  report({ phase: 'cap-1', detail: 'watching the 10s ramp' });
  const cap10 = dropWarmup(await captureGray(cameraIndex, 22, w1.tick, w1.frame), 0.4);
  const m10 = lumaSeries(cap10, masterBlob.mask);
  const s10 = lumaSeries(cap10, slaveBlob.mask);
  const stage10 = lagMs(m10, s10, 4.5);

  pb.session.setOffsetMs(stage10.ms);
  await pb.session.seekBoth(CLIP.tri1.start + 2);
  await pb.session.playBoth();
  report({ phase: 'lock-2', detail: `applied ${stage10.ms.toFixed(0)}ms, locking again` });
  await waitReady(pb, 18, (d) => report({ phase: 'lock-2', detail: d }));

  const w2 = watch('cap-2', 12);
  report({ phase: 'cap-2', detail: 'watching the 1s ramp' });
  const cap1 = dropWarmup(await captureGray(cameraIndex, 12, w2.tick, w2.frame), 0.4);
  const m1 = lumaSeries(cap1, masterBlob.mask);
  const s1 = lumaSeries(cap1, slaveBlob.mask);
  const residual = lagMs(m1, s1, 0.45);

  if (Math.abs(residual.ms) > 400) {
    throw new Error(
      `stage 2 residual ${residual.ms.toFixed(0)}ms disagrees with stage 1 ` +
        `(${stage10.ms.toFixed(0)}ms) — likely a period unwrap. Dim lights and retry.`,
    );
  }

  const offsetMs = stage10.ms + residual.ms;
  pb.session.setOffsetMs(offsetMs);
  await pb.session.resync();
  await sleep(2);

  report({ phase: 'check', detail: 'measuring leftover error' });
  const wC = watch('check', 8);
  const capC = dropWarmup(await captureGray(cameraIndex, 8, wC.tick, wC.frame), 0.3);
  const check = lagMs(
    lumaSeries(capC, masterBlob.mask),
    lumaSeries(capC, slaveBlob.mask),
    0.45,
  );

  writeFileSync(logPath, seriesCsv(m10, s10, m1, s1) + '\n');

  return {
    offsetMs,
    stage10Ms: stage10.ms,
    residual1Ms: residual.ms,
    checkMs: check.ms,
    r10: stage10.r,
    r1: residual.r,
    logPath,
  };
}

function overlapFrac(a: Uint8Array, b: Uint8Array): number {
  let both = 0;
  let any = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] || b[i]) any++;
    if (a[i] && b[i]) both++;
  }
  return any === 0 ? 1 : both / any;
}

function seriesCsv(
  m10: number[],
  s10: number[],
  m1: number[],
  s1: number[],
): string {
  const lines = ['stage,i,master_luma,slave_luma'];
  for (let i = 0; i < m10.length; i++) {
    lines.push(`10,${i},${m10[i]!.toFixed(3)},${s10[i]!.toFixed(3)}`);
  }
  for (let i = 0; i < m1.length; i++) {
    lines.push(`1,${i},${m1[i]!.toFixed(3)},${s1[i]!.toFixed(3)}`);
  }
  return lines.join('\n');
}
