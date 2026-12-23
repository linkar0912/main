import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getRepository } from "@/src/lib/repository-provider";
import { FAILURES_LISTED } from "@/src/lib/home-attention";
import { isRetryComing } from "@/src/lib/reply-counts";

export const runtime = "nodejs";

// GET /api/insights/failures - the most recent FAILED outbound deliveries
// across the workspace, newest first. Powers the failure-monitoring panel.
export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const repository = getRepository();
  const failures = await repository.listRecentOutboundFailures(session.workspaceId, FAILURES_LISTED);
  return NextResponse.json({ data: failures.map((failure) => ({ ...failure, ...(isRetryComing(failure) ? { retrying: true } : {}) })) });
}
