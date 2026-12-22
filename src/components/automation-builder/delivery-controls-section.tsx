import { PRIORITY_FIELD } from "./numbers";
import { Field } from "./wizard";

export function AutomationPriorityField({ value, onChange, error }: { value: string; onChange: (value: string) => void; error?: string | null }) {
  return (
    <Field label="Priority" hint="When two automations match the same comment or message, only the higher number replies. A welcome message is still sent as well. Most people leave this at 0." error={error}>
      <input type="number" name={PRIORITY_FIELD} min={-100} max={100} value={value} onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}
