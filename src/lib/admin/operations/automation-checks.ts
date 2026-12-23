import "server-only";

import type { Prisma } from "@prisma/client";

import { checkActivationReadiness, checkConnectedPin, checkDefinitionForTarget, type ReadinessResult } from "@/src/lib/automation/activation-readiness";
import { findMisplacedPosts } from "@/src/lib/automation/post-accounts";
import { assertRoom, EntitlementError } from "@/src/lib/entitlements/error";
import { assertAutomationMayRun, lockPlanCounts } from "@/src/lib/entitlements/plan-room";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { prisma } from "@/src/lib/prisma";
import { resolveSnapshotProvider, type AutomationProvider } from "@/src/lib/repository";
import { getRepository } from "@/src/lib/repository-provider";
import { AdminWorkspaceError } from "../workspace-service";
import type { AdminAutomationVersion } from "./types";

// "Turn on" and "Restore a version" run the checks of the customer's own
// buttons (app/api/automations/[id]) and answer with the same reasons.

type Row = { id: string; workspaceId: string; provider: AutomationProvider; status: string; instagramAccountId: string | null; facebookPageId: string | null; definition: unknown };
type Snapshot = Omit<Row, "id" | "workspaceId" | "provider"> & { provider: AutomationProvider | null };
type Write<T> = (transaction: Prisma.TransactionClient) => Promise<T>;

function reasonOf(result: Extract<ReadinessResult, { ok: false }>): string {
  return [result.error, ...(result.issues?.map((issue) => issue.message) ?? [])].join(" ");
}

export async function assertAutomationCanRun(row: Row): Promise<void> {
  const readiness = await checkActivationReadiness(row.workspaceId, row);
  if (!readiness.ok) throw new AdminWorkspaceError(409, "activation_blocked", reasonOf(readiness));
  const misplaced = await findMisplacedPosts({ workspaceId: row.workspaceId, instagramAccountId: row.instagramAccountId, definition: readiness.definition }, getRepository());
  if (misplaced) throw new AdminWorkspaceError(409, "activation_blocked", misplaced.error);
}

/** Returns the channel the version belongs to; versions saved long ago did not name it. */
export async function assertVersionCanBeRestored(current: Row, snapshot: Snapshot): Promise<AutomationProvider> {
  const provider = resolveSnapshotProvider({
    provider: snapshot.provider ?? undefined,
    instagramAccountId: snapshot.instagramAccountId ?? undefined,
    facebookPageId: snapshot.facebookPageId ?? undefined,
  }, current.provider);
  const target = { ...snapshot, provider };
  const pinError = await checkConnectedPin(current.workspaceId, target, { requirePin: snapshot.status === "ACTIVE" });
  if (pinError) throw new AdminWorkspaceError(409, "restore_blocked", `This version can't be restored yet. ${pinError}`);
  const definition = checkDefinitionForTarget(target);
  if (!definition.ok) throw new AdminWorkspaceError(409, "restore_blocked", `This version can't be restored. ${reasonOf(definition)}`);
  // One that was off comes back as it was; turning it on looks at its posts.
  const misplaced = snapshot.status === "ACTIVE"
    ? await findMisplacedPosts({ workspaceId: current.workspaceId, instagramAccountId: snapshot.instagramAccountId, definition: definition.definition }, getRepository())
    : null;
  if (misplaced) throw new AdminWorkspaceError(409, "restore_blocked", `This version can't be restored. ${misplaced.error}`);
  return provider;
}

function planReason({ code, capability, used = 0, limit = 0 }: EntitlementError): string {
  if (code === "entitlement_required") return "This workspace's plan does not include sequences. Choose a plan that does, or switch them on for this workspace.";
  if (code === "account_over_limit") return `This workspace's plan has no room for this ${capability === "facebook" ? "Facebook Page" : "Instagram account"}, so nothing is answered there. Disconnect another one first, or raise the workspace's limit.`;
  const what = capability === "sequences" ? "sequence" : "automation";
  if (limit === 0) return `This workspace's plan allows no live ${what}s. Raise the workspace's limit first.`;
  return `This workspace's plan allows ${limit} live ${limit === 1 ? what : `${what}s`}, and ${used} ${used === 1 ? "is" : "are"} on already. Pause another one first, or raise the workspace's limit.`;
}

/** Checks the plan and writes in one step, as the customer's own buttons do, so nothing else can take the last place in between. */
async function withinPlan<T>(
  workspaceId: string,
  capability: "automations" | "sequences",
  check: (transaction: Prisma.TransactionClient, limit: number | null) => Promise<void>,
  write: Write<T>,
): Promise<T> {
  try {
    const limit = await getEntitlementService().assertEntitled(workspaceId, capability, 0);
    return await prisma.$transaction(async (transaction) => {
      await lockPlanCounts(transaction, workspaceId);
      await check(transaction, limit);
      return write(transaction);
    });
  } catch (error) {
    throw error instanceof EntitlementError ? new AdminWorkspaceError(409, error.code, planReason(error)) : error;
  }
}

/** Saves an automation as `next`; one that is live then has to fit the plan, on an account that answers. */
export async function saveAutomationWithinPlan<T>(current: Row, next: Pick<Snapshot, "status" | "instagramAccountId" | "facebookPageId">, write: Write<T>): Promise<T> {
  if (next.status !== "ACTIVE") return prisma.$transaction(write);
  return withinPlan(current.workspaceId, "automations", (transaction, limit) => assertAutomationMayRun(transaction, current.workspaceId, current, next, limit), write);
}

export async function startSequenceWithinPlan<T>(workspaceId: string, write: Write<T>): Promise<T> {
  return withinPlan(workspaceId, "sequences", async (transaction, limit) => {
    assertRoom("sequences", await transaction.automationSequence.count({ where: { workspaceId, status: "ACTIVE" } }), limit);
  }, write);
}

const VERSIONS_LISTED = 50;

export async function listAutomationVersions(automationId: string, client: Pick<typeof prisma, "automationVersion"> = prisma): Promise<AdminAutomationVersion[]> {
  const rows = await client.automationVersion.findMany({ where: { automationId }, orderBy: { version: "desc" }, take: VERSIONS_LISTED, select: { version: true, name: true, status: true, snapshotAt: true } });
  return rows.map((row) => ({ number: row.version, name: row.name, status: row.status, savedAt: row.snapshotAt.toISOString() }));
}
