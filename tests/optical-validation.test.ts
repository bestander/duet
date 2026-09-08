import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shouldSaveValidation } from '../src/optical/validation.js';

describe('timer validation decision', () => {
  it('saves matching or explicitly overridden calibration', () => {
    assert.equal(shouldSaveValidation('match'), true);
    assert.equal(shouldSaveValidation('override'), true);
  });

  it('does not save a rejected calibration', () => {
    assert.equal(shouldSaveValidation('reject'), false);
  });
});
