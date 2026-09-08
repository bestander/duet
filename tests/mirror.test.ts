import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MIRROR_HEIGHT, describeMirrorScale, mirrorScaleHeight } from '../src/mirror.js';

describe('mirror', () => {
  it('defaults to 540p', () => {
    assert.equal(mirrorScaleHeight({}), 540);
    assert.equal(DEFAULT_MIRROR_HEIGHT, 540);
  });

  it('respects configured height', () => {
    assert.equal(mirrorScaleHeight({ mirror: { height: 720 } }), 720);
    assert.equal(describeMirrorScale(720), '1280×720');
  });

  it('0 means native (no scaling)', () => {
    assert.equal(mirrorScaleHeight({ mirror: { height: 0 } }), undefined);
    assert.equal(describeMirrorScale(undefined), 'native');
  });
});
