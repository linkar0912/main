import { NextResponse } from "next/server";
import { getRepository } from "@/src/lib/repository-provider";
import { getValidatedSession } from "@/src/lib/auth/session";
import { findMisplacedPosts } from "@/src/lib/automation/post-accounts";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { logger } from "@/src/lib/logger";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/automations/:id/duplicate - saves an exact copy as a DRAFT so variants
// can be tuned without rebuilding from scratch.
export async function POST(request: Request, context: RouteContext) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await context.params;

  const repository = getRepository();
  const original = await repository.getAutomation(session.workspaceId, id);
  if (!original) return NextResponse.json({ error: "Automation not found" }, { status: 404 });
  // Disconnecting a Page used to take it off its automations. Those can only
  // stay paused, and a copy starts as a draft, which needs a Page.
  if (original.provider === "FACEBOOK" && !original.facebookPageId) {
    return NextResponse.json({ error: "This automation has no Facebook Page. Connect a Page and choose it for this automation, then duplicate it." }, { status: 409 });
  }

  const trimmed = original.name.trim();
  // Refuse to produce a duplicate with an empty name: the create endpoint would
  // reject it with a 400 that surfaces here as a 500, leaving the caller with
  // no actionable error. Match the create-time validation here so a whitespace-
  // only original name fails fast.
  if (!trimmed) {
    return NextResponse.json({ error: "Cannot duplicate an automation with an empty name" }, { status: 400 });
  }
  // A copy would take over posts that never reach it, so they are put right first.
  const misplaced = await findMisplacedPosts({ workspaceId: session.workspaceId, instagramAccountId: original.instagramAccountId, definition: original.definition }, repository);
  if (misplaced) return NextResponse.json({ ...misplaced, error: `${misplaced.error} Then duplicate the automation.` }, { status: 409 });
  const suffix = " (copy)";
  const name = trimmed.length + suffix.length <= 120 ? `${trimmed}${suffix}` : `${trimmed.slice(0, 120 - suffix.length)}${suffix}`;
  // A copy is a new automation: it counts against the plan exactly like
  // POST /api/automations, otherwise duplicating is a way around the limit.
  try {
    const limit = await getEntitlementService().assertEntitled(session.workspaceId, "automations", 0);
    const copy = await repository.createAutomation(session.workspaceId, {
      provider: original.provider,
      name,
      definition: original.definition,
      priority: original.priority,
      ...(original.instagramAccountId ? { instagramAccountId: original.instagramAccountId } : {}),
      ...(original.facebookPageId ? { facebookPageId: original.facebookPageId } : {}),
    }, { limit });
    return NextResponse.json({ data: copy }, { status: 201 });
  } catch (error) {
    const refusal = entitlementErrorResponse(error);
    if (refusal) return refusal;
    logger.error("Could not duplicate an automation", { workspaceId: session.workspaceId, error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: "Could not duplicate this automation. Try again in a moment." }, { status: 500 });
  }
}
