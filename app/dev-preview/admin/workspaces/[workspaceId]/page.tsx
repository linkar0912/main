import { notFound } from "next/navigation";
import { describeOnboarding } from "@/src/lib/onboarding/about";

import { WorkspaceDetailScreen } from "@/src/components/admin/workspace-detail-screen";
import { plansForWorkspace, workspaceActivity, workspaceDetail, workspaceDetailEmpty, workspaceDetailLong, workspaceDetailOver, workspaceEntitlement, workspaceEntitlementOver } from "../../fixtures";
import { workspaceEntitlementGift, workspacePayments } from "../../fixtures";

// ?state=over shows a suspended workspace over two limits, ?state=empty a new
// workspace with nobody in it, ?state=long long names; ?tab= picks a tab and
// ?billing= how the customer's payments stand (see workspacePayments).
export default async function WorkspacesWorkspaceidPreview({ searchParams }: PageProps<"/dev-preview/admin/workspaces/[workspaceId]">) {
  if (process.env.NODE_ENV !== "development") notFound();
  const { state, tab, billing } = await searchParams;
  const payments = typeof billing === "string" && billing in workspacePayments ? billing : state === "empty" ? "none" : "active";
  const over = state === "over";
  const workspace = over ? workspaceDetailOver : state === "empty" ? workspaceDetailEmpty : state === "long" ? workspaceDetailLong : workspaceDetail;
  return (
    <WorkspaceDetailScreen
      workspace={workspace}
      entitlement={payments === "gift" ? workspaceEntitlementGift : over ? workspaceEntitlementOver : workspaceEntitlement}
      billing={workspacePayments[payments]}
      plans={plansForWorkspace}
      activity={state === "empty" ? [] : workspaceActivity}
      about={describeOnboarding(state === "empty" ? null : {
        workspaceId: workspace.id,
        answers: { accountType: "brand", niches: ["fashion", "beauty"], audience: "10k_50k", channels: ["instagram"], goals: ["sell", "faq", "links"], dailyVolume: "50_200", replyMode: "myself" },
        step: 9,
        completedAt: "2026-10-12T05:30:00.000Z",
        existingWorkspace: false,
        createdAt: "2026-10-12T05:00:00.000Z",
        updatedAt: "2026-10-12T05:30:00.000Z",
      })}
      sendProblems={over ? { since: "2026-10-05T05:30:00.000Z", failed: { messages: 12, leadEmails: 3, leadWebhooks: 1 }, unanswered: 2 } : undefined}
      initialTab={typeof tab === "string" ? tab : undefined}
    />
  );
}
