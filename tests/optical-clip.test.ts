import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPTICAL_TIMELINE,
  PROJECTOR_LUMA,
  SCREEN_LUMA,
  opticalClipPaths,
  partialClipPath,
  signalLumaAt,
  validationFrame,
  validationFrameTiming,
} from '../src/optical/clip.js';

describe('coded optical clips', () => {
  it('uses stable distinct v6 paths', () => {
    const paths = opticalClipPaths();
    assert.match(paths.projector, /optical-projector-v6\.mkv$/);
    assert.match(paths.screen, /optical-screen-v6\.mkv$/);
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
});
