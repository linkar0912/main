import { NextResponse } from "next/server";
import { closeWorkspace, type CloseWorkspaceFailure } from "@/src/lib/auth/close-workspace";
import { requireBillingOwner } from "@/src/lib/billing/authorization";
import { logger } from "@/src/lib/logger";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const STATUS: Record<CloseWorkspaceFailure, number> = { name_mismatch: 400, payment_processing: 409, renewal_unavailable: 503, renewal_refused: 409, not_open: 409 };

// POST /api/workspace/close { name } - the owner closes the workspace they are
// in, after typing its name. It also ends the plan, so it asks for the same
// person as the billing actions do.
export async function POST(request: Request) {
  const guard = await requireBillingOwner(request);
  if (!guard.ok) return guard.error;
  const { workspaceId, userId } = guard.session;
  const body = await readJson(request).catch(() => null) as { name?: unknown } | null;
  try {
    const failure = await closeWorkspace({ workspaceId, userId, name: typeof body?.name === "string" ? body.name : "", billing: guard.auditContext });
    return failure ? NextResponse.json({ error: failure }, { status: STATUS[failure] }) : NextResponse.json({ data: { closed: true } });
  } catch (error) {
    logger.error("Closing a workspace failed", { workspaceId, error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: "close_failed" }, { status: 503 });
  }
}
