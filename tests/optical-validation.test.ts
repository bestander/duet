import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PHONE_VALIDATION_INSTRUCTIONS,
  VALIDATION_LABELS,
  shouldSaveValidation,
} from '../src/optical/validation.js';

describe('timer validation decision', () => {
  it('saves matching or explicitly overridden calibration', () => {
    assert.equal(shouldSaveValidation('match'), true);
    assert.equal(shouldSaveValidation('override'), true);
  });

  it('does not save a rejected calibration', () => {
    assert.equal(shouldSaveValidation('reject'), false);
  });

  it('requires recording the encoded freeze transition', () => {
    const instructions = PHONE_VALIDATION_INSTRUCTIONS.join(' ');
    assert.match(instructions, /60 fps or slow motion/i);
    assert.match(instructions, /same phone frame/i);
    assert.match(instructions, /eventually.*not enough/i);
    assert.match(VALIDATION_LABELS.match, /Freeze transition matches/i);
    assert.match(VALIDATION_LABELS.reject, /does not match/i);
  });
});
