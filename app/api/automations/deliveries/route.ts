import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getRepository } from "@/src/lib/repository-provider";
import { isRetryComing } from "@/src/lib/reply-counts";
import { RECENT_FAILURE_WINDOW_MS } from "@/src/lib/home-attention";

export const runtime = "nodejs";

function safeError(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, "https://[credentials]@")
    // Match the secret name followed by a colon/equals and a value that looks
    // like a token (long, mostly non-whitespace). The previous pattern matched
    // any non-whitespace token, which corrupted messages like
    // "Authorization header missing" into "Authorization=[redacted] header missing".
    .replace(/(access[_-]?token|api[_-]?key|authorization|bearer)\s*[:=]\s*[A-Za-z0-9._~+/=-]{8,}/gi, "$1=[redacted]")
    .slice(0, 500);
}

// GET /api/automations/deliveries - the newest messages that failed or are being
// tried again, of the workspace or of one automation (`automationId`), and how
// many each automation could not send in the last 7 days. The counts are asked
// for apart, so a busy automation cannot push another one's failures out.
export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const requested = Number(params.get("limit") ?? 25);
  const limit = Math.min(100, Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 25));
  const repository = getRepository();
  const [records, failedLastWeek] = await Promise.all([
    repository.listOutboundDeliveryProblems(session.workspaceId, limit, params.get("automationId") || undefined),
    repository.countDeliveryProblemsByAutomation(session.workspaceId, new Date(Date.now() - RECENT_FAILURE_WINDOW_MS).toISOString()),
  ]);
  return NextResponse.json({
    failedLastWeek,
    data: records.map((record) => ({
      kind: record.kind,
      state: record.state,
      ...(isRetryComing(record) ? { retrying: true } : {}),
      attemptCount: record.attemptCount,
      ...(record.automationId ? { automationId: record.automationId } : {}),
      ...(record.broadcastId ? { broadcastId: record.broadcastId } : {}),
      ...(record.sequenceEnrollmentId ? { sequenceEnrollmentId: record.sequenceEnrollmentId } : {}),
      ...(safeError(record.lastError) ? { lastError: safeError(record.lastError) } : {}),
      updatedAt: record.updatedAt,
    })),
  });
}
