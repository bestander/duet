import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  displayArgs,
  shouldReassertFullscreen,
} from '../src/players/mpv.js';

describe('mpv fullscreen startup', () => {
  it('reasserts fullscreen unless playback is explicitly windowed', () => {
    assert.equal(shouldReassertFullscreen(undefined), true);
    assert.equal(shouldReassertFullscreen(true), true);
    assert.equal(shouldReassertFullscreen(false), false);
  });

  it('uses whole-display macOS geometry for fullscreen AirPlay output', () => {
    assert.deepEqual(displayArgs({ screen: 1, fullscreen: true }), [
      '--screen=1',
      '--fullscreen=yes',
      '--fs-screen=1',
      '--macos-geometry-calculation=whole',
      '--window-maximized=yes',
      '--border=no',
    ]);
    assert.deepEqual(displayArgs({ screen: 1, fullscreen: false }), [
      '--screen=1',
    ]);
  });
});
