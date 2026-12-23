import type { ConnectionStatus, MemberRole } from "../repository";
import type { BillingCatalogPlan } from "../billing/types";
import type { EffectiveEntitlements } from "../entitlements/types";
import type { WorkspaceLimits } from "../entitlements/refusal";
import type { OnboardingSummary } from "../onboarding/status";
import type { PlanIntent } from "../billing/plan-intent";
import { DEFAULT_RANGE, parseRange, type AnalyticsRange } from "../analytics-range";
import { forgetMedia } from "./media-pages";
import { timeLimit } from "./time-limit";

export type WorkspaceBootstrap = {
  email: string;
  role: MemberRole;
  plan: string;
  planName?: string;
  /** What the plan allows, so a screen can say no before any work is done; absent from older payloads. */
  limits?: WorkspaceLimits;
  igAvatarUrl?: string | null;
  platformOwner: boolean;
  /** Whether Facebook Pages are offered here (src/lib/facebook/access.ts); null when it could not be read. */
  facebookPages?: boolean | null;
  /**
   * Runtime SUPPORT_EMAIL, carried on the shell payload so the help centre can
   * render as a static client page instead of a force-dynamic server page that
   * blocks every navigation on a fresh server round trip.
   */
  supportEmail?: string;
  /** False while this server cannot send emails; absent from older payloads. */
  emailReady?: boolean;
  /**
   * "demo" when the deployment has no database or Redis configured. Config-only
   * on the server, so reading it here costs nothing - unlike /api/health, which
   * probes both dependencies on every call.
   */
  mode?: "demo" | "configured";
  /**
   * First-time onboarding: whether to redirect into /onboarding, which Home
   * cards to show, saved goals and the name they gave. null when it could not
   * be read (never redirect on an error); absent from older payloads.
   */
  onboarding?: OnboardingSummary | null;
  /** A paid plan picked on /pricing that is still waiting for checkout (owners only). */
  planIntent?: PlanIntent | null;
  /** The workspace this answer is about; absent from older payloads. */
  workspaceId?: string;
  /** Every workspace the person is in. `open` is false for one that is suspended or closing. */
  workspaces?: Array<{ id: string; name: string; open: boolean }>;
};

/**
 * The signed-in person's own account record. Separate from the shell bootstrap
 * because it needs a Supabase getUser() round trip for memberSince /
 * emailVerified, which no other page should have to wait on.
 */
export type AccountProfile = {
  id: string;
  email: string;
  workspaceId: string;
  role: MemberRole;
  plan: string;
  planName?: string;
  memberSince: string | null;
  emailVerified: boolean;
  /** False for someone who only ever signed in with Google or Facebook. */
  hasPassword?: boolean;
  /** Whether a password change needs the code of an authenticator app. */
  authenticator?: boolean;
};

export type InstagramConnectionSummary = {
  id: string;
  igUserId: string;
  username: string;
  status: ConnectionStatus;
  connectedAt: string;
  /** More accounts than the plan allows: this one stays connected but does not answer. */
  planLimited?: boolean;
  profilePictureUrl?: string | null;
};

export type FacebookPageSummary = {
  id: string;
  pageId: string;
  pageName: string;
  status: ConnectionStatus;
  connectedAt: string;
  planLimited?: boolean;
  avatarUrl?: string;
};

export type TeamOverview = {
  /** `id` is what /api/team/members/:id takes; older payloads may lack it. `joined`: they have signed in here. */
  members: Array<{ id?: string; email: string; role: string; joined?: boolean }>;
  invitations: Array<{ id: string; email: string; role: string; expiresAt: string }>;
};

export type MessagingSettings = {
  /** Null while quiet hours are off. */
  quietHours: { startHour: number; endHour: number; timezone: string } | null;
  /** Null until the workspace chooses one. */
  timezone: string | null;
};

export type BillingView = {
  catalog: BillingCatalogPlan[];
  canManage: boolean;
  billingConfigured: boolean;
  billingMissing?: string[];
  entitlementPlanKey: string;
  /** The plan in force by name; it can be one the owner made that is not in the catalog. */
  entitlementPlanName?: string;
  /** What the workspace may use, custom limits included. Null is unlimited. */
  limits?: Partial<Omit<EffectiveEntitlements, "planKey" | "planName">>;
  /** Switched off because the plan has no room; back by themselves once it has. */
  waiting?: Record<"accounts" | "automations" | "sequences", Array<{ id: string; name: string }>>;
  inviteAccess?: { planName: string; expiresAt: string } | null;
  /** A payment was made and Razorpay has not confirmed it yet. */
  paymentProcessing?: boolean;
  /** The payment for a new plan failed or never came, so that plan did not start. */
  paymentNotReceived?: boolean;
  deliveriesUsed: number;
  subscription: null | BillingSubscriptionView;
};

export type BillingSubscriptionView = {
  status: string;
  planId?: string;
  planName?: string | null;
  interval?: "MONTHLY" | "ANNUAL";
  /** What Razorpay charges each time. */
  pricePaise?: number | null;
  currentPeriodStart?: string | null;
  currentPeriodEnd?: string | null;
  paidThroughAt?: string | null;
  /** When paid features stop; null while nothing says they will. */
  accessEndsAt?: string | null;
  cancelAtPeriodEnd?: boolean;
  pendingPlanId?: string | null;
  pendingPlanName?: string | null;
  pendingInterval?: "MONTHLY" | "ANNUAL" | null;
  /** Asked of Razorpay, and its answer was lost: `cancel`, `change_now` or `change_later`. */
  unconfirmedAction?: string | null;
  paymentMethod?: string | null;
};

export type InsightsDayPoint = { day: string; count: number };
export type InsightsOverview = {
  timeseries?: {
    days?: number;
    /** The clock these days follow. */
    timeZone?: string;
    participantsPerDay?: InsightsDayPoint[];
    sentPerDay?: InsightsDayPoint[];
  };
  /** Different people over the whole window. */
  reached?: number;
  /** Totals for the window before the series, for "up 18% on the previous 14 days". */
  previous?: { sent?: number; reached?: number };
  capturedEmails?: number;
  optedOut?: number;
};

export type WorkspaceResourceKey =
  | "bootstrap"
  | "account-profile"
  | "instagram-connections"
  | "facebook-pages"
  | "team-overview"
  | "messaging-settings"
  | "billing"
  | "insights-overview";

type ClientCache<T> = {
  value?: T;
  pending?: Promise<T>;
  fetchedAt?: number;
  /** When the last request started, whether it then worked or failed. */
  attemptedAt?: number;
  fetcher?: typeof fetch;
};

// Two minutes, not thirty seconds: stale entries are already served
// immediately while a background refresh runs, so a longer freshness window
// only cuts repeat request volume - the UI never blocks on a stale value.
const FRESH_FOR_MS = 120_000;

const BOOTSTRAP_URL = "/api/workspace/bootstrap";
const bootstrapCache: ClientCache<WorkspaceBootstrap> = {};
const accountProfileCache: ClientCache<AccountProfile> = {};
const connectionsCache: ClientCache<InstagramConnectionSummary[]> = {};
const facebookPagesCache: ClientCache<FacebookPageSummary[]> = {};
const teamOverviewCache: ClientCache<TeamOverview> = {};
const messagingSettingsCache: ClientCache<MessagingSettings> = {};
const billingCache: ClientCache<BillingView> = {};
/** One cache per window, so switching Home between 7 / 14 / 30 days back and forth is instant. */
const insightsOverviewCaches = new Map<AnalyticsRange, ClientCache<InsightsOverview>>();

function insightsOverviewCache(days: AnalyticsRange): ClientCache<InsightsOverview> {
  let cache = insightsOverviewCaches.get(days);
  if (!cache) {
    cache = {};
    insightsOverviewCaches.set(days, cache);
  }
  return cache;
}

async function requestJson<T>(url: string, select: (payload: unknown) => T): Promise<T> {
  const response = await fetch(url, { signal: timeLimit() });
  if (!response.ok) {
    const error = new Error(`Could not load ${url}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return select(await response.json());
}

function wrappedData<T>(url: string): (payload: unknown) => T {
  return (payload) => {
    const data = (payload as { data?: T }).data;
    if (data === undefined) throw new Error(`Missing data from ${url}`);
    return data;
  };
}

/**
 * Sends one request for a cache entry. Only the entry's current request
 * writes to it: once an invalidation has started a newer one (or reset the
 * entry), an older answer arriving late, worked or failed, still settles for
 * its own caller but never overwrites the newer value or clears the newer
 * request.
 */
function startRequest<T>(cache: ClientCache<T>, url: string, select: (payload: unknown) => T): Promise<T> {
  cache.attemptedAt = Date.now();
  const pending: Promise<T> = requestJson(url, select)
    .then((value) => {
      if (cache.pending === pending) {
        cache.value = value;
        cache.fetchedAt = Date.now();
        cache.pending = undefined;
      }
      return value;
    })
    .catch((error: unknown) => {
      if (cache.pending === pending) cache.pending = undefined;
      throw error;
    });
  cache.pending = pending;
  return pending;
}

/**
 * A replaced fetch implementation indicates a new test/runtime boundary, so
 * the entry starts over. In the browser the native fetch reference stays
 * stable for the session.
 */
function adoptFetcher(cache: ClientCache<unknown>): void {
  if (cache.fetcher === fetch) return;
  resetCache(cache);
  cache.fetcher = fetch;
}

function sharedRequest<T>(cache: ClientCache<T>, url: string, select: (payload: unknown) => T, waitForStaleRefresh = false): Promise<T> {
  adoptFetcher(cache);
  if (cache.value !== undefined && cache.fetchedAt !== undefined) {
    if (Date.now() - cache.fetchedAt < FRESH_FOR_MS) return Promise.resolve(cache.value);
    if (!cache.pending) {
      // Keep confirmed content visible while a stale entry refreshes. The
      // rejection handler prevents an unavailable refresh from becoming an
      // unhandled promise; the last confirmed value stays available.
      void startRequest(cache, url, select).catch(() => undefined);
    }
    if (waitForStaleRefresh && cache.pending) return cache.pending;
    return Promise.resolve(cache.value);
  }
  if (cache.pending) return cache.pending;
  return startRequest(cache, url, select);
}

function forCaller<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  if (signal.aborted) return Promise.reject(new DOMException("The request was aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new DOMException("The request was aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    void request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function cachedRequest<T>(cache: ClientCache<T>, url: string, signal?: AbortSignal): Promise<T> {
  return forCaller(sharedRequest(cache, url, wrappedData<T>(url)), signal);
}

/**
 * Seeds the module caches with data rendered into the page by a Server
 * Component (e.g. Home). Entries only land when the cache is empty, so
 * server-rendered data never clobbers fresher client state from a mutation
 * or a background refresh. The first client fetch then resolves from cache
 * instead of waiting on a post-hydration API round trip.
 */
export function seedWorkspaceData(seed: {
  insightsOverview?: InsightsOverview;
  instagramConnections?: InstagramConnectionSummary[];
  facebookPages?: FacebookPageSummary[];
}): void {
  const now = Date.now();
  if (seed.insightsOverview !== undefined) {
    // Seeded under the window it describes (14 days unless it says otherwise).
    const cache = insightsOverviewCache(parseRange(seed.insightsOverview.timeseries?.days) ?? DEFAULT_RANGE);
    if (cache.value === undefined) {
      cache.value = seed.insightsOverview;
      cache.fetchedAt = now;
      cache.fetcher = fetch;
    }
  }
  if (seed.instagramConnections !== undefined && connectionsCache.value === undefined) {
    connectionsCache.value = seed.instagramConnections;
    connectionsCache.fetchedAt = now;
    connectionsCache.fetcher = fetch;
  }
  if (seed.facebookPages !== undefined && facebookPagesCache.value === undefined) {
    facebookPagesCache.value = seed.facebookPages;
    facebookPagesCache.fetchedAt = now;
    facebookPagesCache.fetcher = fetch;
  }
}

export function getWorkspaceBootstrap(): Promise<WorkspaceBootstrap> {
  return cachedRequest(bootstrapCache, BOOTSTRAP_URL);
}

/** The bootstrap already confirmed in memory, without a request. */
export function peekWorkspaceBootstrap(): WorkspaceBootstrap | undefined {
  return bootstrapCache.fetcher === fetch ? bootstrapCache.value : undefined;
}

export function getAccountProfile(): Promise<AccountProfile> {
  return cachedRequest(accountProfileCache, "/api/account");
}

export function getInstagramConnections(): Promise<InstagramConnectionSummary[]> {
  return cachedRequest(connectionsCache, "/api/meta/connection");
}

/** The accounts already confirmed in memory, without a request. */
export function peekInstagramConnections(): InstagramConnectionSummary[] | undefined {
  return connectionsCache.fetcher === fetch ? connectionsCache.value : undefined;
}

export function getFacebookPages(): Promise<FacebookPageSummary[]> {
  return cachedRequest(facebookPagesCache, "/api/facebook/connection");
}

export function getTeamOverview(signal?: AbortSignal): Promise<TeamOverview> {
  return forCaller(sharedRequest(teamOverviewCache, "/api/team/invitations", (payload) => {
    const result = payload as Partial<TeamOverview>;
    return { members: result.members ?? [], invitations: result.invitations ?? [] };
  }), signal);
}

export function getMessagingSettings(signal?: AbortSignal): Promise<MessagingSettings> {
  return forCaller(sharedRequest(messagingSettingsCache, "/api/workspace/messaging", (payload) => {
    const { data = null, timezone = null } = payload as { data?: MessagingSettings["quietHours"]; timezone?: string | null };
    return { quietHours: data, timezone };
  }), signal);
}

export function getBillingView(signal?: AbortSignal): Promise<BillingView> {
  return cachedRequest(billingCache, "/api/billing", signal);
}

/** Billing after the server has asked Razorpay how things stand. Replaces the cached view. */
export async function refreshBillingView(): Promise<BillingView> {
  const response = await fetch("/api/billing/refresh", { method: "POST" });
  if (!response.ok) throw new Error(`Billing could not be refreshed (${response.status})`);
  const { data } = await response.json() as { data: BillingView };
  resetCache(billingCache);
  billingCache.value = data;
  billingCache.fetchedAt = Date.now();
  billingCache.fetcher = fetch;
  return data;
}

/** Home's request for one window. 14 days keeps the plain URL older clients and tests know. */
export function insightsOverviewUrl(days: AnalyticsRange = DEFAULT_RANGE): string {
  return days === DEFAULT_RANGE ? "/api/insights?include=overview" : `/api/insights?include=overview&days=${days}`;
}

export function getInsightsOverview({ days = DEFAULT_RANGE, signal }: { days?: AnalyticsRange; signal?: AbortSignal } = {}): Promise<InsightsOverview> {
  return forCaller(sharedRequest(
    insightsOverviewCache(days),
    insightsOverviewUrl(days),
    (payload) => payload as InsightsOverview,
    false,
  ), signal);
}

/** A window's overview when it is already confirmed in memory, without a request. */
export function peekInsightsOverview(days: AnalyticsRange): InsightsOverview | undefined {
  const cache = insightsOverviewCaches.get(days);
  return cache && cache.fetcher === fetch ? cache.value : undefined;
}

function resetCache(cache: ClientCache<unknown>): void {
  cache.value = undefined;
  cache.pending = undefined;
  cache.fetchedAt = undefined;
  cache.attemptedAt = undefined;
  cache.fetcher = undefined;
}

export function invalidateWorkspaceResource(key: WorkspaceResourceKey): void {
  if (key === "insights-overview") {
    for (const cache of insightsOverviewCaches.values()) resetCache(cache);
    return;
  }
  const caches: Record<Exclude<WorkspaceResourceKey, "insights-overview">, ClientCache<unknown>> = {
    bootstrap: bootstrapCache,
    "account-profile": accountProfileCache,
    "instagram-connections": connectionsCache,
    "facebook-pages": facebookPagesCache,
    "team-overview": teamOverviewCache,
    "messaging-settings": messagingSettingsCache,
    billing: billingCache,
  };
  resetCache(caches[key]);
}

/**
 * Force a fresh fetch of the workspace bootstrap, bypassing the in-memory
 * cache. Use after a role change, plan upgrade, or avatar update so the
 * sidebar reflects server state without a full page reload.
 *
 * With `minAgeMs` (the shell's window-focus refresh) it is a throttled
 * refresh instead, so switching windows back and forth never sends a burst
 * of identical requests, even while the server is failing:
 * - a request already in flight is shared;
 * - within `minAgeMs` of the last attempt, worked or failed, nothing is
 *   sent: the confirmed value comes back as it is, or the call rejects when
 *   there is none;
 * - otherwise the value is revalidated in place: the last confirmed one
 *   stays cached meanwhile and survives a failed refresh.
 */
export function refreshWorkspaceBootstrap({ minAgeMs }: { minAgeMs?: number } = {}): Promise<WorkspaceBootstrap> {
  if (minAgeMs === undefined) {
    invalidateWorkspaceResource("bootstrap");
    return getWorkspaceBootstrap();
  }
  adoptFetcher(bootstrapCache);
  if (bootstrapCache.pending) return bootstrapCache.pending;
  const lastAttempt = bootstrapCache.attemptedAt ?? bootstrapCache.fetchedAt;
  if (lastAttempt !== undefined && Date.now() - lastAttempt < minAgeMs) {
    return bootstrapCache.value !== undefined
      ? Promise.resolve(bootstrapCache.value)
      : Promise.reject(new Error(`Not refreshing ${BOOTSTRAP_URL}: the last attempt was too recent`));
  }
  return startRequest(bootstrapCache, BOOTSTRAP_URL, wrappedData<WorkspaceBootstrap>(BOOTSTRAP_URL));
}

/**
 * Delay before retry number `attempt` (1 for the first retry): `baseMs`
 * doubling each time up to `capMs`, spread by up to a fifth either way so
 * many open tabs do not retry in step. Never above `capMs`.
 */
export function backoffDelay(attempt: number, { baseMs, capMs, random = Math.random }: { baseMs: number; capMs: number; random?: () => number }): number {
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  const base = Math.min(capMs, baseMs * 2 ** Math.min(exponent, 30));
  return Math.round(Math.min(capMs, base * (0.8 + random() * 0.4)));
}

/** Window event the app shell listens for to re-read the bootstrap. */
export const WORKSPACE_CHANGE_EVENT = "linkar-workspace-change";

/**
 * Call after anything that changes what the shell shows - a billing change,
 * a connected or disconnected channel. Both identity caches are dropped (plan,
 * avatar and role live there) and the shell is told to refetch right away,
 * instead of showing the old plan or avatar until the next window focus.
 */
export function notifyWorkspaceChanged(): void {
  invalidateWorkspaceResource("bootstrap");
  invalidateWorkspaceResource("account-profile");
  if (typeof window !== "undefined") window.dispatchEvent(new Event(WORKSPACE_CHANGE_EVENT));
}

/** Clear after connection mutations; the no-argument form is also useful at a
 * session boundary and keeps isolated component tests deterministic. */
export function clearWorkspaceDataCache(scope: "connections" | "all" = "all"): void {
  invalidateWorkspaceResource("instagram-connections");
  invalidateWorkspaceResource("facebook-pages");
  forgetMedia();
  if (scope === "all") {
    invalidateWorkspaceResource("bootstrap");
    invalidateWorkspaceResource("account-profile");
    invalidateWorkspaceResource("team-overview");
    invalidateWorkspaceResource("messaging-settings");
    invalidateWorkspaceResource("billing");
    invalidateWorkspaceResource("insights-overview");
  }
}
