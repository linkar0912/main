import { NextResponse } from "next/server";
import { z } from "zod";
import { requireManager } from "@/src/lib/auth/require-role";
import { previewBroadcast } from "@/src/lib/automation/broadcast-start";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { getRepository } from "@/src/lib/repository-provider";
import { toReadableValidationError } from "@/src/lib/validation-error";

export const runtime = "nodejs";

const querySchema = z.object({
  segment: z.enum(["all_contacts", "captured_email"]),
  startAt: z.string().datetime({ offset: true }).optional(),
});

/**
 * GET /api/broadcasts/audience?segment=&startAt= - what a broadcast would do,
 * shown before the customer confirms it: how many people, from which Instagram
 * accounts, how many messages that leaves, and who would run out of time.
 * Changes nothing.
 */
export async function GET(request: Request) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { workspaceId } = guard.session;
  const search = new URL(request.url).searchParams;
  let query: z.infer<typeof querySchema>;
  try {
    query = querySchema.parse({ segment: search.get("segment"), startAt: search.get("startAt") ?? undefined });
  } catch (error) {
    return NextResponse.json({ error: toReadableValidationError(error, "Invalid broadcast") }, { status: 400 });
  }
  const { monthlyBroadcastLimit } = await getEntitlementService().getEffectiveEntitlements(workspaceId);
  const preview = await previewBroadcast(getRepository(), workspaceId, {
    segment: query.segment,
    startAt: query.startAt ? new Date(query.startAt) : null,
    broadcastsLimit: monthlyBroadcastLimit,
  });
  return NextResponse.json({ data: preview });
}
