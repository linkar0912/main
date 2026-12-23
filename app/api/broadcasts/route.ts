import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { getRepository } from "@/src/lib/repository-provider";
import { getValidatedSession } from "@/src/lib/auth/session";
import { requireManager } from "@/src/lib/auth/require-role";
import { isQueueConfigured } from "@/src/lib/queue";
import { z } from "zod";
import { fullBroadcastText } from "@/src/lib/automation/broadcast-opt-out";
import {
  broadcastDeliveries,
  broadcastStartTime,
  chooseBroadcastPeople,
  currentPeriodStart,
  MAX_BROADCAST_PEOPLE,
  queueBroadcastPeople,
} from "@/src/lib/automation/broadcast-start";
import { tooLong } from "@/src/lib/meta/message-limits";
import { createId } from "@/src/lib/id";
import { EntitlementError, getEntitlementService } from "@/src/lib/entitlements/service";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { toReadableValidationError } from "@/src/lib/validation-error";
import { logger } from "@/src/lib/logger";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

// Same shape the inbox reply route accepts; a malformed key is ignored, as there.
const IDEMPOTENCY_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;

function readIdempotencyKey(request: Request): string | null {
  const raw = request.headers.get("idempotency-key")?.trim();
  return raw && IDEMPOTENCY_KEY_PATTERN.test(raw) ? raw : null;
}

/**
 * The broadcast id a retried send resolves to: a UUID-shaped sha256 of the
 * workspace and the client's key, so the same key in the same workspace
 * always names the same broadcast and two workspaces never collide.
 */
function idempotentBroadcastId(workspaceId: string, key: string): string {
  const hex = createHash("sha256").update(`${workspaceId}:${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `broadcast_${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "P2002" || code === "23505";
}

const broadcastSchema = z.object({
  name: z.string().trim().min(1).max(120),
  text: z.string().trim().min(1).superRefine((text, context) => {
    const message = tooLong(fullBroadcastText(text));
    if (message) context.addIssue({ code: "custom", message });
  }),
  // inactive_7d / inactive_30d are intentionally NOT creatable: they select
  // contacts whose last inbound message is 7+ or 30+ days old, which is exactly
  // the set Meta's 24-hour messaging window forbids DMing. Every recipient would
  // be skipped as WINDOW_CLOSED, so the segment could only ever send zero
  // messages while looking like a working feature. Historical rows keep their
  // stored value for display.
  segment: z.enum(["all_contacts", "captured_email"]),
  // Optional ISO timestamp. When in the future, the broadcast is only saved:
  // the worker chooses its people and starts it then (quiet hours still apply).
  scheduleStart: z.string().datetime({ offset: true }).optional(),
});

const LIST_SIZE = 20;
const LIST_MOST = 1_000;

// GET /api/broadcasts - blasts with progress, newest first. `limit` asks for
// more than the newest 20; `hasMore` says there are older ones.
export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const asked = Math.trunc(Number(new URL(request.url).searchParams.get("limit"))) || LIST_SIZE;
  const limit = Math.min(LIST_MOST, Math.max(LIST_SIZE, asked));
  const broadcasts = await getRepository().listBroadcasts(session.workspaceId, limit + 1);
  return NextResponse.json({ data: broadcasts.slice(0, limit), hasMore: broadcasts.length > limit });
}

// POST /api/broadcasts - start a DM blast now, or save it for a later start.
export async function POST(request: Request) {
  // A blast DMs a whole segment from the workspace's account: manager-only.
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { session } = guard;

  let input: z.infer<typeof broadcastSchema>;
  try {
    input = broadcastSchema.parse(await readJson(request));
  } catch (error) {
    return NextResponse.json({ error: toReadableValidationError(error, "Invalid broadcast") }, { status: 400 });
  }

  const repository = getRepository();
  // A retry of a send whose answer was lost (or came back as a partial 502)
  // carries the same key. It gets the broadcast the first attempt made, and
  // nothing is reserved, created or queued a second time. If the first attempt
  // died before everything was queued (a restart mid-deploy), the worker
  // finishes or closes that broadcast within minutes (see broadcast-start.ts).
  const idempotencyKey = readIdempotencyKey(request);
  const broadcastId = idempotencyKey ? idempotentBroadcastId(session.workspaceId, idempotencyKey) : undefined;
  if (broadcastId) {
    const existing = await repository.getBroadcast(session.workspaceId, broadcastId);
    if (existing) return NextResponse.json({ data: existing, replayed: true }, { status: 200 });
  }

  let monthlyLimit: number | null;
  try {
    const entitlements = getEntitlementService();
    // Feature flag (and a zero limit) first; the monthly count itself is
    // enforced below by the atomic reservation, not by counting rows.
    await entitlements.assertEntitled(session.workspaceId, "broadcasts", 0);
    monthlyLimit = (await entitlements.getEffectiveEntitlements(session.workspaceId)).monthlyBroadcastLimit;
  } catch (error) {
    return entitlementErrorResponse(error)
      ?? NextResponse.json({ error: "entitlement_check_failed" }, { status: 500 });
  }
  // A broadcast that waits, for the time asked for or for quiet hours to end,
  // chooses its people when it starts. Choosing them now would keep people
  // whose 24 hours are over by then and miss everyone who writes meanwhile.
  const quietHours = await repository.getMessagingWindow(session.workspaceId).catch(() => null);
  const { startsAt, startsLater } = broadcastStartTime(
    input.scheduleStart ? new Date(input.scheduleStart) : null,
    quietHours,
    new Date(),
  );
  const { recipients, eligible, messages } = startsLater
    ? { recipients: [], eligible: 0, messages: { left: null } }
    : await chooseBroadcastPeople(repository, session.workspaceId, input.segment, startsAt);
  // People outside the 24-hour window are not counted at all; this reports
  // the per-broadcast cap so the UI can say who was left out.
  const audience = startsLater ? undefined : {
    eligible,
    queued: recipients.length,
    truncated: eligible > recipients.length,
    outOfMessages: messages.left !== null && messages.left < Math.min(eligible, MAX_BROADCAST_PEOPLE),
  };
  if (eligible > 0 && messages.left === 0) {
    return NextResponse.json(
      { error: "You have no messages left this month, so nobody was messaged.", queued: 0 },
      { status: 409 },
    );
  }

  // Delivery needs the queue. Checked before the broadcast row is created, because a
  // row created here with total > 0 can never reach COMPLETED without workers and
  // would sit in the UI as permanently in-progress.
  if ((startsLater || recipients.length > 0) && !isQueueConfigured()) {
    return NextResponse.json(
      { error: "Broadcasting requires the queue (REDIS_URL) to be configured." },
      { status: 503 },
    );
  }

  // A broadcast to nobody takes none of the month's broadcasts.
  const countsTowardMonth = startsLater || recipients.length > 0;
  // Check-and-count in one statement: two concurrent creates can no longer
  // both read "limit - 1 used" and both go out.
  const periodStart = currentPeriodStart();
  const reservation = countsTowardMonth
    ? await repository.reserveMonthlyBroadcast(session.workspaceId, periodStart, monthlyLimit)
    : { reserved: true, used: 0 };
  if (!reservation.reserved) {
    // A same-key attempt running alongside this one may have taken the last
    // slot with this very broadcast; that is a replay, not a limit.
    if (broadcastId) {
      const existing = await repository.getBroadcast(session.workspaceId, broadcastId);
      if (existing) return NextResponse.json({ data: existing, replayed: true }, { status: 200 });
    }
    return entitlementErrorResponse(new EntitlementError(
      "limit_reached",
      "broadcasts",
      reservation.used,
      monthlyLimit ?? undefined,
    ))!;
  }

  let broadcast;
  try {
    broadcast = await repository.createBroadcast(session.workspaceId, {
      ...(broadcastId ? { id: broadcastId } : {}),
      name: input.name,
      text: input.text,
      segment: input.segment,
      total: recipients.length,
      startsAt: startsAt.toISOString(),
      ...(startsLater ? { status: "PENDING" as const } : {}),
      ...(countsTowardMonth ? {} : { countsTowardMonth }),
    });
  } catch (error) {
    if (countsTowardMonth) await repository.releaseMonthlyBroadcast(session.workspaceId, periodStart).catch(() => undefined);
    // Two attempts with the same key both got past the lookup: the other one
    // created the broadcast and is the one that queues it. Delivery keys and
    // job ids come from broadcast.id, so even an overlap cannot send twice.
    if (broadcastId && isUniqueViolation(error)) {
      const existing = await repository.getBroadcast(session.workspaceId, broadcastId);
      if (existing) return NextResponse.json({ data: existing, replayed: true }, { status: 200 });
    }
    throw error;
  }

  if (startsLater) return NextResponse.json({ data: broadcast }, { status: 201 });
  if (recipients.length === 0) {
    return NextResponse.json({ data: broadcast, audience }, { status: 201 });
  }

  // One batched insert and one read for up to 500 people; one statement per
  // person fired about 500 at once and starved the shared database pool.
  const deliveries = broadcastDeliveries(broadcast, recipients);
  try {
    await repository.ensureOutboundDeliveries(deliveries);
  } catch (error) {
    // Nothing is queued yet. Close the broadcast (and any delivery rows that
    // were stored) so it never sits in the list as running, and give the
    // month's broadcast back, as when the row itself could not be created.
    const closed = await repository.cancelBroadcast(session.workspaceId, broadcast.id).catch(() => null);
    // Count the cancelled deliveries as skipped, so a same-key retry whose
    // answer this was replays a broadcast that reached nobody. Only after a
    // close that worked: on a running row with no deliveries stored, the
    // recount would mark it finished with nobody to send to.
    if (closed?.status === "cancelled") {
      await repository.reconcileBroadcastCounters(session.workspaceId, broadcast.id).catch(() => undefined);
    }
    await repository.releaseUnsentBroadcasts({ workspaceId: session.workspaceId, id: broadcast.id }).catch(() => undefined);
    logger.error("Broadcast deliveries could not be stored", {
      workspaceId: session.workspaceId,
      broadcastId: broadcast.id,
      error: error instanceof Error ? error.message : String(error),
    });
    // queued: 0 tells the screen nobody can get this broadcast, so its next
    // try starts a fresh one instead of replaying this closed one.
    return NextResponse.json(
      { error: "Could not start this broadcast, so nobody was messaged. Try again in a moment.", queued: 0 },
      { status: 500 },
    );
  }

  const enqueueResult = await queueBroadcastPeople(broadcast, recipients, { quietHours, startAt: startsAt });
  if (enqueueResult.rejected.length > 0 && enqueueResult.accepted.length === 0) {
    // Nothing was queued (usually the queue did not answer), so nobody can
    // get this broadcast and a new try cannot message anyone twice. Close it
    // and give the month's broadcast back. Marking everyone failed instead
    // would leave a finished broadcast that a same-key retry replays as sent.
    const closed = await repository.cancelBroadcast(session.workspaceId, broadcast.id).catch(() => null);
    if (closed?.status === "cancelled") {
      // As above: a same-key retry then replays a broadcast that reached nobody.
      await repository.reconcileBroadcastCounters(session.workspaceId, broadcast.id).catch(() => undefined);
      const reconciled = await repository.getBroadcast(session.workspaceId, broadcast.id).catch(() => null);
      await repository.releaseUnsentBroadcasts({ workspaceId: session.workspaceId, id: broadcast.id }).catch(() => undefined);
      logger.warn("Broadcast could not be queued for anyone", {
        workspaceId: session.workspaceId,
        broadcastId: broadcast.id,
        people: recipients.length,
      });
      return NextResponse.json(
        { error: "The send queue did not answer, so nobody was messaged. Try again in a minute.", data: reconciled ?? closed.broadcast, queued: 0 },
        { status: 503 },
      );
    }
    // Could not close it: fall through and record everyone as failed.
  }
  if (enqueueResult.rejected.length > 0) {
    const deliveryKeyByRecipient = new Map(deliveries.map((delivery) => [
      `${delivery.instagramAccountId}:${delivery.recipientId}`,
      delivery.deliveryKey,
    ]));
    for (const recipient of enqueueResult.rejected) {
      const deliveryKey = deliveryKeyByRecipient.get(
        `${recipient.igAccountId}:${recipient.igScopedUserId}`,
      );
      if (!deliveryKey) continue;
      const owner = createId("broadcast_enqueue_failure");
      const claim = await repository.claimOutboundDelivery(
        deliveryKey,
        owner,
        new Date(Date.now() + 30_000).toISOString(),
      );
      if (claim.claimed) {
        await repository.failOutboundDelivery(
          deliveryKey,
          owner,
          "Broadcast recipient could not be queued",
          false,
          "PROVIDER_REJECTED",
        );
      }
    }
    await repository.reconcileBroadcastCounters(session.workspaceId, broadcast.id);
    await repository.markBroadcastQueued(session.workspaceId, broadcast.id);
    return NextResponse.json(
      { error: "Some people could not be queued. Delivery is partial - check the queue.", data: broadcast, audience },
      { status: 502 },
    );
  }

  // Not worth failing a send that is on its way: without this mark the worker
  // queues the same people again, which changes nothing.
  await repository.markBroadcastQueued(session.workspaceId, broadcast.id).catch(() => undefined);
  return NextResponse.json({ data: broadcast, audience }, { status: 201 });
}
