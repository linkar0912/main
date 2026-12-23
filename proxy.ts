import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { isAuthApiError, isAuthRetryableFetchError } from "@supabase/supabase-js";
import { personFromClaims, resolveApplicationAccess, type ApplicationAccess } from "@/src/lib/auth/application-access";
import { clientAddress } from "@/src/lib/auth/client-address";
import { safeNextPath } from "@/src/lib/auth/session";
import { WORKSPACE_CHOICE_COOKIE, readWorkspaceChoice, workspaceChoiceCookieOptions } from "@/src/lib/auth/workspace-choice";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { SessionCheckDeadlineError, createSessionCheck } from "@/src/lib/supabase/session-check";
import { visitorCredentials } from "@/src/lib/supabase/visitor-credentials";
import { ADMIN_HOST, WORKSPACES_PATH, isAdminRoutePath, isProtectedAppPath, isWorkspacesPath, resolveHostRedirect, resolveRequestHostname } from "@/src/lib/site-routing";
import { supabaseAuthCookieOptions } from "@/src/lib/auth/cookie-domain";
import { leftoverSessionCookieDeletions, sessionCookieSelector, supabaseSessionStorageKey } from "@/src/lib/auth/session-cookie-cleanup";
import { httpsAddress } from "@/src/lib/security/https-redirect";
import { isCrossSiteRequest } from "@/src/lib/security/same-origin";
import { rememberPlanIntent } from "@/src/lib/billing/plan-intent-cookie";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Provider callbacks are server-to-server and authenticate with signatures;
// they never carry a browser Origin, so the cross-site check does not apply.
const PROVIDER_CALLBACK_PATHS = [
  "/api/meta/webhook",
  "/api/meta/deauthorize",
  "/api/meta/data-deletion",
  "/api/facebook/webhook",
  "/api/facebook/deauthorize",
  "/api/facebook/data-deletion",
  "/api/razorpay/webhook",
] as const;

function isProviderCallbackPath(pathname: string): boolean {
  return PROVIDER_CALLBACK_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

/**
 * No link or page of ours makes such an address, only probes and mangled copies
 * do: a NUL character, which Postgres refuses, or a path whose %-codes do not
 * decode, which Next answers with a 500.
 */
function isMalformedAddress(url: { pathname: string; search: string }): boolean {
  if (`${url.pathname}${url.search}`.includes("%00")) return true;
  try {
    decodeURIComponent(url.pathname);
    return false;
  } catch {
    return true;
  }
}

const SESSION_CHECK_RETRY_AFTER_SECONDS = "5";
/** After a 429, which refills over a minute (visitor-limits.ts, token-refresh.ts). */
const RATE_LIMIT_RETRY_AFTER_SECONDS = "60";

function errorDetails(error: unknown): Record<string, unknown> {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(code ? { code } : {}),
  };
}

// The Fetch Metadata header is the reliable signal: Next strips its own RSC
// headers before Proxy runs, and a client-side navigation or prefetch is a
// fetch() with sec-fetch-dest "empty". Older clients without it fall back to
// whether they asked for HTML.
function isDocumentRequest(request: NextRequest): boolean {
  const destination = request.headers.get("sec-fetch-dest");
  if (destination) return destination === "document";
  return request.headers.get("sec-fetch-mode") === "navigate" || (request.headers.get("accept") ?? "").includes("text/html");
}

const sessionCheckUnavailablePage = (again: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Linkar is briefly unavailable</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:Canvas;color:CanvasText}
main{max-width:28rem;text-align:center}
h1{font-size:1.25rem;margin:0 0 8px}
p{margin:0 0 20px;line-height:1.5}
a{display:inline-block;padding:10px 18px;border-radius:8px;background:CanvasText;color:Canvas;text-decoration:none}
</style>
</head>
<body>
<main>
<h1>We could not check your sign-in</h1>
<p>This is a brief problem on our side, and you have not been signed out. Please try again in ${again}.</p>
<a href="">Try again</a>
</main>
</body>
</html>
`;

/**
 * "Could not check" is not "signed out": when Supabase Auth or the database is
 * failing, a redirect to /login would look like a mass logout and send
 * everyone into a sign-in loop that adds load. Answer 503 with Retry-After
 * instead, keeping any refreshed session cookies the check already set.
 */
function sessionCheckUnavailable(request: NextRequest, checked: NextResponse, stage: "claims" | "access", error: unknown): NextResponse {
  logger.error("Proxy could not check the session; answering 503", {
    stage,
    path: request.nextUrl.pathname,
    ...errorDetails(error),
  });
  const rateLimited = isAuthApiError(error) && error.status === 429;
  const headers = { "Retry-After": rateLimited ? RATE_LIMIT_RETRY_AFTER_SECONDS : SESSION_CHECK_RETRY_AFTER_SECONDS, "Cache-Control": "no-store" };
  const unavailable = request.nextUrl.pathname.startsWith("/api/")
    ? NextResponse.json({ error: "session_check_unavailable", retryable: true }, { status: 503, headers })
    : isDocumentRequest(request)
      ? new NextResponse(sessionCheckUnavailablePage(rateLimited ? "a minute" : "a few seconds"), { status: 503, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } })
      // RSC fetches: on a non-OK answer a client-side navigation falls back
      // to a full page load, which gets the page above, and a prefetch is
      // simply dropped.
      : new NextResponse(null, { status: 503, headers });
  for (const cookie of checked.cookies.getAll()) unavailable.cookies.set(cookie);
  return unavailable;
}

// Canonicalizes the marketing and app hosts, then applies an optimistic gate
// to authenticated page routes. The gate also refreshes the Supabase session
// cookie (via getClaims()) so it stays fresh across page navigations without
// every page needing its own refresh logic. Each API route still independently
// verifies via getValidatedSession(); Proxy is not the source of truth for
// authorization (see Next.js's Proxy guidance against using it as one).
export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (isMalformedAddress(request.nextUrl)) {
    return pathname.startsWith("/api/")
      ? NextResponse.json({ error: "malformed_address" }, { status: 400 })
      : new NextResponse("This address is not valid.", { status: 400 });
  }
  // Short links are here for the check above only; they work on every host.
  if (pathname.startsWith("/r/")) return NextResponse.next();
  // Design previews (app/dev-preview) render screens with sample data for
  // local review only. Their pages call notFound() outside development, but a
  // statically prerendered not-found shell is still served with HTTP 200, so
  // answer production requests with a real 404 before Next renders anything.
  if ((pathname === "/dev-preview" || pathname.startsWith("/dev-preview/")) && process.env.NODE_ENV !== "development") {
    return new NextResponse(null, { status: 404 });
  }
  // Every state-changing API call made with a browser session must come from
  // our own pages. SameSite=Lax already blocks most cross-site POSTs, but the
  // session cookie is scoped to the parent domain, so a sibling subdomain is
  // "same-site"; this closes that gap for all routes in one place.
  if (pathname.startsWith("/api/") && !SAFE_METHODS.has(request.method) && !isProviderCallbackPath(pathname) && isCrossSiteRequest(request)) {
    return NextResponse.json({ error: "cross_site_request" }, { status: 403 });
  }
  // Someone who opened an http:// link moves to https before they can type a
  // password. "private" keeps the redirect out of any cache that visitors on
  // https share.
  if (!isProviderCallbackPath(pathname)) {
    const secure = httpsAddress(request, getServerEnv);
    if (secure) return NextResponse.redirect(secure, { status: 308, headers: { "Cache-Control": "private" } });
  }
  if (pathname.startsWith("/api/") && !isAdminRoutePath(pathname)) return NextResponse.next();

  const env = getServerEnv();

  const hostname = resolveRequestHostname(request.headers, request.nextUrl.hostname);

  // A browser can still hold host-only session cookies from before they moved
  // to Domain=linkar.in, and sends them beside the shared ones; read as is,
  // the stale session shadows the fresh one (session-cookie-cleanup.ts). The
  // raw header is the only place duplicate names survive. The selector makes
  // its choice once, and again only after the session check writes a
  // session cookie into request.cookies.
  const selectSession = sessionCookieSelector(supabaseSessionStorageKey(env.supabaseUrl), request.headers.get("cookie"));
  // What the browser sent, before the session check writes anything.
  const sent = selectSession(request.cookies.getAll());
  // Session cookie names the session check wrote: a refresh or a removal.
  const written = new Set<string>();
  // Every response also carries the deletions that clean up after the
  // session cookies the browser sent. `changed` names the session cookies
  // the session check changed: everything it wrote, except on a 429, which
  // passes on only the cookies it keeps so the person stays signed in. The
  // deletions are appended last because each response.cookies.set rewrites
  // the Set-Cookie headers, and as raw headers because Next's cookie API
  // keeps one entry per name, where these sit beside the shared cookies' own.
  const respond = (result: NextResponse, changed: ReadonlySet<string> = written): NextResponse => {
    for (const deletion of leftoverSessionCookieDeletions({ origins: env, hostname, selection: sent, written: changed })) result.headers.append("set-cookie", deletion);
    return result;
  };

  const hostRedirect = resolveHostRedirect(hostname, request.nextUrl.pathname, new URL(env.adminUrl).host);
  if (hostRedirect) {
    const baseUrl = hostRedirect.target === "admin" ? env.adminUrl : hostRedirect.target === "app" ? env.appUrl : env.publicSiteUrl;
    const destination = new URL(hostRedirect.pathname, baseUrl);
    destination.search = request.nextUrl.search;
    // A marketing page asked for on the app or admin host has one permanent
    // home on the marketing host, so say so with a 308 and let search engines
    // consolidate on it. Every other hop stays temporary (307): /login,
    // /signup and the other app routes moving to app., the owner console
    // moving to admin., and the bare app and admin roots (/dashboard, /admin).
    return respond(NextResponse.redirect(destination, hostRedirect.target === "marketing" ? 308 : 307));
  }

  // Public marketing, legal, and authentication routes should not be sent
  // through the session gate. Their host canonicalization above is separate
  // from authorization so the same app build can serve both domains safely.
  // /signup and /login also remember a plan picked on /pricing (plan-intent-cookie.ts).
  if (!isProtectedAppPath(request.nextUrl.pathname)) return respond(rememberPlanIntent(request, NextResponse.next(), env));

  const response = NextResponse.next();
  const isAdminRoute = isAdminRoutePath(request.nextUrl.pathname);
  // Caps the check at 10 s and gives up after two 5xx answers in a row to a
  // token refresh, instead of waiting out auth-js's retries (session-check.ts).
  const visitor = clientAddress(request, env.trustedProxyHops);
  const { key, headers } = visitorCredentials(env, visitor);
  const sessionCheck = createSessionCheck({ visitor });
  const supabase = createServerClient(env.supabaseUrl, key, {
    cookieOptions: supabaseAuthCookieOptions(env),
    global: { fetch: sessionCheck.fetch, headers },
    cookies: {
      getAll: () => selectSession(request.cookies.getAll()).cookies,
      setAll: (cookiesToSet) => {
        for (const { name, value, options } of cookiesToSet) {
          written.add(name);
          request.cookies.set(name, value);
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  let claims: Awaited<ReturnType<typeof supabase.auth.getClaims>>;
  try {
    claims = await sessionCheck.run(supabase.auth.getClaims());
  } catch (error) {
    if (error instanceof SessionCheckDeadlineError || isAuthRetryableFetchError(error)) {
      // A swapped-in session was never verified (see below): keep none of its writes.
      if (sent.replacedFor !== null) return respond(sessionCheckUnavailable(request, NextResponse.next(), "claims", error), new Set());
      return respond(sessionCheckUnavailable(request, response, "claims", error));
    }
    throw error;
  }
  const { data, error } = claims;
  const login = new URL("/login", hostname.toLowerCase().replace(/:\d+$/, "") === ADMIN_HOST || request.nextUrl.pathname.startsWith("/admin") ? env.adminUrl : env.appUrl);
  // safeNextPath rejects off-site paths ("//evil.example") and control
  // characters; we re-use it so a crafted /help?x=1%0d%0anext=… cannot smuggle
  // headers or a different login next into the redirect.
  login.searchParams.set("next", safeNextPath(`${request.nextUrl.pathname}${request.nextUrl.search}`));
  // A session other than the one @supabase/ssr would read was swapped in
  // because a leftover shadowed it. Whose it is is known only now that
  // Supabase has verified it: if it is not the person it was chosen for (a
  // cookie added from another host can claim anyone), pass on none of the
  // check's writes, neither a refreshed session nor auth-js's deletions.
  if (sent.replacedFor !== null && (error || data?.claims?.sub !== sent.replacedFor)) {
    const unavailable = error && (isAuthRetryableFetchError(error) || (isAuthApiError(error) && error.status === 429));
    return respond(unavailable ? sessionCheckUnavailable(request, NextResponse.next(), "claims", error) : NextResponse.redirect(login), new Set());
  }
  // A network failure or a 5xx from Supabase Auth says nothing about the
  // session. Only a definite answer (no session, a bad token) means sign in.
  if (error && isAuthRetryableFetchError(error)) return respond(sessionCheckUnavailable(request, response, "claims", error));
  // Supabase's rate limit on token refreshes counts this server's address,
  // which every signed-in user shares, so a 429 says nothing about this
  // session either. auth-js has already queued deletion of the session
  // cookies (empty values) on `response`, so start from a fresh response and
  // pass on only cookies it set: the person stays signed in.
  if (error && isAuthApiError(error) && error.status === 429) {
    const kept = NextResponse.next();
    for (const cookie of response.cookies.getAll()) if (cookie.value) kept.cookies.set(cookie);
    return respond(sessionCheckUnavailable(request, kept, "claims", error), new Set(kept.cookies.getAll().map(({ name }) => name)));
  }
  if (!error && data?.claims?.sub && data.claims.email) {
    // Admin authorization is intentionally separate from workspace access:
    // the platform owner may have no workspace membership at all. Let the
    // owner-console DAL perform the authoritative allowlist/MFA checks.
    // The workspaces page is for people who cannot open the app.
    if (isAdminRoute || isWorkspacesPath(request.nextUrl.pathname)) return respond(response);

    const workspaceChoice = readWorkspaceChoice(request.cookies.getAll());
    let access: ApplicationAccess;
    try {
      access = await resolveApplicationAccess(personFromClaims(data.claims), { workspaceChoice });
    } catch (accessError) {
      // A database error (a pool timeout, an outage) is "could not check".
      // A denial is a definite answer.
      return respond(sessionCheckUnavailable(request, response, "access", accessError));
    }
    if (!access.denied) {
      // The page being loaded shows this workspace, so its requests name it too:
      // once the person loses it they stop, instead of going on in another one
      // (checkValidatedSession in session.ts).
      if (workspaceChoice !== access.workspaceId && isDocumentRequest(request)) {
        response.cookies.set(WORKSPACE_CHOICE_COOKIE, access.workspaceId, workspaceChoiceCookieOptions(env.appUrl));
      }
      return respond(response);
    }
    // Signing in again cannot help someone whose session is fine, so the
    // workspaces page tells them why the app is closed to them. They stay
    // signed in, so a refreshed session goes along.
    if (access.denied !== "session-ended") {
      const workspaces = new URL(WORKSPACES_PATH, env.appUrl);
      workspaces.search = login.search;
      const explained = NextResponse.redirect(workspaces);
      for (const cookie of response.cookies.getAll()) explained.cookies.set(cookie);
      return respond(explained);
    }
  }

  return respond(NextResponse.redirect(login));
}

export const config = {
  // /activity is the per-workspace activity feed, gated like every other
  // authenticated page. New gated routes should be appended here - keep the
  // list aligned with the routes that render <AppShell> in app/.
  matcher: [
    "/",
    "/auth/:path*",
    "/login/:path*",
    "/signup/:path*",
    "/forgot-password/:path*",
    "/reset-password/:path*",
    "/pricing/:path*",
    "/features/:path*",
    "/solutions/:path*",
    "/templates/:path*",
    "/privacy/:path*",
    "/terms/:path*",
    "/acceptable-use/:path*",
    "/cookies/:path*",
    "/data-processing/:path*",
    "/service-providers/:path*",
    "/data-deletion/:path*",
    "/support/:path*",
    "/refund-policy/:path*",
    "/contact/:path*",
    "/dashboard/:path*",
    "/activity/:path*",
    "/automations/:path*",
    "/contacts/:path*",
    "/insights/:path*",
    "/quick-automation/:path*",
    "/settings/:path*",
    "/profile/:path*",
    "/help/:path*",
    "/onboarding/:path*",
    "/workspaces/:path*",
    "/admin/:path*",
    "/api/:path*",
    "/r/:path*",
    "/dev-preview/:path*",
  ],
};
