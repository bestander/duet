import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shouldReassertFullscreen } from '../src/players/mpv.js';

describe('mpv fullscreen startup', () => {
  it('reasserts fullscreen unless playback is explicitly windowed', () => {
    assert.equal(shouldReassertFullscreen(undefined), true);
    assert.equal(shouldReassertFullscreen(true), true);
    assert.equal(shouldReassertFullscreen(false), false);
  });
});
