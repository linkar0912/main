import "server-only";

import { disconnectClosedWorkspace } from "@/src/lib/admin/deletion/closed-workspaces";
import { afterResponse } from "@/src/lib/after-response";
import { BillingServiceError, getBillingService, type BillingMutationContext } from "@/src/lib/billing/service";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { getRepository } from "@/src/lib/repository-provider";
import { CLOSED_WORKSPACE_DAYS, isWorkspaceLabel } from "./membership";

/** Why the workspace was not closed. */
export type CloseWorkspaceFailure =
  | "name_mismatch"
  /** A payment was made that the payment service has not confirmed yet. */
  | "payment_processing"
  /** The payment service did not answer, so the plan would go on renewing. */
  | "renewal_unavailable"
  /** The payment service said no; asking again will not help. */
  | "renewal_refused"
  /** Suspended or closed by now, or no longer theirs. */
  | "not_open";

const ASK_AGAIN: ReadonlySet<string> = new Set(["provider_unavailable", "provider_busy"]);

/**
 * Closes open checkouts and stops the plan from renewing. The time that is
 * paid for stays, so whoever reopens the workspace still has it; the deletion
 * ends whatever is left.
 */
async function stopPayments(workspaceId: string, context?: BillingMutationContext): Promise<CloseWorkspaceFailure | null> {
  if (!getServerEnv().databaseUrl) return null;
  try {
    // First, because one that was paid a moment ago is a plan that renews.
    await getBillingService().closeOpenCheckouts(workspaceId);
    const renewing = await prisma.billingSubscription.count({
      where: {
        workspaceId, providerSubscriptionId: { not: null }, status: { notIn: ["CANCELLED", "COMPLETED", "EXPIRED"] },
        OR: [{ cancelAtPeriodEnd: false }, { unconfirmedAction: "cancel" }],
      },
    });
    if (!renewing) return null;
    const { status } = await getBillingService().cancelRenewal(workspaceId, context);
    return status === "confirming" ? "renewal_unavailable" : null;
  } catch (error) {
    if (!(error instanceof BillingServiceError)) throw error;
    logger.warn("A workspace stays open because its payments could not be stopped", { workspaceId, code: error.code });
    if (error.code === "payment_processing") return "payment_processing";
    return ASK_AGAIN.has(error.code) ? "renewal_unavailable" : "renewal_refused";
  }
}

/**
 * Closes a workspace for its owner. Its plan no longer renews, nobody can open
 * it, nothing in it runs and its accounts are disconnected. Its data goes some
 * days later (sweepClosedWorkspaces); until then the owner can reopen it.
 */
export async function closeWorkspace(input: {
  workspaceId: string;
  userId: string;
  /** What the owner typed to confirm. */
  name: string;
  billing?: BillingMutationContext;
}): Promise<CloseWorkspaceFailure | null> {
  const { workspaceId, userId, name, billing } = input;
  const repository = getRepository();
  const label = await repository.getWorkspaceLabel(workspaceId);
  if (!label || !isWorkspaceLabel(name, label)) return "name_mismatch";
  // First, so that nobody goes on paying for a workspace they closed.
  const failure = await stopPayments(workspaceId, billing);
  if (failure) return failure;

  const now = Date.now();
  const deleteAt = new Date(now + CLOSED_WORKSPACE_DAYS * 24 * 60 * 60 * 1_000).toISOString();
  if (!await repository.closeWorkspace({ workspaceId, ownerUserId: userId, at: new Date(now).toISOString(), deleteAt })) return "not_open";
  logger.info("Workspace closed by its owner", { workspaceId, userId, deleteAt });
  // What does not work now, the worker does.
  afterResponse("Disconnecting the accounts of a closed workspace", () => disconnectClosedWorkspace(workspaceId));
  return null;
}
