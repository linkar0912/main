import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getRepository } from "@/src/lib/repository-provider";

export const runtime = "nodejs";

// GET /api/insights/ab-tests?automationId=<id> - how the versions of one
// campaign's messages do ("A" is the base text): `data` for the first message,
// `delivery` for the message with the link.
export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const automationId = new URL(request.url).searchParams.get("automationId");
  if (!automationId) {
    return NextResponse.json({ error: "automationId is required" }, { status: 400 });
  }
  const repository = getRepository();
  const automation = await repository.getAutomation(session.workspaceId, automationId);
  if (!automation) return NextResponse.json({ error: "Automation not found" }, { status: 404 });

  const [opening, delivery] = await Promise.all([
    repository.countParticipantsByVariant(session.workspaceId, automationId, "opening"),
    repository.countParticipantsByVariant(session.workspaceId, automationId, "delivery"),
  ]);
  const withRates = (variants: typeof opening) => variants.map((variant) => ({
    ...variant,
    deliveryRate: variant.participants > 0 ? variant.delivered / variant.participants : null,
    clickRate: variant.delivered > 0 ? variant.clicked / variant.delivered : null,
  }));
  return NextResponse.json({ data: withRates(opening), delivery: withRates(delivery) });
}
