import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clampSeekTarget, masterTransportAction } from '../src/session.js';

describe('external Kodi transport controls', () => {
  it('distinguishes a remote pause and resume from stopped playback', () => {
    assert.equal(
      masterTransportAction(true, false, { ready: true, playing: false }),
      'pause-slave',
    );
    assert.equal(
      masterTransportAction(true, true, { ready: true, playing: true }),
      'resume-slave',
    );
    assert.equal(
      masterTransportAction(true, false, { ready: false, playing: false }),
      'stop-candidate',
    );
  });

  it('ignores device transport changes while duet intentionally holds playback', () => {
    assert.equal(
      masterTransportAction(false, false, { ready: true, playing: false }),
      'none',
    );
  });

  it('clamps seeks so a negative offset cannot wrap mpv to EOF', () => {
    assert.equal(clampSeekTarget(-0.06), 0);
    assert.equal(clampSeekTarget(12.5, 60), 12.5);
    assert.equal(clampSeekTarget(59.99, 60), 59.95);
  });
});
