import "server-only";

import type { Prisma } from "@prisma/client";

import type { BroadcastClosedReason } from "@/src/lib/broadcast-store";
import { prisma } from "@/src/lib/prisma";

/** Left out on purpose: the person opted out, or their 24 hours were over. The ledger stores these as FAILED too. */
const LEFT_OUT = ["SUPPRESSED", "WINDOW_CLOSED"];

export function sendStatus(row: { state: string; resultCode: string | null }): string {
  return row.state === "FAILED" && LEFT_OUT.includes(row.resultCode ?? "") ? "SKIPPED" : row.state;
}

export function sendStatusWhere(status: string | undefined): Prisma.OutboundDeliveryWhereInput {
  if (status === "SKIPPED") return { state: "FAILED", resultCode: { in: LEFT_OUT } };
  if (status === "FAILED") return { state: "FAILED", OR: [{ resultCode: null }, { resultCode: { notIn: LEFT_OUT } }] };
  return { state: status };
}

const CLOSED_BECAUSE: Record<BroadcastClosedReason, string> = {
  missed_start: "Sending was off when it was due",
  no_messages_left: "The plan had no messages left that month",
};

/** A broadcast that Linkar closed reads "Cancelled" too, though nobody cancelled it. */
export function closedBecause(reason: string): string {
  return CLOSED_BECAUSE[reason as BroadcastClosedReason] ?? reason;
}

/** The worker leaves out every message of a cancelled broadcast, so retrying or cancelling one would change nothing. */
export async function cancelledBroadcastReason(broadcastId: string | null, client: typeof prisma = prisma): Promise<string | null> {
  if (!broadcastId) return null;
  const broadcast = await client.broadcast.findUnique({ where: { id: broadcastId }, select: { name: true, status: true } });
  return broadcast?.status === "CANCELLED" ? `The broadcast “${broadcast.name}” was cancelled, so this message will not be sent.` : null;
}
