export type RazorpayEnv = {
  keyId?: string;
  keySecret?: string;
  webhookSecret?: string;
  planIds: {
    creator: { MONTHLY?: string; ANNUAL?: string };
    growth: { MONTHLY?: string; ANNUAL?: string };
    agency: { MONTHLY?: string; ANNUAL?: string };
  };
  /** Razorpay plans from before a price change; customers may still be on them. */
  retiredPlans?: RetiredRazorpayPlan[];
};

export type RetiredRazorpayPlan = {
  id: string;
  plan: keyof RazorpayEnv["planIds"];
  interval: "MONTHLY" | "ANNUAL";
  amountPaise: number;
};

export type ServerEnv = {
  appName: string;
  appUrl: string;
  adminUrl: string;
  publicSiteUrl: string;
  supportEmail: string;
  emailApiKey?: string;
  emailFrom?: string;
  platformAlertEmails: string[];
  databaseUrl?: string;
  redisUrl?: string;
  metaAppId?: string;
  metaAppSecret?: string;
  metaTokenEncryptionKey?: string;
  metaRedirectUri: string;
  metaVerifyToken: string;
  metaApiVersion: string;
  metaScopes: string[];
  // Facebook Page support. Kept distinct from `meta*` so the Instagram
  // Business Login config (and its Meta App Review) is never disturbed. Both
  // backends can be configured simultaneously; absence of the FB keys just
  // hides the Connect button on the settings page.
  facebookAppId?: string;
  facebookAppSecret?: string;
  facebookTokenEncryptionKey?: string;
  facebookRedirectUri: string;
  facebookVerifyToken: string;
  facebookApiVersion: string;
  facebookScopes: string[];
  // Google sign-in talks to Google directly instead of through Supabase's
  // hosted OAuth relay, so Google's consent screen shows this app's own
  // domain instead of the Supabase project's - see
  // src/lib/auth/google-oauth.ts. The resulting ID token still goes through
  // Supabase (signInWithIdToken) to create the actual session.
  googleClientId?: string;
  googleClientSecret?: string;
  googleRedirectUri: string;
  followGatedCampaignsEnabled: boolean;
  authSessionSecret: string;
  platformOwnerUserIds: string[];
  trustedProxyHops: number;
  workerConcurrency: number;
  dispatchLeaseMs: number;
  providerRequestTimeoutMs: number;
  // Meta caps private replies to comments on posts/Reels at 750 calls/hour per
  // Instagram professional account (confirmed against Meta's own Business
  // Messaging docs, Sept 2026 - re-verify, Meta revises these). Linkar defaults
  // well below that cap (400) because accounts report restrictions far under
  // it. Scoped per account, not per app, since that's how Meta enforces it.
  privateReplyRateLimitPerHour: number;
  directMessageRateLimitPerHour: number;
  commentReplyRateLimitPerHour: number;
  // After Meta blocks an Instagram account from sending (error 368 or #2022),
  // its automatic sends stop for this many hours, then run on a reduced hourly
  // budget (this percent of the DM ceiling) for the recovery hours. See
  // automation/account-pause.ts for which sends pass that gate.
  accountBlockPauseHours: number;
  accountRecoveryHours: number;
  accountRecoverySendPercent: number;
  adminChallengeTtlSeconds: number;
  deletionJobAttempts: number;
  deletionJobBackoffMs: number;
  supabaseUrl: string;
  supabasePublishableKey: string;
  supabaseServiceRoleKey: string;
  // A secret key (sb_secret_...) with which sign-in calls name the visitor's
  // address, so Supabase's limits count each visitor and not this server. See
  // supabase/visitor-credentials.ts for what else has to be switched on.
  supabaseIpForwardingKey?: string;
  razorpay: RazorpayEnv;
};

function booleanEnv(name: string, value: string | undefined): boolean {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${name} must be true or false`);
}

const DEV_SESSION_SECRET = "dev-insecure-session-secret-change-me-32ch";
const MIN_PRODUCTION_SECRET_LENGTH = 32;

// The example env files ship `replace-with-…` / `plan_replace_with_…` values,
// `your-project-ref` hosts, and `change-me` verify tokens. Any of them reaching
// production means a checklist line was copied without being filled in.
const PLACEHOLDER = /(?:^|[^a-z0-9])replace[-_]with[-_]|change-me|your-project-ref|your-region/i;

export function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDER.test(value);
}

// Every variable the production checklist (.env.production.example) ships
// with a placeholder. Checked by name so a placeholder fails at boot instead
// of at the first request that happens to use it.
const PLACEHOLDER_CHECKED_ENV = [
  "AUTH_SESSION_SECRET",
  "DATABASE_URL",
  "DIRECT_URL",
  "REDIS_URL",
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "META_APP_ID",
  "META_APP_SECRET",
  "META_TOKEN_ENCRYPTION_KEY",
  "META_VERIFY_TOKEN",
  "FACEBOOK_APP_ID",
  "FACEBOOK_APP_SECRET",
  "FACEBOOK_TOKEN_ENCRYPTION_KEY",
  "FACEBOOK_VERIFY_TOKEN",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "RAZORPAY_PLAN_CREATOR_MONTHLY_ID",
  "RAZORPAY_PLAN_CREATOR_ANNUAL_ID",
  "RAZORPAY_PLAN_GROWTH_MONTHLY_ID",
  "RAZORPAY_PLAN_GROWTH_ANNUAL_ID",
  "RAZORPAY_PLAN_AGENCY_MONTHLY_ID",
  "RAZORPAY_PLAN_AGENCY_ANNUAL_ID",
  "HEALTH_DETAIL_TOKEN",
] as const;

/**
 * `next build` runs with NODE_ENV=production but without runtime secrets -
 * the deployment platform injects those into the container, not the image.
 * Next sets NEXT_PHASE for the duration of the build.
 */
/**
 * The worker bundle is built with LINKAR_PROCESS_ROLE defined as "worker"
 * (see build:worker in package.json), so this holds regardless of the
 * container's environment or module evaluation order.
 */
function isWorkerProcess(): boolean {
  return process.env.LINKAR_PROCESS_ROLE === "worker";
}

function isBuildPhase(): boolean {
  return process.env.NEXT_PHASE === "phase-production-build";
}

function sessionSecretEnv(name: string, value: string | undefined): string {
  const secret = value?.trim() || DEV_SESSION_SECRET;
  if (process.env.NODE_ENV === "production") {
    if (secret === DEV_SESSION_SECRET || isPlaceholderValue(secret)) {
      throw new Error(`${name} must be set to a non-placeholder value in production`);
    }
    if (secret.length < MIN_PRODUCTION_SECRET_LENGTH) {
      throw new Error(`${name} must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`);
    }
  }
  return secret;
}

function assertProductionVerifyToken(name: string, token: string): void {
  if (isPlaceholderValue(token)) {
    throw new Error(`${name} must be set to a non-placeholder value in production`);
  }
  if (token.length < MIN_PRODUCTION_SECRET_LENGTH) {
    throw new Error(`${name} must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`);
  }
}

/**
 * A production process without its database, Redis, Supabase, or token key
 * used to boot "successfully" in demo mode with /api/health reporting ok.
 * Fail fast instead, unless the operator explicitly asked for a demo
 * deployment with DEMO_MODE=1.
 */
function assertProductionInfrastructure(values: Record<string, string | undefined>): void {
  if (process.env.NODE_ENV !== "production" || isBuildPhase() || process.env.DEMO_MODE === "1") return;
  const missing = Object.entries(values).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`${missing.join(", ")} must be set in production (set DEMO_MODE=1 only for a deliberate demo deployment)`);
  }
}

function parseRetiredPlans(value: string): RetiredRazorpayPlan[] {
  return value.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [, id, plan, interval, amount] = /^(plan_[A-Za-z0-9_]+):(creator|growth|agency):(MONTHLY|ANNUAL):([1-9]\d{0,8})$/.exec(entry) ?? [];
    if (!id) throw new Error("RAZORPAY_RETIRED_PLANS must list plan_id:creator|growth|agency:MONTHLY|ANNUAL:price in paise, separated by commas");
    return { id, plan: plan as RetiredRazorpayPlan["plan"], interval: interval as RetiredRazorpayPlan["interval"], amountPaise: Number(amount) };
  });
}

function optionalHexEncryptionKey(value: string | undefined, envName: string): string | undefined {
  if (!value) return undefined;
  // 64 hex chars = 32 bytes, the AES-256-GCM key size used by sealSecret.
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${envName} must be 64 hex characters when set`);
  }
  return value;
}

function integerEnv(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    // Include the offending value so operators can spot the misconfiguration
    // from the error log without re-deriving it from the environment dump.
    throw new Error(`${name} must be a non-negative integer (got "${value}")`);
  }
  return parsed;
}

function percentEnv(name: string, value: string | undefined, fallback: number): number {
  const parsed = integerEnv(name, value, fallback);
  if (parsed < 1 || parsed > 100) throw new Error(`${name} must be between 1 and 100 (got "${value}")`);
  return parsed;
}

function positiveIntegerEnv(name: string, value: string | undefined, fallback: number): number {
  const parsed = integerEnv(name, value, fallback);
  if (parsed === 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

let warnedAboutForwardingKey = false;

/** Supabase accepts a visitor's address with a secret key only, so any other key is left unused instead of breaking sign-in. */
function ipForwardingKey(value: string | undefined): string | undefined {
  const key = value?.trim();
  if (!key || key.startsWith("sb_secret_")) return key || undefined;
  if (!warnedAboutForwardingKey) console.error("SUPABASE_IP_FORWARDING_KEY is not a secret key (sb_secret_...) and is not used");
  warnedAboutForwardingKey = true;
  return undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseUuidList(name: string, value: string | undefined): string[] {
  const ids = [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((id) => id.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];

  if (ids.some((id) => !UUID.test(id))) {
    throw new Error(`${name} must contain UUIDs`);
  }
  if (process.env.NODE_ENV === "production" && ids.length === 0) {
    throw new Error(`${name} is required in production`);
  }
  return ids;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseEmailList(name: string, value: string | undefined): string[] {
  const emails = [...new Set((value ?? "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean))];
  if (emails.some((email) => !EMAIL.test(email))) {
    throw new Error(`${name} must contain email addresses`);
  }
  return emails;
}

export function getServerEnv(): ServerEnv {
  // NEXT_PUBLIC_* values are frozen by Next.js during `next build`. Prefer a
  // server-only variable so one container image can be configured correctly
  // at runtime by the deployment platform.
  const appUrl = process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
  const adminUrl = process.env.ADMIN_URL ?? appUrl;
  const publicSiteUrl =
    process.env.PUBLIC_SITE_URL ??
    (process.env.NODE_ENV === "production" ? "https://linkar.in" : "http://localhost:3000");
  const metaRedirectUri =
    process.env.META_REDIRECT_URI ?? "http://localhost:3000/api/meta/oauth/callback";
  const metaApiVersion = process.env.META_API_VERSION ?? "v25.0";
  const facebookRedirectUri =
    process.env.FACEBOOK_REDIRECT_URI ?? "http://localhost:3000/api/facebook/oauth/callback";
  const facebookApiVersion = process.env.FACEBOOK_API_VERSION ?? "v25.0";
  const googleRedirectUri =
    process.env.GOOGLE_REDIRECT_URI ?? "http://localhost:3000/api/auth/oauth/google/callback";
  // Every other secret-shaped var below goes through optionalHexEncryptionKey
  // to fail fast on a malformed value; this one didn't, so a bad key silently
  // booted and only broke at the first real user's OAuth callback, with an
  // error that read like a random server error rather than a config problem.
  const metaTokenEncryptionKey = optionalHexEncryptionKey(process.env.META_TOKEN_ENCRYPTION_KEY, "META_TOKEN_ENCRYPTION_KEY");
  const razorpay: RazorpayEnv = {
    keyId: process.env.RAZORPAY_KEY_ID?.trim() || undefined,
    keySecret: process.env.RAZORPAY_KEY_SECRET?.trim() || undefined,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || undefined,
    planIds: {
      creator: {
        MONTHLY: process.env.RAZORPAY_PLAN_CREATOR_MONTHLY_ID?.trim() || undefined,
        ANNUAL: process.env.RAZORPAY_PLAN_CREATOR_ANNUAL_ID?.trim() || undefined,
      },
      growth: {
        MONTHLY: process.env.RAZORPAY_PLAN_GROWTH_MONTHLY_ID?.trim() || undefined,
        ANNUAL: process.env.RAZORPAY_PLAN_GROWTH_ANNUAL_ID?.trim() || undefined,
      },
      agency: {
        MONTHLY: process.env.RAZORPAY_PLAN_AGENCY_MONTHLY_ID?.trim() || undefined,
        ANNUAL: process.env.RAZORPAY_PLAN_AGENCY_ANNUAL_ID?.trim() || undefined,
      },
    },
  };
  if (process.env.RAZORPAY_RETIRED_PLANS?.trim()) razorpay.retiredPlans = parseRetiredPlans(process.env.RAZORPAY_RETIRED_PLANS);
  const razorpayValues = [
    razorpay.keyId,
    razorpay.keySecret,
    razorpay.webhookSecret,
    razorpay.planIds.creator.MONTHLY,
    razorpay.planIds.creator.ANNUAL,
    razorpay.planIds.growth.MONTHLY,
    razorpay.planIds.growth.ANNUAL,
    razorpay.planIds.agency.MONTHLY,
    razorpay.planIds.agency.ANNUAL,
  ];
  const configuredRazorpayValues = razorpayValues.filter(Boolean).length;
  if (
    process.env.NODE_ENV === "production"
    && configuredRazorpayValues > 0
    && configuredRazorpayValues !== razorpayValues.length
  ) {
    throw new Error("RAZORPAY billing configuration must be complete in production");
  }

  // Fail fast on malformed values instead of discovering them at request time.
  // Demo mode is unaffected: every validated value has a valid default.
  for (const [name, value] of [
    ["APP_URL", appUrl],
    ["ADMIN_URL", adminUrl],
    ["PUBLIC_SITE_URL", publicSiteUrl],
    ["META_REDIRECT_URI", metaRedirectUri],
    ["FACEBOOK_REDIRECT_URI", facebookRedirectUri],
    ["GOOGLE_REDIRECT_URI", googleRedirectUri],
  ] as const) {
    try {
      new URL(value);
    } catch {
      throw new Error(`${name} must be a valid URL (got "${value}")`);
    }
  }
  if (!/^v\d+\.\d+$/.test(metaApiVersion)) {
    throw new Error(`META_API_VERSION must look like "v25.0" (got "${metaApiVersion}")`);
  }
  if (!/^v\d+\.\d+$/.test(facebookApiVersion)) {
    throw new Error(`FACEBOOK_API_VERSION must look like "v25.0" (got "${facebookApiVersion}")`);
  }
  // The webhook verify token is what stops a stranger from completing Meta's
  // subscription handshake against this deployment. It ships with a "change-me"
  // placeholder for local/demo use, so fail fast rather than let that reach
  // production - but only when the channel is actually configured, so a
  // deployment that runs neither Meta channel is unaffected.
  const PLACEHOLDER_VERIFY_TOKEN = "change-me";
  if (process.env.NODE_ENV === "production") {
    for (const name of PLACEHOLDER_CHECKED_ENV) {
      const value = process.env[name]?.trim();
      if (value && isPlaceholderValue(value)) {
        throw new Error(`${name} must be set to a non-placeholder value in production`);
      }
    }
    if (process.env.META_APP_ID) {
      assertProductionVerifyToken("META_VERIFY_TOKEN", process.env.META_VERIFY_TOKEN ?? PLACEHOLDER_VERIFY_TOKEN);
    }
    if (process.env.FACEBOOK_APP_ID) {
      assertProductionVerifyToken(
        "FACEBOOK_VERIFY_TOKEN",
        process.env.FACEBOOK_VERIFY_TOKEN ?? process.env.META_VERIFY_TOKEN ?? PLACEHOLDER_VERIFY_TOKEN,
      );
    }
  }
  // Server code reads the server-only names first so a runtime value wins over
  // the NEXT_PUBLIC_* copy Next.js may have inlined at build time; the browser
  // bundle still needs the NEXT_PUBLIC_* variables.
  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const supabasePublishableKey =
    process.env.SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "";
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  // The worker never serves sign-in, so a missing Supabase key must not stop
  // DM delivery; it is logged instead. The web process requires all of them.
  const supabaseInfrastructure = {
    SUPABASE_URL: supabaseUrl,
    SUPABASE_PUBLISHABLE_KEY: supabasePublishableKey,
    SUPABASE_SERVICE_ROLE_KEY: supabaseServiceRoleKey,
  };
  if (isWorkerProcess()) {
    const missingSupabase = Object.entries(supabaseInfrastructure).filter(([, value]) => !value).map(([name]) => name);
    if (missingSupabase.length > 0 && process.env.NODE_ENV === "production" && process.env.DEMO_MODE !== "1") {
      console.error(`${missingSupabase.join(", ")} not set for the worker; admin deletions that call Supabase Auth will fail`);
    }
  }
  assertProductionInfrastructure({
    DATABASE_URL: process.env.DATABASE_URL,
    REDIS_URL: process.env.REDIS_URL,
    ...(isWorkerProcess() ? {} : supabaseInfrastructure),
    META_TOKEN_ENCRYPTION_KEY: metaTokenEncryptionKey,
  });
  const providerRequestTimeoutMs = positiveIntegerEnv(
    "PROVIDER_REQUEST_TIMEOUT_MS",
    process.env.PROVIDER_REQUEST_TIMEOUT_MS,
    10_000,
  );
  const dispatchLeaseMs = integerEnv("DISPATCH_LEASE_MS", process.env.DISPATCH_LEASE_MS, 30_000);
  if (dispatchLeaseMs < providerRequestTimeoutMs + 5_000) {
    throw new Error("DISPATCH_LEASE_MS must be at least PROVIDER_REQUEST_TIMEOUT_MS + 5000");
  }

  return {
    appName: process.env.APP_NAME ?? "Linkar",
    appUrl,
    adminUrl,
    publicSiteUrl,
    supportEmail: process.env.SUPPORT_EMAIL ?? "support@linkar.in",
    emailApiKey: process.env.EMAIL_API_KEY?.trim() || undefined,
    emailFrom: process.env.EMAIL_FROM?.trim() || undefined,
    platformAlertEmails: parseEmailList("PLATFORM_ALERT_EMAILS", process.env.PLATFORM_ALERT_EMAILS),
    databaseUrl: process.env.DATABASE_URL,
    redisUrl: process.env.REDIS_URL,
    metaAppId: process.env.META_APP_ID || undefined,
    metaAppSecret: process.env.META_APP_SECRET || undefined,
    metaTokenEncryptionKey,
    metaRedirectUri,
    metaVerifyToken: process.env.META_VERIFY_TOKEN ?? "change-me",
    metaApiVersion,
    metaScopes: (process.env.META_SCOPES ??
      "instagram_business_basic,instagram_business_manage_comments,instagram_business_manage_messages")
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean),
    facebookAppId: process.env.FACEBOOK_APP_ID || undefined,
    facebookAppSecret: process.env.FACEBOOK_APP_SECRET || undefined,
    // Default to the Meta key when no dedicated key is configured. This keeps
    // the secret footprint small and lets a single workspace run both channels
    // without a second key rotation. Operators who want a dedicated FB key can
    // set FACEBOOK_TOKEN_ENCRYPTION_KEY explicitly to a 64-hex-char string.
    facebookTokenEncryptionKey: optionalHexEncryptionKey(
      process.env.FACEBOOK_TOKEN_ENCRYPTION_KEY,
      "FACEBOOK_TOKEN_ENCRYPTION_KEY",
    ) ?? metaTokenEncryptionKey,
    facebookRedirectUri,
    facebookVerifyToken: process.env.FACEBOOK_VERIFY_TOKEN ?? process.env.META_VERIFY_TOKEN ?? "change-me",
    facebookApiVersion,
    facebookScopes: (process.env.FACEBOOK_SCOPES ??
      "pages_show_list,pages_manage_engagement,pages_manage_metadata,pages_read_engagement,pages_read_user_content")
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean),
    googleClientId: process.env.GOOGLE_CLIENT_ID || undefined,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || undefined,
    googleRedirectUri,
    followGatedCampaignsEnabled: booleanEnv("FOLLOW_GATED_CAMPAIGNS_ENABLED", process.env.FOLLOW_GATED_CAMPAIGNS_ENABLED),
    platformOwnerUserIds: parseUuidList(
      "PLATFORM_OWNER_USER_IDS",
      process.env.PLATFORM_OWNER_USER_IDS,
    ),
    authSessionSecret: sessionSecretEnv("AUTH_SESSION_SECRET", process.env.AUTH_SESSION_SECRET),
    trustedProxyHops: integerEnv("TRUSTED_PROXY_HOPS", process.env.TRUSTED_PROXY_HOPS, 0),
    workerConcurrency: integerEnv("WORKER_CONCURRENCY", process.env.WORKER_CONCURRENCY, 15),
    dispatchLeaseMs,
    providerRequestTimeoutMs,
    // Below Meta's documented 750/hour on purpose - see the type comment above.
    privateReplyRateLimitPerHour: integerEnv(
      "PRIVATE_REPLY_RATE_LIMIT_PER_HOUR",
      process.env.PRIVATE_REPLY_RATE_LIMIT_PER_HOUR,
      400,
    ),
    // Self-imposed per-account ceilings, not documented Meta figures - see the
    // comment on bucketLimit in automation/send-rate-limiter.ts. Set to 0 to
    // disable a bucket.
    directMessageRateLimitPerHour: integerEnv(
      "DIRECT_MESSAGE_RATE_LIMIT_PER_HOUR",
      process.env.DIRECT_MESSAGE_RATE_LIMIT_PER_HOUR,
      250,
    ),
    commentReplyRateLimitPerHour: integerEnv(
      "COMMENT_REPLY_RATE_LIMIT_PER_HOUR",
      process.env.COMMENT_REPLY_RATE_LIMIT_PER_HOUR,
      250,
    ),
    accountBlockPauseHours: positiveIntegerEnv(
      "ACCOUNT_BLOCK_PAUSE_HOURS",
      process.env.ACCOUNT_BLOCK_PAUSE_HOURS,
      24,
    ),
    // 0 resumes at the full budget straight after the pause.
    accountRecoveryHours: integerEnv("ACCOUNT_RECOVERY_HOURS", process.env.ACCOUNT_RECOVERY_HOURS, 24),
    accountRecoverySendPercent: percentEnv(
      "ACCOUNT_RECOVERY_SEND_PERCENT",
      process.env.ACCOUNT_RECOVERY_SEND_PERCENT,
      25,
    ),
    adminChallengeTtlSeconds: integerEnv("ADMIN_CHALLENGE_TTL_SECONDS", process.env.ADMIN_CHALLENGE_TTL_SECONDS, 600),
    deletionJobAttempts: integerEnv("DELETION_JOB_ATTEMPTS", process.env.DELETION_JOB_ATTEMPTS, 8),
    deletionJobBackoffMs: integerEnv("DELETION_JOB_BACKOFF_MS", process.env.DELETION_JOB_BACKOFF_MS, 5_000),
    supabaseUrl,
    supabasePublishableKey,
    supabaseServiceRoleKey,
    supabaseIpForwardingKey: ipForwardingKey(process.env.SUPABASE_IP_FORWARDING_KEY),
    razorpay,
  };
}
