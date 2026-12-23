import { NextResponse } from "next/server";
import { getRepository } from "@/src/lib/repository-provider";
import { getValidatedSession } from "@/src/lib/auth/session";
import { parseSequenceInput } from "@/src/lib/automation/sequence";
import { toReadableValidationError } from "@/src/lib/validation-error";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

// GET /api/sequences - every sequence plus live enrollment counts.
export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const repository = getRepository();
  const [sequences, counts] = await Promise.all([
    repository.listSequences(session.workspaceId),
    repository.countEnrollmentsBySequence(session.workspaceId),
  ]);
  const countBySequence = new Map(counts.map((entry) => [entry.sequenceId, entry]));
  return NextResponse.json({
    data: sequences.map((sequence) => {
      const counted = countBySequence.get(sequence.id);
      return {
        ...sequence,
        enrolledCount: counted?.count ?? 0,
        finishedCount: counted?.finished ?? 0,
        stoppedCount: counted?.stopped ?? 0,
      };
    }),
  });
}

// POST /api/sequences - create a sequence.
export async function POST(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const input = parseSequenceInput(await readJson(request));
    const repository = getRepository();
    const limit = await getEntitlementService().assertEntitled(session.workspaceId, "sequences", 0);
    if (input.sourceAutomationId) {
      const source = await repository.getAutomation(session.workspaceId, input.sourceAutomationId);
      if (!source) return NextResponse.json({ error: "Source automation not found" }, { status: 400 });
    }
    const record = await repository.createSequence(session.workspaceId, input, { limit });
    return NextResponse.json({ data: record }, { status: 201 });
  } catch (error) {
    const entitlementResponse = entitlementErrorResponse(error);
    if (entitlementResponse) return entitlementResponse;
    return NextResponse.json({ error: toReadableValidationError(error, "Invalid sequence") }, { status: 400 });
  }
}
