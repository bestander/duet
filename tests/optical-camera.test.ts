import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  composeGrayContactSheet,
  contactSheetPath,
  validateCaptureResult,
} from '../src/optical/camera.js';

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

  it('places three frames left to right in a contact sheet', () => {
    const sheet = composeGrayContactSheet([
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([5, 6, 7, 8]),
      new Uint8Array([9, 10, 11, 12]),
    ], 2, 2);

    assert.equal(sheet.width, 6);
    assert.equal(sheet.height, 11);
    assert.deepEqual([...sheet.pixels.slice(-12)], [
      1, 2, 5, 6, 9, 10,
      3, 4, 7, 8, 11, 12,
    ]);
  });

  it('uses a stable PNG contact sheet path', () => {
    assert.match(contactSheetPath(), /timer-validation-contact-sheet\.png$/);
  });
});
