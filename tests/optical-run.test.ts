import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { offsetMilliseconds } from '../src/optical/run.js';

describe('optical calibration result', () => {
  it('makes the AirPlay offset positive when its photons arrive later', () => {
    assert.equal(offsetMilliseconds(8.7, 30), 290);
  });

  it('preserves a negative relative delay', () => {
    assert.equal(offsetMilliseconds(-2.25, 30), -75);
  });
});
