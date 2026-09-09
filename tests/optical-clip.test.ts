import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderTimerFrame } from '../src/optical/bitmap.js';
import {
  DRIFT_TIMER_SECONDS,
  OPTICAL_TIMELINE,
  PROJECTOR_LUMA,
  SCREEN_LUMA,
  VALIDATION_RUNNING_SECONDS,
  driftTimerClipPaths,
  driftTimerFrame,
  driftTimerFrameCount,
  opticalClipPaths,
  partialClipPath,
  signalLumaAt,
  validationFrame,
  validationFreezeLocalFrame,
  validationFrameTiming,
} from '../src/optical/clip.js';

describe('coded optical clips', () => {
  it('uses stable distinct v8 paths', () => {
    const paths = opticalClipPaths();
    assert.match(paths.projector, /optical-projector-v8\.mkv$/);
    assert.match(paths.screen, /optical-screen-v8\.mkv$/);
    assert.notEqual(paths.projector, paths.screen);
  });

  it('keeps the Matroska extension on partial outputs', () => {
    assert.equal(partialClipPath('/tmp/optical.mkv'), '/tmp/optical.partial.mkv');
  });

  it('keeps source timelines aligned', () => {
    assert.ok(
      OPTICAL_TIMELINE.characterizeProjector.end <=
        OPTICAL_TIMELINE.characterizeScreen.start,
    );
    assert.ok(
      OPTICAL_TIMELINE.characterizeScreen.end <= OPTICAL_TIMELINE.timing.start,
    );
    assert.equal(
      OPTICAL_TIMELINE.timing.end - OPTICAL_TIMELINE.timing.start,
      OPTICAL_TIMELINE.check.end - OPTICAL_TIMELINE.check.start,
    );
    assert.deepEqual(OPTICAL_TIMELINE.validation, { start: 71, end: 81 });
  });

  it('limits projector stimulus below screen stimulus', () => {
    assert.deepEqual(PROJECTOR_LUMA, { low: 51, high: 153 });
    assert.deepEqual(SCREEN_LUMA, { low: 51, high: 217 });
  });

  it('isolates each source during characterization and separates timing codes', () => {
    const pChar = OPTICAL_TIMELINE.characterizeProjector.start + 1;
    const sChar = OPTICAL_TIMELINE.characterizeScreen.start + 1;
    const timing = OPTICAL_TIMELINE.timing.start + 2;

    assert.notEqual(signalLumaAt('projector', pChar), 102);
    assert.equal(signalLumaAt('screen', pChar), 134);
    assert.equal(signalLumaAt('projector', sChar), 102);
    assert.notEqual(signalLumaAt('screen', sChar), 134);
    assert.notEqual(
      signalLumaAt('projector', timing),
      signalLumaAt('screen', timing),
    );
  });

  it('renders role-specific validation frames on the same timeline', () => {
    const projector = validationFrame('projector', 12);
    const screen = validationFrame('screen', 12);
    assert.equal(projector.length, screen.length);
    assert.notDeepEqual(projector, screen);
    assert.notDeepEqual(projector, validationFrame('projector', 13));
  });

  it('burns the actual encoded frame PTS into the validation timer', () => {
    assert.deepEqual(validationFrameTiming(0), {
      frameNumber: 1703,
      seconds: 1703 / (24000 / 1001),
    });
  });

  it('runs for six seconds then repeats one encoded freeze frame', () => {
    assert.equal(VALIDATION_RUNNING_SECONDS, 6);
    const boundary = validationFreezeLocalFrame();
    assert.equal(boundary, Math.round(6 * (24000 / 1001)));

    assert.notDeepEqual(
      validationFrame('projector', boundary - 1),
      validationFrame('projector', boundary),
    );
    assert.deepEqual(
      validationFrame('projector', boundary),
      validationFrame('projector', boundary + 80),
    );
    assert.deepEqual(
      validationFrameTiming(boundary),
      validationFrameTiming(boundary + 80),
    );
  });

  it('uses stable 60-second drift-timer clip paths', () => {
    const paths = driftTimerClipPaths();
    assert.match(paths.projector, /optical-timer-projector-v1\.mkv$/);
    assert.match(paths.screen, /optical-timer-screen-v1\.mkv$/);
    assert.notEqual(paths.projector, paths.screen);
  });

  it('renders a running timer with no FREEZE hold', () => {
    assert.equal(DRIFT_TIMER_SECONDS, 60);
    const last = driftTimerFrameCount() - 1;
    const fps = 24000 / 1001;
    assert.notDeepEqual(driftTimerFrame('projector', 0), driftTimerFrame('screen', 0));
    assert.notDeepEqual(driftTimerFrame('projector', 0), driftTimerFrame('projector', 1));
    assert.deepEqual(
      driftTimerFrame('projector', last),
      renderTimerFrame('projector', last / fps, last, 'running'),
    );
    assert.notDeepEqual(
      driftTimerFrame('projector', last),
      renderTimerFrame('projector', last / fps, last, 'freeze'),
    );
  });
});
