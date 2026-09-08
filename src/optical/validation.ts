export type TimerValidationChoice = 'match' | 'reject' | 'override';

export function shouldSaveValidation(choice: TimerValidationChoice): boolean {
  return choice === 'match' || choice === 'override';
}
