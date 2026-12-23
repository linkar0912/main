import { createServerClient, type SetAllCookies } from "@supabase/ssr";
import { isAuthApiError, isAuthRetryableFetchError } from "@supabase/supabase-js";
import { personFromClaims, resolveApplicationAccess, type ApplicationAccess, type SignedInPerson } from "@/src/lib/auth/application-access";
import { clientAddress } from "@/src/lib/auth/client-address";
import { supabaseAuthCookieOptions } from "@/src/lib/auth/cookie-domain";
import { requestSessionCookies } from "@/src/lib/auth/request-session-cookies";
import { readWorkspaceChoice } from "@/src/lib/auth/workspace-choice";
import { getServerEnv } from "@/src/lib/env";
import { currentWorkspaceKey } from "@/src/lib/workspace-mcp/principal";
import { SessionCheckDeadlineError, createSessionCheck } from "@/src/lib/supabase/session-check";
import { visitorCredentials } from "@/src/lib/supabase/visitor-credentials";
import { cache } from "react";

export type AppSession = {
  userId: string;
  email: string;
  workspaceId: string;
};

export type ApplicationSessionValidationInput = AppSession & {
  claims: Record<string, unknown>;
};

export type GetValidatedSessionOptions = {
  validateApplicationSession?: (
    input: ApplicationSessionValidationInput,
  ) => boolean | Promise<boolean>;
};

type SessionClaims = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createServerClient>["auth"]["getClaims"]>>["data"]
>["claims"];

type CookiesToSet = Parameters<SetAllCookies>[0];

/** authUnavailable: Supabase Auth could not answer, so "no session" may be wrong. */
type ClaimsCheck =
  | { claims: SessionClaims; workspaceChoice: string | null; authUnavailable: false }
  | { claims: null; workspaceChoice?: undefined; authUnavailable: boolean };

/**
 * The verified claims of the request's Supabase session, or null claims when
 * there is no usable session. getClaims() could wait out auth-js's
 * token-refresh retries (about 25 s) while Supabase Auth is failing, so the
 * client uses the session check's fetch: the check gives up after two 5xx
 * answers in a row to a refresh, or after 10 s, and either way aborts every
 * later attempt, so a refresh cannot rotate the token after the route has
 * answered. A check that cannot finish is treated like a retryable error from
 * getClaims() always was: no session, so routes answer 401.
 *
 * Cookie writes wait until the check settles. Supabase's rate limit on token
 * refreshes counts this server's address, which every signed-in user shares,
 * so a 429 says nothing about this session; auth-js still removes the session
 * on it, and its cookie deletions (empty values) are dropped so the person is
 * not signed out. Cookies with a value, such as a rotated session, are kept.
 *
 * When the browser also sent a leftover host-only session, the client reads
 * the freshest one (request-session-cookies.ts) instead of refreshing the
 * stale one and deleting both.
 */
async function checkSessionClaims(): Promise<ClaimsCheck> {
  const env = getServerEnv();
  const { cookieStore, getAll, replacedFor, requestHeaders } = await requestSessionCookies(env.supabaseUrl);
  const writeCookies = (cookiesToSet: CookiesToSet) => {
    try {
      for (const { name, value, options } of cookiesToSet) cookieStore.set(name, value, options);
    } catch {
      // Called during a Server Component render, where the cookie store is
      // read-only; proxy.ts refreshes the session for that path instead.
    }
  };
  const pending: CookiesToSet = [];
  let settled = false;
  const visitor = clientAddress({ headers: requestHeaders }, env.trustedProxyHops);
  const { key, headers } = visitorCredentials(env, visitor);
  const sessionCheck = createSessionCheck({ visitor });
  const supabase = createServerClient(env.supabaseUrl, key, {
    cookieOptions: supabaseAuthCookieOptions(env),
    global: { fetch: sessionCheck.fetch, headers },
    cookies: {
      getAll,
      setAll: (cookiesToSet) => {
        if (settled) writeCookies(cookiesToSet);
        else pending.push(...cookiesToSet);
      },
    },
  });

  let check: ClaimsCheck;
  let rateLimited = false;
  // A swapped-in session that does not verify as the person it was chosen
  // for: none of the check's writes may reach the browser.
  let discardWrites = false;
  try {
    const { data, error } = await sessionCheck.run(supabase.auth.getClaims());
    rateLimited = Boolean(error && isAuthApiError(error) && error.status === 429);
    if (replacedFor !== null && (error || data?.claims?.sub !== replacedFor)) {
      discardWrites = true;
      check = { claims: null, authUnavailable: Boolean(error && (rateLimited || isAuthRetryableFetchError(error))) };
    } else if (error && (rateLimited || isAuthRetryableFetchError(error))) check = { claims: null, authUnavailable: true };
    else if (error || !data?.claims?.sub || !data.claims.email) check = { claims: null, authUnavailable: false };
    else check = { claims: data.claims, workspaceChoice: readWorkspaceChoice(cookieStore.getAll()), authUnavailable: false };
  } catch (error) {
    if (!(error instanceof SessionCheckDeadlineError || isAuthRetryableFetchError(error))) throw error;
    discardWrites = replacedFor !== null;
    check = { claims: null, authUnavailable: true };
  } finally {
    settled = true;
    if (!discardWrites) writeCookies(rateLimited ? pending.filter((cookie) => cookie.value) : pending);
  }
  return check;
}

/**
 * Verifies the Supabase session cookie and resolves it to this app's
 * {userId, workspaceId} shape. getClaims() verifies the JWT locally against
 * the project's cached JWKS (no network round-trip) since the project uses
 * asymmetric signing keys, refreshing first if the access token is close to
 * expiry. workspaceId is derived per-request from team membership (keyed by
 * email) rather than embedded in the token, since Supabase doesn't expose a
 * custom session claim shape without extra setup.
 *
 * authUnavailable says Supabase Auth could not answer, so a null session may
 * be wrong: a route can then say "try again shortly" instead of sending the
 * person to sign in.
 *
 * The `_request` parameter is reserved for symmetry with how route handlers
 * are typed (`(request: Request, context) => …`) and so a future change to
 * pull additional context (IP-bound rate limiting, request-scoped caches,
 * etc.) doesn't need to update every call site. It is intentionally unused
 * today - cookie reads happen via next/headers in checkSessionClaims().
 */
export async function checkValidatedSession(
  _request: Request,
  options: GetValidatedSessionOptions = {},
): Promise<RequestSessionCheck> {
  // A route that the Claude connection calls in-process: its key was checked
  // for this very request (workspace-mcp/keys.ts), and there is no cookie.
  const key = currentWorkspaceKey();
  if (key) return { session: { userId: key.userId, email: key.email, workspaceId: key.workspaceId }, authUnavailable: false };

  const check = await checkSessionClaims();
  if (!check.claims) return { session: null, authUnavailable: check.authUnavailable };

  const person = personFromClaims(check.claims);
  const access = await resolveApplicationAccess(person, { workspaceChoice: check.workspaceChoice });
  if (access.denied) return { session: null, authUnavailable: false };
  // A page still open on a workspace this person has lost since must not go on
  // working in their next one. proxy.ts opens that one with the next page load.
  if (check.workspaceChoice && check.workspaceChoice !== access.workspaceId) return { session: null, authUnavailable: false };

  const session = { userId: person.userId, email: access.email, workspaceId: access.workspaceId };
  const allowed = await (options.validateApplicationSession?.({
    ...session,
    claims: check.claims as Record<string, unknown>,
  }) ?? true);

  return { session: allowed ? session : null, authUnavailable: false };
}

/** checkValidatedSession's session alone: null when there is none, for whatever reason. */
export async function getValidatedSession(
  request: Request,
  options: GetValidatedSessionOptions = {},
): Promise<AppSession | null> {
  return (await checkValidatedSession(request, options)).session;
}

export type RequestSessionCheck = {
  session: AppSession | null;
  /** Supabase Auth could not answer (a 5xx, a 429, no answer in time), so a null session may be wrong. */
  authUnavailable: boolean;
};

/**
 * Request-scoped session resolution for Server Components (pages, layouts).
 * React cache() dedupes every call within one RSC render pass, so a layout
 * and its page can both ask for the session without repeating the Supabase
 * JWT verification and the access-state database queries.
 *
 * Route handlers must keep using getValidatedSession (or checkValidatedSession): cache() scopes to the
 * React render pass and offers no dedupe guarantees outside one, and the
 * options hook (validateApplicationSession) is a route-handler concern.
 */
export const getRequestSession = cache(async (): Promise<AppSession | null> => {
  const { person, access } = await checkSignedInPerson();
  return !person || access.denied ? null : { userId: person.userId, email: access.email, workspaceId: access.workspaceId };
});

/** A null person: nobody is signed in, or (authUnavailable) Supabase Auth could not say. */
export type SignedInPersonCheck =
  | { person: SignedInPerson; access: ApplicationAccess; authUnavailable: false }
  | { person: null; access?: undefined; authUnavailable: boolean };

/**
 * Who is signed in and whether they can open the app. For the few places that
 * must also work for someone who cannot: the sign-in page, the workspaces page
 * and its actions. Everything else uses the session, which is null for them.
 */
export async function checkSignedInPerson(): Promise<SignedInPersonCheck> {
  const check = await checkSessionClaims();
  if (!check.claims) return { person: null, authUnavailable: check.authUnavailable };
  const person = personFromClaims(check.claims);
  const access = await resolveApplicationAccess(person, { workspaceChoice: check.workspaceChoice });
  return access.denied === "session-ended"
    ? { person: null, authUnavailable: false }
    : { person, access, authUnavailable: false };
}

/**
 * The instant to store when revoking a user's sessions (session-cutoff.ts).
 * Token times have one-second resolution, so the instant is floored to the
 * second: otherwise a sign-in completed later within the same second as the
 * revocation would be rejected too.
 */
export function sessionRevocationInstant(now = Date.now()): string {
  return new Date(Math.floor(now / 1_000) * 1_000).toISOString();
}

function hasBackslashOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || value[i] === "\\") return true;
  }
  return false;
}

/** Anything but a path on this site becomes /dashboard, a repeated `?next=` (an array) included. */
export function safeNextPath(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !hasBackslashOrControlChar(value)
    ? value
    : "/dashboard";
}
