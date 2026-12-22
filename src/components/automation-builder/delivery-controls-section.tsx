import { Field } from "./wizard";

export function AutomationPriorityField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <Field label="Priority" hint="When two automations match the same comment or message, only the higher number replies. A welcome message is still sent as well. Most people leave this at 0.">
      <input type="number" min={-100} max={100} value={value} onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}
