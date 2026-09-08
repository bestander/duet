import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureTimerValidation,
  offsetMilliseconds,
} from '../src/optical/run.js';
import type { BothPlayback } from '../src/playback.js';

describe('optical calibration result', () => {
  it('makes the AirPlay offset positive when its photons arrive later', () => {
    assert.equal(offsetMilliseconds(8.7, 30), 290);
  });

  it('preserves a negative relative delay', () => {
    assert.equal(offsetMilliseconds(-2.25, 30), -75);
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
