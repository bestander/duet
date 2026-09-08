import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateCaptureResult } from '../src/optical/camera.js';

describe('camera capture validation', () => {
  it('rejects a failed ffmpeg process even when it emitted some frames', () => {
    assert.throws(
      () => validateCaptureResult(1, 20, 90, 'camera disconnected'),
      /camera disconnected/,
    );
  });

  it('rejects a truncated successful capture', () => {
    assert.throws(
      () => validateCaptureResult(0, 40, 90, ''),
      /camera capture ended early/,
    );
  });

  it('accepts a complete capture with small frame-rate tolerance', () => {
    assert.doesNotThrow(() => validateCaptureResult(0, 86, 90, ''));
  });
});
