/**
 * When a Supabase session began, and whether a "sign out everywhere" ended it.
 *
 * Every token refresh gives a session a new `iat`, so comparing that alone
 * lets a session that was signed out come straight back. The `amr` claim holds
 * when the person really signed in; Supabase keeps it through refreshes and
 * only adds to it (a second factor), so its earliest entry is the sign-in.
 */
export type SessionTimes = {
  /** The access token's `iat`, in seconds. */
  issuedAt: number | null;
  /** When the person signed in, in seconds; null when the token does not say. */
  signedInAt: number | null;
};

export type SessionCutoff = {
  /** Access tokens issued before this are refused. */
  sessionInvalidBefore: string | null;
  /** Sessions that began before this are refused, however often they were refreshed. */
  signInInvalidBefore?: string | null;
};

export function sessionTimes(claims: Record<string, unknown>): SessionTimes {
  const issuedAt = typeof claims.iat === "number" ? claims.iat : null;
  const entries = Array.isArray(claims.amr) ? claims.amr : [];
  const times = entries.flatMap((entry: unknown) => {
    const timestamp = typeof entry === "object" && entry !== null ? (entry as { timestamp?: unknown }).timestamp : undefined;
    return typeof timestamp === "number" && Number.isFinite(timestamp) ? [timestamp] : [];
  });
  return { issuedAt, signedInAt: times.length > 0 ? Math.min(...times) : null };
}

/** Times are compared in milliseconds; a session that says nothing about when it began is refused. */
export function sessionHasEnded(times: SessionTimes, cutoff: SessionCutoff): boolean {
  const before = (seconds: number | null, instant: string) => seconds === null || seconds * 1000 < Date.parse(instant);
  if (cutoff.sessionInvalidBefore && before(times.issuedAt, cutoff.sessionInvalidBefore)) return true;
  return Boolean(cutoff.signInInvalidBefore && before(times.signedInAt ?? times.issuedAt, cutoff.signInInvalidBefore));
}
