import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NETTEST_HEIGHT, nettestClipPath } from '../src/nettest/media.js';

describe('nettest media', () => {
  it('builds clip path from height', () => {
    assert.match(nettestClipPath(540), /nettest-960x540-v1\.mkv$/);
    assert.match(nettestClipPath(720), /nettest-1280x720-v1\.mkv$/);
  });

  it('defaults to 540p', () => {
    assert.equal(DEFAULT_NETTEST_HEIGHT, 540);
  });
});
