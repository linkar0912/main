import { NextResponse } from "next/server";
import { getRepository } from "@/src/lib/repository-provider";
import { requireManager } from "@/src/lib/auth/require-role";
import { getValidatedSession } from "@/src/lib/auth/session";
import { sequencePatchSchema } from "@/src/lib/automation/sequence";
import { toReadableValidationError } from "@/src/lib/validation-error";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: RouteContext) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await context.params;
  try {
    const patch = sequencePatchSchema.parse(await readJson(request));
    if (patch.sourceAutomationId) {
      const source = await getRepository().getAutomation(session.workspaceId, patch.sourceAutomationId);
      if (!source) return NextResponse.json({ error: "Source automation not found" }, { status: 400 });
    }
    const current = patch.status === "ACTIVE" ? await getRepository().getSequence(session.workspaceId, id) : null;
    const options = current && current.status !== "ACTIVE"
      ? { activeLimit: await getEntitlementService().assertEntitled(session.workspaceId, "sequences", 0) }
      : undefined;
    const record = await getRepository().updateSequence(session.workspaceId, id, patch, options);
    if (!record) return NextResponse.json({ error: "Sequence not found" }, { status: 404 });
    return NextResponse.json({ data: record });
  } catch (error) {
    const refusal = entitlementErrorResponse(error);
    if (refusal) return refusal;
    return NextResponse.json({ error: toReadableValidationError(error, "Invalid update") }, { status: 400 });
  }
}

// Deleting is for owners and admins, as it is for automations and links.
export async function DELETE(request: Request, context: RouteContext) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { session } = guard;
  const { id } = await context.params;
  const deleted = await getRepository().deleteSequence(session.workspaceId, id);
  if (!deleted) return NextResponse.json({ error: "Sequence not found" }, { status: 404 });
  return NextResponse.json({ data: { deleted: true } });
}
