import { AlertTriangle } from "lucide-react";
import { useAccountIdentity } from "../app-shell";

/** False only when the server said it cannot send emails: whatever promises one then says so. */
export function useCanSendEmail(): boolean {
  return useAccountIdentity().emailReady !== false;
}

export function EmailNotReadyNote() {
  return (
    <p className="builder-callout is-warning" role="note">
      <AlertTriangle size={16} aria-hidden />
      <span>Linkar can’t send emails yet, so nobody would get this one. For now, put the link in your thank-you message.</span>
    </p>
  );
}
