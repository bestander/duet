import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  absoluteSeekSeconds,
  displayArgs,
  fullscreenTransition,
} from '../src/players/mpv.js';

describe('mpv fullscreen startup', () => {
  it('performs a real fullscreen toggle unless playback is explicitly windowed', () => {
    assert.deepEqual(fullscreenTransition(undefined), [false, true]);
    assert.deepEqual(fullscreenTransition(true), [false, true]);
    assert.deepEqual(fullscreenTransition(false), []);
  });

  it('places the window on AirPlay before toggling fullscreen', () => {
    assert.deepEqual(displayArgs({ screen: 1, fullscreen: true }), [
      '--screen=1',
      '--fs-screen=1',
      '--macos-geometry-calculation=whole',
    ]);
    assert.deepEqual(displayArgs({ screen: 1, fullscreen: false }), [
      '--screen=1',
    ]);
  });

  it('does not wrap a negative absolute seek to EOF', () => {
    assert.equal(absoluteSeekSeconds(-0.06), 0);
  });
});
