export type TimerValidationChoice = 'match' | 'reject' | 'override';

export const PHONE_VALIDATION_INSTRUCTIONS = [
  'Record both displays together with your phone.',
  'Use 60 fps or slow motion if available.',
  'Keep recording until both displays show FREEZE.',
  'Scrub frame by frame: both displays must enter FREEZE in the same phone frame.',
  'Both eventually showing the same frozen value is not enough.',
] as const;

export const VALIDATION_LABELS = {
  match: 'Freeze transition matches within one phone frame — save',
  reject: 'Freeze transition does not match — do not save',
  override: 'Save anyway',
} as const;

export function shouldSaveValidation(choice: TimerValidationChoice): boolean {
  return choice === 'match' || choice === 'override';
}
