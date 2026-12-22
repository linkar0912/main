import { createHash } from "node:crypto";

import { consumeAdminChallenge, createAdminChallenge, type AdminChallengeBinding } from "../challenges";
import type { AdminWriteContext } from "../request-guard";
import { currentAdminKeyPrincipal, type AdminKeyConfirmation } from "./principal";

/**
 * Who can sign in, who belongs to a workspace or owns it, whether it is open,
 * and ending its subscription: text that an outsider wrote must never be
 * enough to change these. A key makes such a change in two steps, like a
 * deletion. Named by audit action.
 */
const NEEDS_GO_AHEAD = /^(?:user\.(?:update|access\.\w+|membership\.\w+)|workspace\.(?:suspend|restore|member\.\w+|billing\.stop_renewal))$/;

/** One exact call: the route with its parameters and its input. */
export function commandDigest(call: { method: string; route: string; params?: unknown; query?: unknown; body?: unknown }): string {
  return createHash("sha256").update(JSON.stringify([call.method, call.route, call.params ?? null, call.query ?? null, call.body ?? null])).digest("hex");
}

function binding(owner: { userId: string; sessionId: string }, confirmation: Omit<AdminKeyConfirmation, "token">): AdminChallengeBinding {
  return { userId: owner.userId, sessionId: owner.sessionId, action: "mcp.prepare_change", targetType: "mcp_command", targetId: confirmation.command, confirmation: confirmation.phrase };
}

export function createKeyConfirmation(owner: { userId: string; sessionId: string }, confirmation: Omit<AdminKeyConfirmation, "token">) {
  return createAdminChallenge(binding(owner, confirmation));
}

/** Spends the confirmation; called inside the audited command, so a wrong one is on record as a failed attempt. */
export async function assertKeyMayChange(context: AdminWriteContext): Promise<void> {
  const principal = currentAdminKeyPrincipal();
  if (!principal || !NEEDS_GO_AHEAD.test(context.action)) return;
  if (!principal.confirmation) throw Object.assign(new Error("confirmation_required"), { status: 409, code: "confirmation_required" });
  await consumeAdminChallenge({ ...binding(principal.owner, principal.confirmation), token: principal.confirmation.token });
}
