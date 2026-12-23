import { LINKAR_LINE } from "@/src/lib/automation/linkar-line";
import { useAccountIdentity } from "./app-shell";

/** Whether automatic messages end with Linkar's line. As where they are sent, only a plain no of the plan takes it off. */
export function useLinkarLine(): boolean {
  return useAccountIdentity().limits?.linkarLineEnabled !== false;
}

/** Says so where no phone shows the message. */
export function LinkarLineNote() {
  return useLinkarLine() ? <small className="muted">Every message ends with “{LINKAR_LINE}”, if there is room for it.</small> : null;
}
