import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  erodeMask,
  largestBrightBlob,
  largestModulatedBlob,
  maskArea,
  periodicAmplitude,
  saturatedMaskedFraction,
} from '../src/optical/image.js';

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

  it('detects localized clipping inside a screen mask', () => {
    const mask = new Uint8Array([1, 1, 1, 1]);
    const frames = [
      new Uint8Array([0, 100, 120, 255]),
      new Uint8Array([1, 110, 130, 254]),
    ];
    assert.equal(saturatedMaskedFraction(frames, mask), 0.5);
  });

  it('excludes projector spill at the segmentation threshold', () => {
    const width = 20;
    const height = 10;
    const amplitude = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      for (let x = 5; x < width; x++) amplitude[y * width + x] = 60;
    }
    for (let y = 2; y <= 7; y++) {
      for (let x = 12; x <= 18; x++) amplitude[y * width + x] = 160;
    }

    const blob = largestBrightBlob(amplitude, width, height);
    assert.deepEqual(
      { x0: blob.x0, y0: blob.y0, x1: blob.x1, y1: blob.y1 },
      { x0: 12, y0: 2, x1: 18, y1: 7 },
    );
  });

  it('isolates repeated 4 Hz blinking from a single brightness transition', () => {
    const width = 20;
    const height = 10;
    const frames: Uint8Array[] = [];
    for (let frame = 0; frame < 60; frame++) {
      const image = new Uint8Array(width * height).fill(20);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x <= 8; x++) {
          image[y * width + x] = frame < 30 ? 20 : 180;
        }
      }
      const strobeOn = Math.floor(frame / 3.75) % 2 === 0;
      for (let y = 2; y <= 7; y++) {
        for (let x = 12; x <= 18; x++) {
          image[y * width + x] = strobeOn ? 220 : 20;
        }
      }
      frames.push(image);
    }

    const blob = largestModulatedBlob(
      periodicAmplitude(frames, 30, 4),
      width,
      height,
      0.15,
    );
    assert.deepEqual(
      { x0: blob.x0, y0: blob.y0, x1: blob.x1, y1: blob.y1 },
      { x0: 12, y0: 2, x1: 18, y1: 7 },
    );
  });
});
