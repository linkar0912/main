/** The same limits the server checks (src/lib/automation/definition.ts and the automation routes). */
export const DAILY_LIMIT_MAX = 1_000;
export const PRIORITY_LIMIT = 100;
export const REMINDER_DELAY_MAX_MINUTES = 10_080;

/** Names of the number fields, to ask the browser about them (see holdsNoNumber). */
export const DAILY_LIMIT_FIELD = "daily-limit";
export const PRIORITY_FIELD = "priority";
export const reminderDelayField = (index: number) => `reminder-delay-${index}`;

function isWholeNumber(text: string, min: number, max: number): boolean {
  const value = Number(text);
  return /^[+-]?\d+$/.test(text) && value >= min && value <= max;
}

/**
 * A number field with something else typed into it ("5,000", "10e") reads as
 * empty, which would save as "no limit". Only the browser knows better.
 */
function holdsNoNumber(root: ParentNode | null, field: string): boolean {
  return root?.querySelector<HTMLInputElement>(`input[name="${field}"]`)?.validity?.badInput === true;
}

export function dailyLimitProblem(value: string, root: ParentNode | null): string | null {
  const text = value.trim();
  if (text ? isWholeNumber(text, 1, DAILY_LIMIT_MAX) : !holdsNoNumber(root, DAILY_LIMIT_FIELD)) return null;
  return "Enter a whole number from 1 to 1,000, without a comma, or leave it empty for no limit.";
}

export function priorityProblem(value: string, root: ParentNode | null): string | null {
  const text = value.trim();
  if (text ? isWholeNumber(text, -PRIORITY_LIMIT, PRIORITY_LIMIT) : !holdsNoNumber(root, PRIORITY_FIELD)) return null;
  return "Enter a whole number from -100 to 100.";
}

export function reminderDelayProblem(value: string): string | null {
  return isWholeNumber(value.trim(), 1, REMINDER_DELAY_MAX_MINUTES)
    ? null
    : "Enter a whole number of minutes from 1 to 10080, which is 7 days.";
}
