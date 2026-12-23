import { NextResponse } from "next/server";
import { validateFlowDefinition } from "@/src/lib/automation/definition";
import { lengthIssues } from "@/src/lib/meta/message-limits";
import { getRepository } from "@/src/lib/repository-provider";
import { getValidatedSession } from "@/src/lib/auth/session";
import { requireManager } from "@/src/lib/auth/require-role";
import { resolveInstagramAccountId } from "@/src/lib/automation/account-pin";
import { findMisplacedPosts } from "@/src/lib/automation/post-accounts";
import { resolveFacebookPageId } from "@/src/lib/automation/facebook-page-pin";
import type { UpdateAutomationInput } from "@/src/lib/repository";
import { toReadableValidationError } from "@/src/lib/validation-error";
import { parseAutomationTarget } from "@/src/lib/automation/channel-target";
import { deriveAutomationSurface, validateDefinitionForTarget } from "@/src/lib/automation/channels/registry";
import { checkActivationReadiness } from "@/src/lib/automation/activation-readiness";
import { AutomationChangedMeanwhileError } from "@/src/lib/automation/changed-meanwhile";
import { AutomationStatusChangedError } from "@/src/lib/automation/status-changed";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { isNextPostCampaign, nextPostPatch } from "@/src/lib/automation/next-post";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await context.params;
  const record = await getRepository().getAutomation(session.workspaceId, id);
  if (!record) return NextResponse.json({ error: "Automation not found" }, { status: 404 });
  return NextResponse.json({ data: record });
}

export async function PATCH(request: Request, context: RouteContext) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await context.params;
  let body: { provider?: unknown; name?: unknown; status?: unknown; expectedStatus?: unknown; expectedVersion?: unknown; definition?: unknown; priority?: unknown; instagramAccountId?: unknown; facebookPageId?: unknown; waitForNextPost?: unknown };
  try {
    body = (await readJson(request)) as typeof body;
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400 });
  }
  const patch: UpdateAutomationInput = {};
  const repository = getRepository();
  const current = await repository.getAutomation(session.workspaceId, id);
  if (!current) return NextResponse.json({ error: "Automation not found" }, { status: 404 });

  let parsedTarget;
  try {
    parsedTarget = parseAutomationTarget(body, { requirePin: false });
  } catch {
    return NextResponse.json({ error: "invalid_channel_target" }, { status: 400 });
  }

  const instagramAccountId = parsedTarget?.provider === "INSTAGRAM"
    ? await resolveInstagramAccountId(session.workspaceId, parsedTarget.instagramAccountId)
    : undefined;
  // resolveInstagramAccountId collapses the caller-supplied value into three
  // buckets: undefined (untouched, do not write), null (unpin), or a real
  // connected igUserId. A null result with a non-null/non-empty input means
  // the caller asked to pin something that is not a CONNECTED connection of
  // this workspace, which is the only user-facing error case worth
  // distinguishing from a no-op unpin.
  if (parsedTarget?.provider === "INSTAGRAM" && !instagramAccountId) {
    return NextResponse.json({ error: "That Instagram account is not connected to this workspace" }, { status: 400 });
  }
  if (instagramAccountId !== undefined) patch.instagramAccountId = instagramAccountId;

  const facebookPageId = parsedTarget?.provider === "FACEBOOK"
    ? await resolveFacebookPageId(session.workspaceId, parsedTarget.facebookPageId)
    : undefined;
  if (parsedTarget?.provider === "FACEBOOK" && !facebookPageId) {
    return NextResponse.json({ error: "That Facebook Page is not connected to this workspace" }, { status: 400 });
  }
  if (facebookPageId !== undefined) patch.facebookPageId = facebookPageId;

  if (parsedTarget) {
    patch.provider = parsedTarget.provider;
    if (parsedTarget.provider === "INSTAGRAM") {
      patch.instagramAccountId = instagramAccountId;
      patch.facebookPageId = null;
    } else {
      patch.facebookPageId = facebookPageId;
      patch.instagramAccountId = null;
    }
  }

  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return NextResponse.json({ error: "Name is required" }, { status: 400 });
    if (name.length > 120) return NextResponse.json({ error: "Name must be 120 characters or fewer" }, { status: 400 });
    patch.name = name;
  }
  if (body.status === "DRAFT" || body.status === "ACTIVE" || body.status === "PAUSED") patch.status = body.status;
  if (body.priority !== undefined) {
    if (typeof body.priority !== "number" || !Number.isInteger(body.priority) || body.priority < -100 || body.priority > 100) {
      return NextResponse.json({ error: "Priority must be a whole number from -100 to 100" }, { status: 400 });
    }
    patch.priority = body.priority;
  }
  const { expectedVersion } = body;
  if (expectedVersion !== undefined && (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 1)) {
    return NextResponse.json({ error: "The expected version must be a whole number" }, { status: 400 });
  }
  if (body.definition !== undefined) {
    try {
      patch.definition = validateFlowDefinition(body.definition);
    } catch (error) {
      return NextResponse.json({ error: toReadableValidationError(error, "Invalid definition") }, { status: 400 });
    }
  }

  if (parsedTarget || patch.definition) {
    const resultingDefinition = patch.definition ?? current.definition;
    const resultingProvider = parsedTarget?.provider ?? current.provider;
    const channelIssues = validateDefinitionForTarget(resultingDefinition, {
      provider: resultingProvider,
      surface: resultingProvider === "FACEBOOK" ? "COMMENT" : deriveAutomationSurface(resultingDefinition),
    });
    if (channelIssues.length > 0) {
      return NextResponse.json({ error: "invalid_channel_definition", issues: channelIssues }, { status: 400 });
    }
    const [tooLong] = patch.definition && resultingProvider === "INSTAGRAM" ? lengthIssues(patch.definition) : [];
    if (tooLong) return NextResponse.json({ error: tooLong.message }, { status: 400 });
    const accountId = patch.instagramAccountId ?? current.instagramAccountId;
    const misplaced = resultingProvider === "INSTAGRAM" && accountId
      ? await findMisplacedPosts({ workspaceId: session.workspaceId, instagramAccountId: accountId, definition: resultingDefinition }, repository)
      : null;
    if (misplaced) return NextResponse.json(misplaced, { status: 400 });
  }

  if (body.status === "ACTIVE" && current.status !== "ACTIVE") {
    // Switching on - including a bare { status: "ACTIVE" } from the list
    // toggle - gets the same checks a full save does: the pinned account may
    // have been disconnected since the last save, and the stored definition
    // may predate a schema or channel rule.
    const readiness = await checkActivationReadiness(session.workspaceId, {
      provider: patch.provider ?? current.provider,
      instagramAccountId: patch.instagramAccountId !== undefined ? patch.instagramAccountId : current.instagramAccountId,
      facebookPageId: patch.facebookPageId !== undefined ? patch.facebookPageId : current.facebookPageId,
      definition: patch.definition ?? current.definition,
    }, repository);
    if (!readiness.ok) {
      return NextResponse.json({
        error: readiness.error,
        code: "activation_blocked",
        ...(readiness.issues ? { issues: readiness.issues } : {}),
      }, { status: 409 });
    }
    // A save has just looked at the posts, above.
    const misplaced = parsedTarget || patch.definition
      ? null
      : await findMisplacedPosts({ workspaceId: session.workspaceId, instagramAccountId: current.instagramAccountId, definition: readiness.definition }, repository);
    if (misplaced) return NextResponse.json(misplaced, { status: 409 });
    patch.status = "ACTIVE";
    patch.activatedAt = new Date().toISOString();
  }

  // "My next post": keep the post it is attached to, or start waiting again.
  const waitForNextPost = body.waitForNextPost === true;
  const resulting = {
    definition: patch.definition ?? current.definition,
    instagramAccountId: patch.instagramAccountId !== undefined ? patch.instagramAccountId ?? undefined : current.instagramAccountId,
    status: patch.status ?? current.status,
  };
  if (waitForNextPost && !isNextPostCampaign(resulting.definition)) {
    return NextResponse.json({ error: "This automation isn’t set to “My next post”. Choose it under Posts first." }, { status: 400 });
  }
  Object.assign(patch, nextPostPatch(current, resulting, { waitAgain: waitForNextPost, now: new Date() }));

  // Switching on, or moving a live one to another account, has to fit the plan.
  const account = patch.facebookPageId ?? patch.instagramAccountId;
  const goesLive = (patch.status ?? current.status) === "ACTIVE"
    && (current.status !== "ACTIVE" || Boolean(account && account !== (current.facebookPageId ?? current.instagramAccountId)));
  let automation;
  try {
    automation = await repository.updateAutomation(
      session.workspaceId,
      id,
      patch,
      {
        ...(patch.definition !== undefined || patch.name !== undefined || waitForNextPost ? { snapshotBy: session.userId } : {}),
        ...(body.expectedStatus === "DRAFT" || body.expectedStatus === "ACTIVE" || body.expectedStatus === "PAUSED" ? { expectedStatus: body.expectedStatus } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(goesLive ? { activeLimit: await getEntitlementService().assertEntitled(session.workspaceId, "automations", 0) } : {}),
      },
    );
  } catch (error) {
    if (error instanceof AutomationStatusChangedError || error instanceof AutomationChangedMeanwhileError) {
      return NextResponse.json({ error: error.message, code: error.code, data: error.automation }, { status: 409 });
    }
    const refusal = entitlementErrorResponse(error);
    if (refusal) return refusal;
    throw error;
  }
  if (!automation) return NextResponse.json({ error: "Automation not found" }, { status: 404 });
  return NextResponse.json({ data: automation });
}

export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { session } = guard;
  const { id } = await context.params;
  const deleted = await getRepository().deleteAutomation(session.workspaceId, id);
  if (!deleted) return NextResponse.json({ error: "Automation not found" }, { status: 404 });
  return NextResponse.json({ data: { deleted: true } });
}
