import type { BroadcastRecipient } from "../broadcast-store";
import { getEntitlementService } from "../entitlements/service";
import { logger } from "../logger";
import { isQuietNow, isWithinMessagingWindow, msUntilQuietEnd } from "../messaging-window";
import { enqueueBroadcastSends, type BroadcastEnqueueResult, type BroadcastSendJob } from "../queue";
import type { AutomationRepository, BroadcastRecord, BroadcastSegment, MessagingWindow } from "../repository";
import { isOverdue, planBroadcastSends } from "./broadcast-plan";
import { deliveryKeys } from "./outbound-delivery";
import { bulkSendIntervalMs } from "./send-rate-limiter";

/** The most people one broadcast messages. One statement stores them all, and Prisma 7 needs about 10 KB of memory for each. */
export const MAX_BROADCAST_PEOPLE = 500;
/** A start this close is not worth saving for later. */
const START_NOW_WITHIN_MS = 60_000;
/** Sending has to be off this long, quiet hours aside, before a due broadcast is given up. */
const TOO_LATE_AFTER_MS = 3 * 60 * 60 * 1_000;
/** How long the request that starts a broadcast gets to queue it before the worker looks. */
const QUEUEING_GRACE_MS = 2 * 60 * 1_000;
const CANCELLED_LOOKBACK_MS = 24 * 60 * 60 * 1_000;
/** Everyone's 24 hours are over by then: whoever is still waiting has no job left to wait for. */
const UNFINISHED_AFTER_MS = 25 * 60 * 60 * 1_000;
const BATCH_SIZE = 50;

/** WorkspaceUsagePeriod.periodStart for the current UTC month. */
export function currentPeriodStart(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/** When a broadcast asked for `asked` (or now) really starts: quiet hours move it to their end. */
export function broadcastStartTime(asked: Date | null, quietHours: MessagingWindow | null, now: Date) {
  const wanted = asked && asked > now ? asked : now;
  const startsAt = new Date(wanted.getTime() + (quietHours ? msUntilQuietEnd(wanted, quietHours) : 0));
  return { startsAt, startsLater: startsAt.getTime() - now.getTime() > START_NOW_WITHIN_MS };
}

async function messagesLeft(repository: AutomationRepository, workspaceId: string, at: Date) {
  const [limit, usage] = await Promise.all([
    getEntitlementService().getMonthlyDeliveryLimit(workspaceId),
    repository.getWorkspaceUsage(workspaceId, currentPeriodStart(at)),
  ]);
  return { limit, left: limit === null ? null : Math.max(0, limit - usage.deliveriesReserved) };
}

/**
 * Who a broadcast goes to if it starts now: at most MAX_BROADCAST_PEOPLE of
 * the people it can reach, and never more than the messages left in the month
 * of `startsAt` (the others would only be refused one by one).
 */
export async function chooseBroadcastPeople(
  repository: AutomationRepository,
  workspaceId: string,
  segment: BroadcastSegment,
  startsAt = new Date(),
): Promise<{ recipients: BroadcastRecipient[]; eligible: number; messages: { limit: number | null; left: number | null } }> {
  const [{ recipients, totalEligible }, messages] = await Promise.all([
    repository.listBroadcastRecipients(workspaceId, segment, MAX_BROADCAST_PEOPLE),
    messagesLeft(repository, workspaceId, startsAt),
  ]);
  // Soonest-expiring first, so the most recently active are at the end.
  const affordable = messages.left === null || messages.left >= recipients.length
    ? recipients
    : messages.left === 0 ? [] : recipients.slice(-messages.left);
  return { recipients: affordable, eligible: totalEligible, messages };
}

export function broadcastDeliveries(
  broadcast: Pick<BroadcastRecord, "id" | "workspaceId" | "text">,
  recipients: readonly BroadcastRecipient[],
) {
  return recipients.map((recipient) => ({
    deliveryKey: deliveryKeys.broadcastRecipient(broadcast.id, recipient.instagramAccountId, recipient.igScopedUserId),
    workspaceId: broadcast.workspaceId,
    broadcastId: broadcast.id,
    instagramAccountId: recipient.instagramAccountId,
    recipientId: recipient.igScopedUserId,
    kind: "BROADCAST_RECIPIENT" as const,
    payload: { type: "text", text: broadcast.text },
  }));
}

/** Queues one message per person, paced and around quiet hours. Queueing the same person again changes nothing. */
export async function queueBroadcastPeople(
  broadcast: Pick<BroadcastRecord, "id" | "workspaceId">,
  recipients: readonly BroadcastRecipient[],
  options: { quietHours: MessagingWindow | null; startAt: Date; now?: Date },
): Promise<BroadcastEnqueueResult> {
  const nowMs = (options.now ?? new Date()).getTime();
  const plan = planBroadcastSends(recipients, {
    startAtMs: options.startAt.getTime(),
    intervalMs: bulkSendIntervalMs(),
    quietHours: options.quietHours,
  });
  const jobs: BroadcastSendJob[] = recipients.map((recipient) => ({
    deliveryKey: deliveryKeys.broadcastRecipient(broadcast.id, recipient.instagramAccountId, recipient.igScopedUserId),
    broadcastId: broadcast.id,
    workspaceId: broadcast.workspaceId,
    igAccountId: recipient.instagramAccountId,
    igScopedUserId: recipient.igScopedUserId,
  }));
  return enqueueBroadcastSends(jobs, plan.sendAtMs.map((sendAtMs) => Math.max(0, sendAtMs - nowMs)));
}

type StartOutcome = "started" | "waiting" | "nobody" | "closed" | "taken";

async function closeBroadcast(
  repository: AutomationRepository,
  broadcast: BroadcastRecord,
  reason: NonNullable<BroadcastRecord["closedReason"]>,
): Promise<StartOutcome> {
  const closed = await repository.cancelBroadcast(broadcast.workspaceId, broadcast.id, reason);
  if (closed.status !== "cancelled") return "taken";
  await repository.reconcileBroadcastCounters(broadcast.workspaceId, broadcast.id);
  await repository.releaseUnsentBroadcasts({ workspaceId: broadcast.workspaceId, id: broadcast.id });
  logger.warn("Broadcast closed without starting", { broadcastId: broadcast.id, reason });
  return "closed";
}

/** The people of a started broadcast who are still waiting, soonest-expiring first. */
async function waitingPeople(repository: AutomationRepository, broadcast: BroadcastRecord) {
  const deliveries = await repository.listBroadcastDeliveries(broadcast.workspaceId, broadcast.id);
  const { recipients } = await repository.listBroadcastRecipients(broadcast.workspaceId, broadcast.segment, MAX_BROADCAST_PEOPLE);
  const wroteAt = new Map(recipients.map((person) => [`${person.instagramAccountId}:${person.igScopedUserId}`, person.lastInboundAt]));
  const waiting: BroadcastRecipient[] = deliveries
    .filter((delivery) => delivery.state === "PENDING")
    .map(({ instagramAccountId, igScopedUserId }) => ({
      instagramAccountId,
      igScopedUserId,
      lastInboundAt: wroteAt.get(`${instagramAccountId}:${igScopedUserId}`),
    }))
    .sort((a, b) => (a.lastInboundAt ?? "9").localeCompare(b.lastInboundAt ?? "9"));
  return { stored: deliveries.length, waiting };
}

async function startOne(repository: AutomationRepository, broadcast: BroadcastRecord, now: Date): Promise<StartOutcome> {
  const { workspaceId, id } = broadcast;
  if (broadcast.queuedAt) return closeBroadcast(repository, broadcast, "missed_start");
  const quietHours = await repository.getMessagingWindow(workspaceId);
  if (quietHours && isQuietNow(now, quietHours)) return "waiting";
  if (isOverdue(Date.parse(broadcast.startsAt ?? broadcast.createdAt), now.getTime(), TOO_LATE_AFTER_MS, quietHours)) {
    return closeBroadcast(repository, broadcast, "missed_start");
  }

  let people: BroadcastRecipient[];
  if (broadcast.status === "PENDING") {
    const { recipients, eligible, messages } = await chooseBroadcastPeople(repository, workspaceId, broadcast.segment, now);
    if (eligible > 0 && messages.left === 0) return closeBroadcast(repository, broadcast, "no_messages_left");
    const started = await repository.startBroadcast(workspaceId, id, broadcastDeliveries(broadcast, recipients));
    if (!started) return "taken";
    if (recipients.length === 0) {
      await repository.releaseUnsentBroadcasts({ workspaceId, id });
      return "nobody";
    }
    people = recipients;
  } else {
    // Started, but not everyone reached the queue: it was off, or the process
    // that started it stopped halfway.
    const { stored, waiting } = await waitingPeople(repository, broadcast);
    if (stored === 0) return closeBroadcast(repository, broadcast, "missed_start");
    if (waiting.length === 0) {
      await repository.reconcileBroadcastCounters(workspaceId, id);
      await repository.markBroadcastQueued(workspaceId, id);
      return "started";
    }
    people = waiting;
  }

  const { rejected } = await queueBroadcastPeople(broadcast, people, { quietHours, startAt: now, now });
  if (rejected.length > 0) {
    logger.warn("Broadcast could not be queued for everyone yet; trying again", { broadcastId: id, people: rejected.length });
    return "waiting";
  }
  await repository.markBroadcastQueued(workspaceId, id);
  return "started";
}

/**
 * Starts every broadcast that is due and gives the month's broadcast back for
 * cancelled ones that sent nothing. One broadcast that fails does not stop
 * the others; it is tried again on the next round.
 */
export async function startDueBroadcasts(repository: AutomationRepository, now = new Date()) {
  const totals = { started: 0, waiting: 0, nobody: 0, closed: 0, taken: 0, failed: 0, givenBack: 0 };
  const due = await repository.listBroadcastsToStart({
    dueBefore: now.toISOString(),
    unqueuedBefore: new Date(now.getTime() - QUEUEING_GRACE_MS).toISOString(),
    unfinishedBefore: new Date(now.getTime() - UNFINISHED_AFTER_MS).toISOString(),
    limit: BATCH_SIZE,
  });
  for (const broadcast of due) {
    try {
      totals[await startOne(repository, broadcast, now)] += 1;
    } catch (error) {
      totals.failed += 1;
      logger.error("Broadcast could not be started", {
        broadcastId: broadcast.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  totals.givenBack = await repository.releaseUnsentBroadcasts({
    cancelledSince: new Date(now.getTime() - CANCELLED_LOOKBACK_MS).toISOString(),
  });
  return totals;
}

export type BroadcastPreview = {
  /** It waits for the time asked for, or for quiet hours to end. The people are chosen then. */
  startsLater: boolean;
  startsAt: string;
  /** People in the group who can be messaged right now. */
  people: number;
  /** The most one broadcast messages. */
  maximum: number;
  /** How many of them it would message. */
  willMessage: number;
  /** The same people by the Instagram account they wrote to and hear from, the most first. */
  accounts: { instagramAccountId: string; people: number }[];
  /** Chosen, but their 24 hours end before their turn. */
  outOfTime: number;
  endsAt: string;
  /** Quiet hours begin before everyone has had their turn. */
  heldByQuietHours: boolean;
  /** Null: the plan has no monthly limit. */
  messagesLeft: number | null;
  messagesLimit: number | null;
  broadcastsLeft: number | null;
  broadcastsLimit: number | null;
};

/** What the customer is told before confirming. For a later start it is an estimate from today's people. */
export async function previewBroadcast(
  repository: AutomationRepository,
  workspaceId: string,
  input: { segment: BroadcastSegment; startAt: Date | null; broadcastsLimit: number | null },
  now = new Date(),
): Promise<BroadcastPreview> {
  const quietHours = await repository.getMessagingWindow(workspaceId);
  const { startsAt, startsLater } = broadcastStartTime(input.startAt, quietHours, now);
  // Messages count in the month they go out in, so a start next month is
  // measured against next month's.
  const { recipients, eligible, messages } = await chooseBroadcastPeople(repository, workspaceId, input.segment, startsAt);
  const waitMs = startsAt.getTime() - now.getTime();
  // The people who will be there then are not known; assume they are as many
  // and as recent as today's.
  const people = startsLater
    ? recipients.map((person) => ({
      ...person,
      lastInboundAt: person.lastInboundAt && new Date(Date.parse(person.lastInboundAt) + waitMs).toISOString(),
    }))
    : recipients;
  const plan = planBroadcastSends(people, { startAtMs: startsAt.getTime(), intervalMs: bulkSendIntervalMs(), quietHours });
  const perAccount = new Map<string, number>();
  people.forEach(({ instagramAccountId, lastInboundAt }, index) => {
    if (lastInboundAt && !isWithinMessagingWindow(lastInboundAt, plan.sendAtMs[index])) return;
    perAccount.set(instagramAccountId, (perAccount.get(instagramAccountId) ?? 0) + 1);
  });
  // The broadcast itself counts in the month it is saved in.
  const usage = await repository.getWorkspaceUsage(workspaceId, currentPeriodStart(now));
  return {
    startsLater,
    startsAt: startsAt.toISOString(),
    people: eligible,
    maximum: MAX_BROADCAST_PEOPLE,
    willMessage: recipients.length - plan.outOfTime,
    accounts: [...perAccount]
      .map(([instagramAccountId, count]) => ({ instagramAccountId, people: count }))
      .sort((a, b) => b.people - a.people || a.instagramAccountId.localeCompare(b.instagramAccountId)),
    outOfTime: plan.outOfTime,
    endsAt: new Date(plan.endsAtMs).toISOString(),
    heldByQuietHours: plan.heldByQuietHours,
    messagesLeft: messages.left,
    messagesLimit: messages.limit,
    broadcastsLeft: input.broadcastsLimit === null ? null : Math.max(0, input.broadcastsLimit - usage.broadcastsCreated),
    broadcastsLimit: input.broadcastsLimit,
  };
}
