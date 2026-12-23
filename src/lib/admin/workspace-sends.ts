import "server-only";

import { prisma } from "@/src/lib/prisma";
import { sendStatusWhere } from "./operations/delivery-checks";

const DAYS = 7;

export type WorkspaceSendProblems = {
  since: string;
  failed: { messages: number; leadEmails: number; leadWebhooks: number };
  /** Sent, but Meta or the mail service never said whether it arrived. */
  unanswered: number;
};

/** What did not go out in the last 7 days. The records list shows the same rows for the same status and time. */
export async function loadSendProblems(workspaceId: string, now = new Date()): Promise<WorkspaceSendProblems> {
  const since = new Date(now.getTime() - DAYS * 24 * 60 * 60 * 1_000);
  const rows = await prisma.outboundDelivery.groupBy({
    by: ["state", "kind"],
    where: { workspaceId, createdAt: { gte: since }, OR: [sendStatusWhere("FAILED"), sendStatusWhere("UNKNOWN")] },
    _count: { _all: true },
  });
  const count = (matches: (row: { state: string; kind: string }) => boolean) => rows.filter(matches).reduce((sum, row) => sum + row._count._all, 0);
  const failed = (kinds: (kind: string) => boolean) => count((row) => row.state === "FAILED" && kinds(row.kind));
  return {
    since: since.toISOString(),
    failed: {
      messages: failed((kind) => !kind.startsWith("LEAD_")),
      leadEmails: failed((kind) => kind === "LEAD_EMAIL"),
      leadWebhooks: failed((kind) => kind === "LEAD_WEBHOOK"),
    },
    unanswered: count((row) => row.state === "UNKNOWN"),
  };
}
