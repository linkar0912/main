import type { AuthEmailFailures } from "@/src/lib/auth/auth-email-failures";
import type { SystemIncidentCandidate } from "./incidents";

export const AUTH_EMAILS_FINGERPRINT = "auth:emails";
/** From this many in an hour, it is no longer one unlucky person. */
const CRITICAL_FROM = 5;

/**
 * Confirmation and password emails come from Supabase Auth, and the page
 * cannot say when one is not sent (src/lib/auth/auth-email-failures.ts). New
 * customers would simply not arrive, so the owner is told.
 */
export function authEmailIncidents(failures: AuthEmailFailures | null | undefined): SystemIncidentCandidate[] {
  if (!failures?.lastHour) return [];
  const { lastHour, latest } = failures;
  return [{
    fingerprint: AUTH_EMAILS_FINGERPRINT,
    source: "auth",
    title: "Sign-in emails are not going out",
    detail: `${lastHour === 1 ? "1 confirmation or password email was" : `${lastHour.toLocaleString("en-IN")} confirmation or password emails were`} not sent in the last hour${latest ? ` (last one: ${latest})` : ""}. Check the email settings and limits of Supabase Auth.`,
    severity: lastHour >= CRITICAL_FROM ? "CRITICAL" : "WARNING",
  }];
}
