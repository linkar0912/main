import { NextResponse } from "next/server";
import { retryCampaignParticipant } from "@/src/lib/automation/campaign-retry";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getServerEnv } from "@/src/lib/env";
import { MetaClient } from "@/src/lib/meta/client";
import { getRepository } from "@/src/lib/repository-provider";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/automations/:id/activity/retry  { participantId }
// Sends a failed person's step again, here and now, and answers with what
// really happened: { outcome, message } (see RetryResult). "refused" means
// nothing was tried: the message may have arrived, their 24 hours are over, or
// the automation is off.
export async function POST(request: Request, context: RouteContext) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: automationId } = await context.params;
  const body = (await readJson(request).catch(() => null) ?? {}) as { participantId?: unknown };
  if (typeof body.participantId !== "string") {
    return NextResponse.json({ error: "participantId is required" }, { status: 400 });
  }

  const repository = getRepository();
  const automation = await repository.getAutomation(session.workspaceId, automationId);
  if (!automation) return NextResponse.json({ error: "Automation not found" }, { status: 404 });

  const participant = await repository.getParticipantById(body.participantId);
  if (!participant || participant.workspaceId !== session.workspaceId || participant.automationId !== automationId) {
    return NextResponse.json({ error: "Participant not found" }, { status: 404 });
  }

  const mapping = await repository.findWorkspaceByInstagramAccount(participant.instagramAccountId);
  if (!mapping || mapping.workspaceId !== session.workspaceId) {
    return NextResponse.json({ error: "Reconnect this Instagram account in Settings, then retry." }, { status: 409 });
  }
  const env = getServerEnv();
  if (!env.metaAppId || !env.metaAppSecret || !env.metaTokenEncryptionKey || !env.followGatedCampaignsEnabled) {
    return NextResponse.json({ error: "Sending messages is not set up on this server." }, { status: 409 });
  }

  const result = await retryCampaignParticipant(participant, automation, mapping, repository, {
    client: new MetaClient({ apiVersion: env.metaApiVersion }),
    tokenEncryptionKey: env.metaTokenEncryptionKey,
    interactionSecret: env.metaAppSecret,
    dispatchLeaseMs: env.dispatchLeaseMs,
  });
  return NextResponse.json({ data: result });
}
