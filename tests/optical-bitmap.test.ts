import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TIMER_HEIGHT,
  TIMER_WIDTH,
  formatTimerTimestamp,
  renderTimerFrame,
} from '../src/optical/bitmap.js';

describe('optical validation timer bitmap', () => {
  it('formats frame presentation time to milliseconds', () => {
    assert.equal(formatTimerTimestamp(2.125), '00:02.125');
    assert.equal(formatTimerTimestamp(65.042), '01:05.042');
  });

  it('renders a complete RGB frame', () => {
    assert.equal(
      renderTimerFrame('projector', 2.125, 1751).length,
      TIMER_WIDTH * TIMER_HEIGHT * 3,
    );
  });

  it('changes for adjacent frames and identifies each role', () => {
    assert.notDeepEqual(
      renderTimerFrame('projector', 2.125, 1751),
      renderTimerFrame('projector', 2.167, 1752),
    );
    assert.notDeepEqual(
      renderTimerFrame('projector', 2.125, 1751),
      renderTimerFrame('screen', 2.125, 1751),
    );
  });

  it('renders a distinct FREEZE state without changing role identity', () => {
    const running = renderTimerFrame('projector', 77, 1846, 'running');
    const frozen = renderTimerFrame('projector', 77, 1846, 'freeze');
    const screenFrozen = renderTimerFrame('screen', 77, 1846, 'freeze');

    assert.notDeepEqual(frozen, running);
    assert.notDeepEqual(screenFrozen, frozen);
    assert.deepEqual(
      renderTimerFrame('projector', 77, 1846, 'freeze'),
      frozen,
    );
  });
});
