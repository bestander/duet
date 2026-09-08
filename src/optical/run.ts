import { mkdirSync, writeFileSync } from 'node:fs';
import type { BothPlayback } from '../playback.js';
import { sleep } from '../clock.js';
import { OPTICAL_TIMELINE } from './clip.js';
import { captureGray, CAPTURE_FPS } from './camera.js';
import {
  FRAME_H,
  FRAME_W,
  averageFrames,
  erodeMask,
  largestBrightBlob,
  maskArea,
  meanMasked,
  type Blob,
} from './image.js';
import {
  analyzeTimingCapture,
  estimateMixingMatrix,
  projectorCode,
  sampleCode,
  screenCode,
  type RegionPair,
} from './analysis.js';
import { writeLabelPreview, type LabelPreview } from './preview.js';

export interface OpticalResult {
  offsetMs: number;
  residualMs: number;
  projectorR: number;
  screenR: number;
  condition: number;
  spillRatio: number;
  logPath: string;
}

function midpoint(segment: { start: number; end: number }): number {
  return (segment.start + segment.end) / 2;
}

function dropWarmup(frames: Uint8Array[], sec: number): Uint8Array[] {
  const count = Math.round(sec * CAPTURE_FPS);
  return frames.length > count + 10 ? frames.slice(count) : frames;
}

async function showStill(
  pb: BothPlayback,
  projectorTime: number,
  screenTime: number,
): Promise<void> {
  await Promise.all([pb.kodi.seek(projectorTime), pb.mpv.seek(screenTime)]);
  await Promise.all([pb.kodi.pause(), pb.mpv.pause()]);
  await sleep(0.9);
}

async function blinkThenHold(pb: BothPlayback, who: 'master' | 'slave'): Promise<void> {
  const on = who === 'master' ? pb.kodi : pb.mpv;
  const off = who === 'master' ? pb.mpv : pb.kodi;
  const flash = who === 'master'
    ? OPTICAL_TIMELINE.projectorFlash
    : OPTICAL_TIMELINE.screenFlash;
  const card = who === 'master'
    ? OPTICAL_TIMELINE.projectorCard
    : OPTICAL_TIMELINE.screenCard;

  await off.seek(midpoint(OPTICAL_TIMELINE.black));
  await off.pause();
  await on.seek(flash.start);
  await on.play();
  await on.osd(who === 'master' ? 'PROJECTOR — blinking' : 'SECOND SCREEN — blinking', 3500);
  await sleep(Math.max(0.8, flash.end - flash.start - 0.2));
  await on.seek(midpoint(card));
  await on.pause();
  await on.osd(
    who === 'master'
      ? 'PROJECTOR — red card, hold still'
      : 'SECOND SCREEN — green card, hold still',
    8000,
  );
  await sleep(0.5);
}

async function holdLabelCards(pb: BothPlayback): Promise<void> {
  await showStill(
    pb,
    midpoint(OPTICAL_TIMELINE.projectorCard),
    midpoint(OPTICAL_TIMELINE.screenCard),
  );
}

async function waitReady(
  pb: BothPlayback,
  timeoutSec: number,
  onTick?: (detail: string) => void,
): Promise<void> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const summary = pb.session.summary;
    if (
      summary &&
      Number.isFinite(summary.errorMs) &&
      Math.abs(summary.errorMs) < 60 &&
      !summary.parked &&
      summary.action.reason !== 'warming up' &&
      summary.action.reason !== 'hold'
    ) {
      return;
    }
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const error = summary && Number.isFinite(summary.errorMs)
      ? `${summary.errorMs >= 0 ? '+' : ''}${summary.errorMs.toFixed(0)}ms`
      : 'warming up';
    onTick?.(`clocks ${error} · ${left}s`);
    await sleep(0.25);
  }
}

function overlapFraction(a: Uint8Array, b: Uint8Array): number {
  let overlap = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] || b[i]) union++;
    if (a[i] && b[i]) overlap++;
  }
  return union === 0 ? 1 : overlap / union;
}

function regionSeries(
  frames: readonly Uint8Array[],
  projectorMask: Uint8Array,
  screenMask: Uint8Array,
): RegionPair {
  return [
    frames.map((frame) => meanMasked(frame, projectorMask)),
    frames.map((frame) => meanMasked(frame, screenMask)),
  ];
}

export function offsetMilliseconds(samples: number, fps: number): number {
  return Math.round((samples / fps) * 1000);
}

async function captureSegment(
  pb: BothPlayback,
  cameraIndex: number,
  start: number,
  seconds: number,
  onTick: (elapsed: number, total: number) => void,
): Promise<Uint8Array[]> {
  await pb.session.seekBoth(start);
  await pb.session.playBoth();
  const frames = await captureGray(cameraIndex, seconds, onTick);
  await pb.session.pauseBoth();
  return frames;
}

function timingCsv(
  observations: RegionPair,
  recovered: RegionPair,
  checkObservations: RegionPair,
  checkRecovered: RegionPair,
): string {
  const lines = [
    'stage,i,projector_region,screen_region,recovered_projector,recovered_screen',
  ];
  const append = (stage: string, raw: RegionPair, clean: RegionPair): void => {
    const count = Math.min(raw[0].length, raw[1].length, clean[0].length, clean[1].length);
    for (let i = 0; i < count; i++) {
      lines.push([
        stage,
        i,
        raw[0][i]!.toFixed(3),
        raw[1][i]!.toFixed(3),
        clean[0][i]!.toFixed(5),
        clean[1][i]!.toFixed(5),
      ].join(','));
    }
  };
  append('measure', observations, recovered);
  append('check', checkObservations, checkRecovered);
  return lines.join('\n') + '\n';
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
  | 'characterize-projector'
  | 'characterize-screen'
  | 'lock'
  | 'measure'
  | 'apply'
  | 'check';

export async function measureOptical(
  pb: BothPlayback,
  cameraIndex: number,
  report: (event: { phase: OpticalPhase; detail: string }) => void,
  options: {
    slaveName?: string;
    confirm?: (preview: LabelPreview) => Promise<'ok' | 'retry' | 'abort'>;
  } = {},
): Promise<OpticalResult> {
  const slaveName = options.slaveName ?? 'second screen';
  const tick = (phase: OpticalPhase) => (elapsed: number, total: number): void => {
    const detail = elapsed <= total + 0.2
      ? `${elapsed.toFixed(1)} / ${total.toFixed(0)}s`
      : `waiting on camera ${elapsed.toFixed(0)}s`;
    report({ phase, detail });
  };

  let projectorBlob: Blob;
  let screenBlob: Blob;
  for (;;) {
    report({ phase: 'label-master', detail: 'projector blinking, then red card' });
    await blinkThenHold(pb, 'master');
    const projectorFrames = dropWarmup(
      await captureGray(cameraIndex, 3, tick('label-master')),
      0.4,
    );
    const projectorStill = averageFrames(projectorFrames);
    projectorBlob = largestBrightBlob(projectorStill, FRAME_W, FRAME_H);

    report({ phase: 'label-slave', detail: 'second screen blinking, then green card' });
    await blinkThenHold(pb, 'slave');
    const screenFrames = dropWarmup(
      await captureGray(cameraIndex, 3, tick('label-slave')),
      0.4,
    );
    const screenStill = averageFrames(screenFrames);
    screenBlob = largestBrightBlob(screenStill, FRAME_W, FRAME_H);

    if (overlapFraction(projectorBlob.mask, screenBlob.mask) > 0.5) {
      throw new Error(
        'the two lit regions overlap — place the displays side by side, both fully in frame.',
      );
    }

    const preview = await writeLabelPreview(
      projectorStill,
      screenStill,
      projectorBlob,
      screenBlob,
      slaveName,
    );
    await holdLabelCards(pb);
    if (!options.confirm) break;
    const verdict = await options.confirm(preview);
    if (verdict === 'ok') break;
    if (verdict === 'abort') throw new OpticalCancelled();
  }

  const erosion = Math.max(2, Math.round(Math.min(FRAME_W, FRAME_H) * 0.015));
  const projectorMask = erodeMask(projectorBlob.mask, FRAME_W, FRAME_H, erosion);
  const screenMask = erodeMask(screenBlob.mask, FRAME_W, FRAME_H, erosion);
  const minimumArea = FRAME_W * FRAME_H * 0.0025;
  if (maskArea(projectorMask) < minimumArea || maskArea(screenMask) < minimumArea) {
    throw new Error(
      'a screen region is too small after removing reflective edges; move the camera closer.',
    );
  }

  void pb.session.run();
  pb.session.setOffsetMs(0);
  const charReference = sampleCode(projectorCode().slice(0, 36), CAPTURE_FPS);

  report({ phase: 'characterize-projector', detail: 'measuring projector spill' });
  const projectorOnlyFrames = await captureSegment(
    pb,
    cameraIndex,
    OPTICAL_TIMELINE.characterizeProjector.start,
    4.5,
    tick('characterize-projector'),
  );
  const projectorOnly = regionSeries(projectorOnlyFrames, projectorMask, screenMask);

  report({ phase: 'characterize-screen', detail: 'measuring second-screen signal' });
  const screenOnlyFrames = await captureSegment(
    pb,
    cameraIndex,
    OPTICAL_TIMELINE.characterizeScreen.start,
    4.5,
    tick('characterize-screen'),
  );
  const screenOnly = regionSeries(screenOnlyFrames, projectorMask, screenMask);
  const mixing = estimateMixingMatrix(
    projectorOnly,
    screenOnly,
    charReference,
    CAPTURE_FPS,
  );
  report({
    phase: 'characterize-screen',
    detail: `spill ${mixing.spillRatio.toFixed(1)}× · condition ${mixing.condition.toFixed(1)}`,
  });

  report({ phase: 'lock', detail: 'locking playback clocks' });
  await pb.session.seekBoth(OPTICAL_TIMELINE.timing.start);
  await pb.session.playBoth();
  await waitReady(pb, 8, (detail) => report({ phase: 'lock', detail }));

  report({ phase: 'measure', detail: 'watching distinct brightness codes' });
  const timingFrames = await captureGray(cameraIndex, 14, tick('measure'));
  await pb.session.pauseBoth();
  const observations = regionSeries(timingFrames, projectorMask, screenMask);
  const projectorReference = sampleCode(projectorCode(), CAPTURE_FPS);
  const screenReference = sampleCode(screenCode(), CAPTURE_FPS);
  const timing = analyzeTimingCapture(
    observations,
    mixing.matrix,
    projectorReference,
    screenReference,
    CAPTURE_FPS * 3,
  );
  const offsetMs = offsetMilliseconds(timing.offsetSamples, CAPTURE_FPS);

  report({ phase: 'apply', detail: `applying ${offsetMs >= 0 ? '+' : ''}${offsetMs}ms` });
  pb.session.setOffsetMs(offsetMs);
  await pb.session.seekBoth(OPTICAL_TIMELINE.check.start);
  await pb.session.playBoth();
  await waitReady(pb, 8, (detail) => report({ phase: 'apply', detail }));

  report({ phase: 'check', detail: 'verifying leftover error' });
  const checkFrames = await captureGray(cameraIndex, 12, tick('check'));
  await pb.session.pauseBoth();
  const checkObservations = regionSeries(checkFrames, projectorMask, screenMask);
  const check = analyzeTimingCapture(
    checkObservations,
    mixing.matrix,
    projectorReference,
    screenReference,
    CAPTURE_FPS * 3,
  );
  const residualMs = offsetMilliseconds(check.offsetSamples, CAPTURE_FPS);
  if (Math.abs(residualMs) > 80) {
    throw new Error(
      `residual ${residualMs >= 0 ? '+' : ''}${residualMs}ms after applying ` +
        `${offsetMs >= 0 ? '+' : ''}${offsetMs}ms; keep the camera still and retry.`,
    );
  }

  mkdirSync('logs', { recursive: true });
  const logPath = `logs/optical-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  writeFileSync(
    logPath,
    timingCsv(observations, timing.recovered, checkObservations, check.recovered),
  );

  return {
    offsetMs,
    residualMs,
    projectorR: timing.projectorR,
    screenR: timing.screenR,
    condition: mixing.condition,
    spillRatio: mixing.spillRatio,
    logPath,
  };
}
