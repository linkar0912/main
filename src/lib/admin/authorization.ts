import "server-only";

import { sessionHasEnded, sessionTimes } from "@/src/lib/auth/session-cutoff";
import { getServerEnv } from "@/src/lib/env";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";
import { getRepository } from "@/src/lib/repository-provider";
import { currentAdminKeyPrincipal } from "@/src/lib/admin/mcp/principal";

export type PlatformOwnerIdentity = {
  userId: string;
  email: string;
  sessionId: string;
  aal: "aal1" | "aal2";
};

export type PlatformOwnerAuthErrorCode = "unauthorized" | "forbidden" | "mfa_required";

export class PlatformOwnerAuthError extends Error {
  constructor(
    public readonly status: 401 | 403 | 428,
    public readonly code: PlatformOwnerAuthErrorCode,
  ) {
    super(code);
    this.name = "PlatformOwnerAuthError";
  }
}

export function authorizePlatformOwner(
  claims: Record<string, unknown>,
  ownerIds: readonly string[],
  requireAal2: boolean,
): PlatformOwnerIdentity {
  const userId = typeof claims.sub === "string" ? claims.sub.toLowerCase() : "";
  if (!userId) throw new PlatformOwnerAuthError(401, "unauthorized");
  if (!ownerIds.includes(userId)) throw new PlatformOwnerAuthError(403, "forbidden");

  const aal = claims.aal === "aal2" ? "aal2" : "aal1";
  if (requireAal2 && aal !== "aal2") {
    throw new PlatformOwnerAuthError(428, "mfa_required");
  }

  const email = typeof claims.email === "string" ? claims.email : "";
  const sessionId = typeof claims.session_id === "string" ? claims.session_id : "";
  if (!email || !sessionId) throw new PlatformOwnerAuthError(401, "unauthorized");

  return { userId, email, sessionId, aal };
}

async function getVerifiedClaims(): Promise<Record<string, unknown>> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getClaims();
  if (error || !data?.claims) throw new PlatformOwnerAuthError(401, "unauthorized");
  return data.claims as Record<string, unknown>;
}

/** How long opening a link from an email counts: enough to install an app and scan the code. */
const EMAIL_LINK_COUNTS_MS = 30 * 60_000;

/**
 * Whether this session began with a link sent to the account's address, a
 * short while ago; Supabase calls that sign-in "otp". The first authenticator
 * needs it: a password that leaked, or a browser left open, must not be able
 * to add one before the owner does.
 */
export async function openedEmailLinkLately(now = new Date()): Promise<boolean> {
  const { amr } = await getVerifiedClaims();
  return Array.isArray(amr) && amr.some((entry: { method?: unknown; timestamp?: unknown } | null) =>
    entry?.method === "otp" && typeof entry.timestamp === "number"
    && now.getTime() - entry.timestamp * 1_000 <= EMAIL_LINK_COUNTS_MS);
}

export async function getPlatformOwnerIdentity(): Promise<PlatformOwnerIdentity> {
  return getAuthorizedOwner(false);
}

export async function getPlatformOwnerSession(): Promise<PlatformOwnerIdentity> {
  return getAuthorizedOwner(true);
}

async function getAuthorizedOwner(requireAal2: boolean): Promise<PlatformOwnerIdentity> {
  // An MCP key was verified against the same allowlist and control state at
  // the MCP endpoint, and was minted from an AAL2 session.
  const principal = currentAdminKeyPrincipal();
  if (principal) return principal.owner;
  const claims = await getVerifiedClaims();
  const owner = authorizePlatformOwner(claims, getServerEnv().platformOwnerUserIds, requireAal2);
  const control = await getRepository().getPlatformUserControlState(owner.userId);
  if (control.status !== "ACTIVE") throw new PlatformOwnerAuthError(403, "forbidden");
  if (sessionHasEnded(sessionTimes(claims), control)) throw new PlatformOwnerAuthError(401, "unauthorized");
  return owner;
}
