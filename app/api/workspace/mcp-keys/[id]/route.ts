import { NextResponse } from "next/server";

import { requireRole } from "@/src/lib/auth/require-role";
import { logger } from "@/src/lib/logger";
import { revokeWorkspaceKey, WorkspaceKeyError } from "@/src/lib/workspace-mcp/keys";
import { currentWorkspaceKey } from "@/src/lib/workspace-mcp/principal";

export const runtime = "nodejs";

/** DELETE /api/workspace/mcp-keys/:id: ends a key of the caller's own; an owner or admin ends anybody's. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const guard = await requireRole(request, ["OWNER", "ADMIN", "MEMBER"]);
  if (!guard.ok) return guard.error;
  if (currentWorkspaceKey()) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { id } = await context.params;
  try {
    const key = await revokeWorkspaceKey({ workspaceId: guard.session.workspaceId, userId: guard.session.userId, everyone: guard.role !== "MEMBER", id });
    logger.info("Workspace key ended", { workspaceId: guard.session.workspaceId, keyId: key.id });
    return NextResponse.json({ data: key });
  } catch (error) {
    if (error instanceof WorkspaceKeyError) return NextResponse.json({ error: "This key does not exist any more." }, { status: 404 });
    throw error;
  }
}
