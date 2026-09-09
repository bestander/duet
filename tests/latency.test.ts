import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LATENCY_MENU,
  driftCheckOffset,
  shouldRewindTimer,
} from '../src/latency.js';

describe('latency submenu helpers', () => {
  it('rewinds one second before clip end', () => {
    assert.equal(shouldRewindTimer(58.9, 60), false);
    assert.equal(shouldRewindTimer(59.0, 60), true);
    assert.equal(shouldRewindTimer(NaN, 60), false);
    assert.equal(shouldRewindTimer(0.8, 1.5), false);
  });

  it('applies a stored offset without writing config', () => {
    const applied = driftCheckOffset({ offsets: { 'Apple TV': -60 } }, 'Apple TV');
    assert.equal(applied.offsetMs, -60);
    assert.equal(applied.calibrated, true);
    assert.deepEqual(
      driftCheckOffset({ offsets: {} }, 'Apple TV'),
      { offsetMs: 0, calibrated: false },
    );
  });

  it('uses Test latency submenu labels', () => {
    assert.match(LATENCY_MENU.title, /Test latency/);
    assert.match(LATENCY_MENU.sync, /Sync playback devices/);
    assert.match(LATENCY_MENU.drift, /Verify playback drift/);
    assert.match(LATENCY_MENU.network, /Test network/);
  });
});
