import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { masterTransportAction } from '../src/session.js';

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
});
