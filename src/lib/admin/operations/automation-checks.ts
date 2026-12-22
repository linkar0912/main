import "server-only";

import { checkActivationReadiness, checkConnectedPin, checkDefinitionForTarget, type ReadinessResult } from "@/src/lib/automation/activation-readiness";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { prisma } from "@/src/lib/prisma";
import { resolveSnapshotProvider, type AutomationProvider } from "@/src/lib/repository";
import { AdminWorkspaceError } from "../workspace-service";
import type { AdminAutomationVersion } from "./types";

// "Turn on" and "Restore a version" run the checks of the customer's own
// buttons (app/api/automations/[id]) and answer with the same reasons.

type Row = { workspaceId: string; provider: AutomationProvider; status: string; instagramAccountId: string | null; facebookPageId: string | null; definition: unknown };
type Snapshot = Omit<Row, "workspaceId" | "provider"> & { provider: AutomationProvider | null };

function reasonOf(result: Extract<ReadinessResult, { ok: false }>): string {
  return [result.error, ...(result.issues?.map((issue) => issue.message) ?? [])].join(" ");
}

export async function assertAutomationCanRun(row: Row): Promise<void> {
  const readiness = await checkActivationReadiness(row.workspaceId, row);
  if (!readiness.ok) throw new AdminWorkspaceError(409, "activation_blocked", reasonOf(readiness));
  await assertPlanHasRoom(row.workspaceId);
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
  if (snapshot.status === "ACTIVE" && current.status !== "ACTIVE") await assertPlanHasRoom(current.workspaceId);
  return provider;
}

/** One more live automation has to fit the workspace's plan. */
async function assertPlanHasRoom(workspaceId: string): Promise<void> {
  const { automationLimit: limit } = await getEntitlementService().getEffectiveEntitlements(workspaceId);
  if (limit === null) return;
  const live = await prisma.automation.count({ where: { workspaceId, status: "ACTIVE" } });
  if (live < limit) return;
  throw new AdminWorkspaceError(409, "limit_reached", `This workspace's plan allows ${limit} live ${limit === 1 ? "automation" : "automations"}, and ${live} ${live === 1 ? "is" : "are"} on already. Pause another one first, or raise the workspace's limit.`);
}

const VERSIONS_LISTED = 50;

export async function listAutomationVersions(automationId: string, client: Pick<typeof prisma, "automationVersion"> = prisma): Promise<AdminAutomationVersion[]> {
  const rows = await client.automationVersion.findMany({ where: { automationId }, orderBy: { version: "desc" }, take: VERSIONS_LISTED, select: { version: true, name: true, status: true, snapshotAt: true } });
  return rows.map((row) => ({ number: row.version, name: row.name, status: row.status, savedAt: row.snapshotAt.toISOString() }));
}
