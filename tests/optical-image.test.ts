import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { erodeMask, maskArea } from '../src/optical/image.js';

describe('optical mask erosion', () => {
  it('removes a border while preserving the screen interior', () => {
    const mask = new Uint8Array(7 * 7);
    for (let y = 1; y <= 5; y++) {
      for (let x = 1; x <= 5; x++) mask[y * 7 + x] = 1;
    }

    const inner = erodeMask(mask, 7, 7, 1);

    assert.equal(maskArea(inner), 9);
    assert.equal(inner[3 * 7 + 3], 1);
  });

  it('does not mutate the source mask', () => {
    const mask = new Uint8Array(25).fill(1);
    erodeMask(mask, 5, 5, 1);
    assert.equal(maskArea(mask), 25);
  });
});
