import { prisma } from "@/src/lib/prisma";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  consumeAdminChallenge,
  createAdminChallenge,
} from "@/src/lib/admin/challenges";
import { getPlatformOwnerIdentity, openedEmailLinkLately } from "@/src/lib/admin/authorization";
import { adminRouteError, runAuditedAdminMutation } from "@/src/lib/admin/http";
import { currentAdminKeyPrincipal } from "@/src/lib/admin/mcp/principal";
import {
  requireAdminIdentityWrite,
  requireAdminWrite,
} from "@/src/lib/admin/request-guard";
import { askedAgainTooSoon, noteAuthEmailFailure } from "@/src/lib/auth/auth-email-failures";
import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { getServerEnv } from "@/src/lib/env";
import { OWNER_SECURITY_PATH } from "@/src/lib/site-routing";
import { createSupabaseServerClient } from "@/src/lib/supabase/server";
import {
  loadAdminSecurityFactors,
  loadAdminSecurityState,
  type AdminSecurityFactor,
} from "@/src/lib/admin/security";
import { readJson } from "@/src/lib/security/request-body";

const FactorId = z.string().trim().min(1).max(200);
const SecurityAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("email_proof") }).strict(),
  z.object({ action: z.literal("enroll") }).strict(),
  z.object({ action: z.literal("verify"), factorId: FactorId, code: z.string().regex(/^\d{6}$/) }).strict(),
  z.object({ action: z.literal("prepare_unenroll"), factorId: FactorId }).strict(),
  z.object({
    action: z.literal("unenroll"),
    factorId: FactorId,
    confirmation: z.string().min(1).max(300),
    challengeToken: z.string().min(16).max(500),
  }).strict(),
]);

class SecurityRouteError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
  }
}

function noStoreJson(body: unknown, init: ResponseInit = {}): NextResponse {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

function routeError(error: unknown): NextResponse {
  return adminRouteError(error, "security_operation_failed");
}

function removableFactor(factors: AdminSecurityFactor[], factorId: string): AdminSecurityFactor {
  const factor = factors.find((candidate) => candidate.id === factorId && candidate.status === "verified");
  if (!factor) throw new SecurityRouteError(404, "factor_not_found");
  if (factors.filter((candidate) => candidate.status === "verified").length < 2) {
    throw new SecurityRouteError(409, "last_verified_factor");
  }
  return factor;
}

// Once an authenticator is verified, its code is the proof.
async function requireProofForFirst(factors: AdminSecurityFactor[]): Promise<void> {
  if (factors.some((factor) => factor.status === "verified")) return;
  if (!await openedEmailLinkLately()) throw new SecurityRouteError(403, "email_proof_required");
}

let proofEmails: LoginRateLimitStore | undefined;

/** Supabase's password email: its link signs in whoever can read the mailbox, and leaves the password alone. */
async function sendEmailProof(owner: { userId: string; email: string }): Promise<{ sent: true }> {
  const env = getServerEnv();
  proofEmails ??= new LoginRateLimitStore(env.redisUrl, 5, 15 * 60_000, "owner-proof");
  if (!await proofEmails.consume(owner.userId)) throw new SecurityRouteError(429, "too_many_emails");
  const confirmUrl = new URL("/auth/confirm", env.appUrl);
  confirmUrl.searchParams.set("type", "recovery");
  confirmUrl.searchParams.set("next", OWNER_SECURITY_PATH);
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.resetPasswordForEmail(owner.email, { redirectTo: confirmUrl.toString() });
  // One sent less than a minute ago is still on its way.
  if (error && !askedAgainTooSoon(error)) {
    await noteAuthEmailFailure("password reset", error);
    throw new SecurityRouteError(502, "proof_email_not_sent");
  }
  return { sent: true };
}

const FRIENDLY_NAME = "Linkar Operator";

// Supabase rejects a friendly name already held by any factor, verified or not.
function uniqueFriendlyName(factors: AdminSecurityFactor[]): string {
  const taken = new Set(factors.map((factor) => factor.friendlyName));
  if (!taken.has(FRIENDLY_NAME)) return FRIENDLY_NAME;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${FRIENDLY_NAME} ${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function confirmationPhrase(factor: AdminSecurityFactor): string {
  return `REMOVE MFA ${factor.friendlyName}`;
}

// Owner MFA is managed only from a browser session. No MCP tool reaches this
// route; the check keeps it that way if one ever did.
function refuseMcpKey(): NextResponse | null {
  return currentAdminKeyPrincipal() ? noStoreJson({ error: "mcp_key_not_allowed" }, { status: 403 }) : null;
}

export async function GET(_request: Request): Promise<NextResponse> {
  const refused = refuseMcpKey();
  if (refused) return refused;
  try {
    const owner = await getPlatformOwnerIdentity();
    return noStoreJson({ data: await loadAdminSecurityState(owner.aal) });
  } catch (error) {
    return routeError(error);
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  const refused = refuseMcpKey();
  if (refused) return refused;
  try {
    const input = SecurityAction.parse(await readJson(request));

    if (input.action === "email_proof") {
      const identity = await getPlatformOwnerIdentity();
      const context = await requireAdminIdentityWrite(request, {
        action: "security.owner.email_proof",
        targetType: "owner",
        targetId: identity.userId,
      });
      return noStoreJson({ data: await runAuditedAdminMutation(context, () => sendEmailProof(context.owner)) });
    }

    if (input.action === "enroll") {
      const identity = await getPlatformOwnerIdentity();
      const { supabase, factors } = await loadAdminSecurityFactors();
      const guard = {
        action: "security.factor.enroll",
        targetType: "owner",
        targetId: identity.userId,
      };
      // The first factor is enrolled at AAL1. Once a verified factor exists,
      // a backup factor may only be added from a session already at AAL2.
      const context = factors.some((factor) => factor.status === "verified")
        ? await requireAdminWrite(request, guard)
        : await requireAdminIdentityWrite(request, guard);
      const friendlyName = uniqueFriendlyName(factors);
      const data = await runAuditedAdminMutation(context, async () => {
        await requireProofForFirst(factors);
        const result = await supabase.auth.mfa.enroll({
          factorType: "totp",
          friendlyName,
          issuer: "Linkar",
        });
        if (result.error || !result.data || result.data.type !== "totp") {
          throw new SecurityRouteError(502, "mfa_provider_error");
        }
        return result.data;
      }, { summarize: (result) => ({ factorId: result.id, friendlyName, status: "unverified" }) });

      return noStoreJson({
        data: {
          factorId: data.id,
          friendlyName,
          qrCode: data.totp.qr_code,
          secret: data.totp.secret,
          uri: data.totp.uri,
        },
      });
    }

    if (input.action === "verify") {
      const identity = await getPlatformOwnerIdentity();
      const context = await requireAdminIdentityWrite(request, {
        action: "security.factor.verify",
        targetType: "mfa_factor",
        targetId: input.factorId,
      });
      const { supabase, factors } = await loadAdminSecurityFactors();
      await runAuditedAdminMutation(context, async () => {
        await requireProofForFirst(factors);
        const result = await supabase.auth.mfa.challengeAndVerify({
          factorId: input.factorId,
          code: input.code,
        });
        if (result.error || !result.data) throw new SecurityRouteError(422, "invalid_mfa_code");
        return { verified: true };
      }, { summarize: (result) => ({ factorId: input.factorId, ...result }) });

      return noStoreJson({ data: { verified: true, redirectTo: "/admin" } });
    }

    if (input.action === "prepare_unenroll") {
      const context = await requireAdminWrite(request, {
        action: "security.factor.prepare_unenroll",
        targetType: "mfa_factor",
        targetId: input.factorId,
      });
      const { factors } = await loadAdminSecurityFactors();
      const factor = removableFactor(factors, input.factorId);
      const confirmation = confirmationPhrase(factor);
      const challenge = await runAuditedAdminMutation(context, () => createAdminChallenge({
        userId: context.owner.userId,
        sessionId: context.owner.sessionId,
        action: "security.factor.unenroll",
        targetType: "mfa_factor",
        targetId: factor.id,
        expectedVersion: factor.updatedAt,
        confirmation,
      }), { summarize: () => ({ factorId: factor.id, challengeCreated: true }) });

      return noStoreJson({ data: { ...challenge, confirmationPhrase: confirmation } });
    }

    const context = await requireAdminWrite(request, {
      action: "security.factor.unenroll",
      targetType: "mfa_factor",
      targetId: input.factorId,
    });
    await runAuditedAdminMutation(context, () => prisma.$transaction(async (transaction) => {
      // Serialize removals across app instances, then count fresh factors.
      await transaction.$executeRaw`SELECT set_config('lock_timeout', '5000', true)`;
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${context.owner.userId}, 0))`;
      const { supabase, factors } = await loadAdminSecurityFactors({ fetchTimeoutMs: 5_000 });
      const factor = removableFactor(factors, input.factorId);
      await consumeAdminChallenge({
        userId: context.owner.userId,
        sessionId: context.owner.sessionId,
        action: "security.factor.unenroll",
        targetType: "mfa_factor",
        targetId: factor.id,
        expectedVersion: factor.updatedAt,
        confirmation: input.confirmation,
        token: input.challengeToken,
      });
      const result = await supabase.auth.mfa.unenroll({ factorId: factor.id });
      if (result.error || !result.data) throw new SecurityRouteError(502, "mfa_provider_error");
      return { factorId: factor.id, removed: true };
    }, { maxWait: 5_000, timeout: 30_000 }));

    return noStoreJson({ data: { removed: true } });
  } catch (error) {
    return routeError(error);
  }
}
