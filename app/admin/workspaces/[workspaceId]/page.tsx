import { AdminWorkspaceError } from "@/src/lib/admin/workspace-service";
import { notFound } from "next/navigation";

import { AdminRouteGuard } from "@/src/components/admin/admin-route-guard";
import { WorkspaceDetailScreen } from "@/src/components/admin/workspace-detail-screen";
import { getAdminAccountsRepository } from "@/src/lib/admin/accounts-provider";
import { onePerAction } from "@/src/lib/admin/audit/one-per-action";
import { listAdminAuditEvents } from "@/src/lib/admin/audit/repository";
import { loadSendProblems } from "@/src/lib/admin/workspace-sends";
import { listAdminPlans, loadAdminWorkspaceEntitlement } from "@/src/lib/admin/plan-service";
import { loadWorkspaceBilling } from "@/src/lib/admin/workspace-billing";
import { describeOnboarding } from "@/src/lib/onboarding/about";
import { getRepository } from "@/src/lib/repository-provider";

async function WorkspaceData({ workspaceId, tab }: { workspaceId: string; tab?: string }) {
  const workspace = await getAdminAccountsRepository().getAdminWorkspace(workspaceId);
  if (!workspace) notFound();
  // The page also opens while the payments can't be read.
  const billing = loadWorkspaceBilling(workspaceId).catch((error: unknown) => {
    console.error("admin_workspace_billing_unavailable", error instanceof Error ? error.message : error);
    return null;
  });
  const [entitlement, plans, activity, sendProblems, onboarding] = await Promise.all([
    loadAdminWorkspaceEntitlement(workspaceId).catch((error: unknown) => {
      if (error instanceof AdminWorkspaceError && error.code === "workspace_entitlement_missing") return undefined;
      throw error;
    }),
    listAdminPlans(),
    // The Activity tab is optional: if the audit log can't be read, the page
    // still loads and simply leaves that tab out.
    listAdminAuditEvents({ workspaceId, limit: 40 }).then((page) => onePerAction(page.items).slice(0, 20)).catch((error: unknown) => {
      console.error("admin_workspace_activity_unavailable", error instanceof Error ? error.message : error);
      return undefined;
    }),
    // Null when they can't be read; the page then says so instead of "fine".
    loadSendProblems(workspaceId).catch((error: unknown) => {
      console.error("admin_workspace_sends_unavailable", error instanceof Error ? error.message : error);
      return null;
    }),
    // "About this workspace" is read-only context; without it the page still loads.
    getRepository().getWorkspaceOnboarding(workspaceId).then(describeOnboarding).catch(() => undefined),
  ]);
  return (
    <WorkspaceDetailScreen
      key={workspace.id}
      workspace={workspace}
      entitlement={entitlement}
      plans={plans.map(({ id, key, name, isActive }) => ({ id, key, name, isActive }))}
      about={onboarding}
      billing={await billing}
      sendProblems={sendProblems}
      activity={activity?.map(({ id, phase, actorEmail, action, reason, errorCode, createdAt }) => ({ id, phase, actorEmail, action, reason, errorCode, createdAt: createdAt.toISOString() }))}
      initialTab={tab}
    />
  );
}

export default async function AdminWorkspacePage({ params, searchParams }: PageProps<"/admin/workspaces/[workspaceId]">) {
  const [{ workspaceId }, query] = await Promise.all([params, searchParams]);
  const tab = typeof query.tab === "string" ? query.tab : undefined;
  return <AdminRouteGuard><WorkspaceData workspaceId={workspaceId} tab={tab} /></AdminRouteGuard>;
}
