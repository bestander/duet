import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureTimerValidation,
  offsetMilliseconds,
  validateExposure,
} from '../src/optical/run.js';
import type { BothPlayback } from '../src/playback.js';

describe('optical calibration result', () => {
  it('makes the AirPlay offset positive when its photons arrive later', () => {
    assert.equal(offsetMilliseconds(8.7, 30), 290);
  });

  it('preserves a negative relative delay', () => {
    assert.equal(offsetMilliseconds(-2.25, 30), -75);
  });

  it('accepts localized clipping while rejecting broadly saturated regions', () => {
    const mask = new Uint8Array(100).fill(1);
    const localized = new Uint8Array(100).fill(120);
    localized.fill(255, 0, 13);
    assert.doesNotThrow(() => {
      validateExposure([localized], mask, mask, 'projector characterization');
    });

    const broad = new Uint8Array(100).fill(120);
    broad.fill(255, 0, 21);
    assert.throws(
      () => validateExposure([broad], mask, mask, 'projector characterization'),
      /saturated in 21% of pixels/,
    );
  });

  it('observes timer playback failure and pauses cleanup', async () => {
    let pauses = 0;
    const pb = {
      session: {
        pauseBoth: async () => { pauses++; },
        seekBoth: async () => {},
        playBoth: async () => { throw new Error('play failed'); },
      },
    } as unknown as BothPlayback;

    await assert.rejects(
      captureTimerValidation(pb, 0, async (_index, onStarted) => {
        onStarted();
        return '/tmp/contact-sheet.png';
      }),
      /play failed/,
    );
    assert.equal(pauses, 2);
  });
});
