// This module must not import next/headers, so proxy.ts can use it as well as
// route handlers.
import { createHash } from "node:crypto";
import { visitorNetwork } from "@/src/lib/auth/client-address";

/** For this long after a refresh, Supabase gives the old token the same session again (its reuse interval). */
const KEPT_MS = 10_000;
/** One refresh gives up after this long, however many requests wait for it. */
const REFRESH_TIMEOUT_MS = 8_000;
/** Sessions Supabase refused to refresh, from one visitor, before it is not asked about any more of them. */
export const REFUSED_REFRESHES_PER_VISITOR = 15;
const REFUSED_WINDOW_MS = 5 * 60_000;
const MAX_VISITORS = 10_000;

type Answer = { status: number; headers: [string, string][]; body: string };
type Refresh = { answer: Promise<Answer>; waiting: number; abandon: () => void; keptUntil: number };

// The proxy and every route have their own copy of this module, in one process.
const globalForRefreshes = globalThis as unknown as {
  linkarTokenRefreshes?: { refreshes: Map<string, Refresh>; refused: Map<string, { count: number; until: number }> };
};
const { refreshes, refused } = (globalForRefreshes.linkarTokenRefreshes ??= { refreshes: new Map(), refused: new Map() });

/** Drops every answer kept for a moment. */
export function forgetRefreshes(): void {
  for (const [key, refresh] of refreshes) if (refresh.keptUntil) refreshes.delete(key);
}

/**
 * fetch for Supabase calls made for one visitor (clientAddress). Supabase
 * limits how often one address may refresh a session or sign in, and counts
 * every visitor as this server, so one page or one person must not use up what
 * all of them share:
 *
 * - The requests a page makes together, all with the same expired session,
 *   refresh it once.
 * - A visitor who keeps sending sessions that are not valid gets Supabase's
 *   own "too many requests" answer from here, which nobody treats as signed out.
 */
export function visitorFetch(visitor: string): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const token = url.includes("grant_type=refresh_token") ? refreshTokenIn(init?.body) : null;
    if (token === null) {
      // Nobody gets a session back that has just been signed out.
      if (url.includes("/logout")) forgetRefreshes();
      return fetch(input, init);
    }

    // auth-js tries again after an abort, too.
    init?.signal?.throwIfAborted();
    const key = createHash("sha256").update(`${url}\0${token}`).digest("base64url");
    let refresh = refreshes.get(key);
    if (refresh?.keptUntil && refresh.keptUntil <= Date.now()) refresh = undefined;
    if (!refresh) {
      const network = visitorNetwork(visitor);
      if (!mayAsk(network)) return tooManyRequests();
      refresh = startRefresh(key, input, init, network);
    }
    const { status, headers, body } = await waitFor(refresh, init?.signal ?? undefined);
    return new Response(body || null, { status, headers });
  };
}

function refreshTokenIn(body: BodyInit | null | undefined): string | null {
  try {
    const { refresh_token: token } = JSON.parse(String(body)) as { refresh_token?: unknown };
    return typeof token === "string" && token ? token : null;
  } catch {
    return null;
  }
}

function startRefresh(key: string, input: RequestInfo | URL, init: RequestInit | undefined, network: string): Refresh {
  const abandoned = new AbortController();
  const refresh: Refresh = {
    waiting: 0,
    keptUntil: 0,
    abandon: () => abandoned.abort(),
    answer: (async () => {
      const response = await fetch(input, { ...init, signal: AbortSignal.any([AbortSignal.timeout(REFRESH_TIMEOUT_MS), abandoned.signal]) });
      // fetch has already decompressed the body.
      const headers = [...response.headers].filter(([name]) => name !== "content-encoding" && name !== "content-length");
      return { status: response.status, headers, body: await response.text() };
    })(),
  };
  refreshes.set(key, refresh);
  const forget = () => {
    if (refreshes.get(key) === refresh) refreshes.delete(key);
  };
  refresh.answer.then(
    ({ status }) => {
      const about = aboutTheSession(status);
      if (!about || status < 400) giveBack(network);
      if (!about) return forget();
      refresh.keptUntil = Date.now() + KEPT_MS;
      setTimeout(forget, KEPT_MS).unref();
    },
    () => {
      giveBack(network);
      forget();
    },
  );
  return refresh;
}

/** A 429 or a 5xx says nothing about the session, so the next request asks again. */
function aboutTheSession(status: number): boolean {
  return status < 500 && status !== 429;
}

/** The refresh's answer, or the caller's own abort. With nobody left waiting the refresh stops, so it cannot renew a session after everyone has been answered. */
async function waitFor(refresh: Refresh, signal: AbortSignal | undefined): Promise<Answer> {
  refresh.waiting += 1;
  let stopListening = () => {};
  try {
    if (!signal) return await refresh.answer;
    const gaveUp = new Promise<never>((_, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      stopListening = () => signal.removeEventListener("abort", onAbort);
    });
    return await Promise.race([refresh.answer, gaveUp]);
  } finally {
    stopListening();
    refresh.waiting -= 1;
    if (refresh.waiting === 0 && !refresh.keptUntil) refresh.abandon();
  }
}

/** Counted before Supabase answers, so a burst cannot slip through; a refresh that works is not counted. */
function mayAsk(network: string): boolean {
  if (network === "unknown") return true;
  const now = Date.now();
  let entry = refused.get(network);
  if (!entry || entry.until <= now) {
    if (refused.size >= MAX_VISITORS) for (const [other, { until }] of refused) if (until <= now) refused.delete(other);
    if (refused.size >= MAX_VISITORS) refused.delete(refused.keys().next().value as string);
    entry = { count: 0, until: now + REFUSED_WINDOW_MS };
    refused.set(network, entry);
  }
  if (entry.count >= REFUSED_REFRESHES_PER_VISITOR) return false;
  entry.count += 1;
  return true;
}

function giveBack(network: string): void {
  const entry = refused.get(network);
  if (entry && entry.count > 0) entry.count -= 1;
}

/** What Supabase answers over its own limit. */
function tooManyRequests(): Response {
  return Response.json({ code: 429, error_code: "over_request_rate_limit", msg: "Request rate limit reached" }, { status: 429 });
}
