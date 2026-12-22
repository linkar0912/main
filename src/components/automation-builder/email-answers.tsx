import { useState } from "react";
import { useAccountIdentity } from "../app-shell";
import { Field } from "./wizard";

const FULL_ADDRESS = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;

/**
 * Where the answers to an automation's email go. `chosen` is null until
 * somebody decides: then the address of whoever makes the automation is
 * suggested. It is known a moment after the page opens, so `edited` leaves it
 * out, or it would read as an unsaved change.
 */
export function useAnswerAddress(chosen: string | null) {
  const { email } = useAccountIdentity();
  const [pick, setPick] = useState(chosen);
  return {
    value: pick ?? email,
    edited: pick ?? "",
    set: setPick,
    /** Saved before the suggestion was known, so without one: keep showing that. */
    saved: () => {
      if (!email) setPick((current) => current ?? "");
    },
  };
}

export function answerAddressProblem(value: string): string | null {
  return !value.trim() || FULL_ADDRESS.test(value.trim()) ? null : "Enter a full email address, such as hello@your-site.com.";
}

export function AnswerAddressField({ value, onChange, error }: { value: string; onChange: (value: string) => void; error: string | null }) {
  return (
    <Field
      label="Send their answers to"
      optional
      hint="People who get the email can see this address. Leave it empty and you won’t get their answers."
      error={error}
    >
      <input type="email" value={value} onChange={(event) => onChange(event.target.value)} maxLength={254} placeholder="hello@your-site.com" />
    </Field>
  );
}
