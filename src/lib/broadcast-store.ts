import { Prisma, type PrismaClient } from "@prisma/client";
import { createId } from "./id";
import type {
  BroadcastRecord,
  EnsureOutboundDeliveryInput,
  OutboundDeliveryRecord,
  OutboundDeliveryState,
} from "./repository";

/** Someone a broadcast can go to. Their 24 hours run from `lastInboundAt`. */
export type BroadcastRecipient = {
  igScopedUserId: string;
  instagramAccountId: string;
  lastInboundAt?: string;
};

/**
 * Why Linkar closed a broadcast that nobody cancelled.
 * - `missed_start`: sending was off for hours when it was due. Going out that
 *   late would message people with something that may no longer be true.
 * - `no_messages_left`: the plan's messages for the month were used up.
 */
export type BroadcastClosedReason = "missed_start" | "no_messages_left";

export type BroadcastDeliveryState = BroadcastRecipient & {
  deliveryKey: string;
  state: OutboundDeliveryState;
};

/** What starting a broadcast needs from the store, in both stores alike. */
export interface BroadcastStartStore {
  /**
   * Broadcasts the worker has to act on, oldest first: scheduled ones that
   * are due, and started ones whose messages had not all reached the queue by
   * `unqueuedBefore` (the queue was off, or the process stopped halfway).
   * Only for active workspaces. Broadcasts without `startsAt` are never
   * listed: their messages are already in the queue.
   */
  listBroadcastsToStart(input: { dueBefore: string; unqueuedBefore: string; unfinishedBefore: string; limit: number }): Promise<BroadcastRecord[]>;
  /**
   * PENDING -> RUNNING together with one delivery per person, or COMPLETED
   * when there is nobody. All or nothing and only once: null means it was
   * cancelled, or started elsewhere, a moment earlier.
   */
  startBroadcast(workspaceId: string, id: string, deliveries: EnsureOutboundDeliveryInput[]): Promise<BroadcastRecord | null>;
  /** The people of a started broadcast and how far each message got. */
  listBroadcastDeliveries(workspaceId: string, id: string): Promise<BroadcastDeliveryState[]>;
  markBroadcastQueued(workspaceId: string, id: string): Promise<void>;
  /**
   * Gives the month's broadcast back for finished or cancelled broadcasts
   * that sent nothing. A message whose outcome is unknown counts as sent. Each
   * broadcast gives back once, however often this is called. Returns how many
   * were given back.
   */
  releaseUnsentBroadcasts(scope: { workspaceId: string; id: string } | { cancelledSince: string }): Promise<number>;
}

/** States in which a message went out, is going out, or may have gone out. */
const MAY_HAVE_BEEN_SENT: readonly OutboundDeliveryState[] = ["SENT", "CLAIMED", "UNKNOWN"];

type BroadcastClient = Pick<PrismaClient, "broadcast" | "outboundDelivery" | "$transaction" | "$queryRaw">;

export function createPrismaBroadcastStartStore(
  client: BroadcastClient,
  mapRow: (row: Prisma.BroadcastGetPayload<object>) => BroadcastRecord,
): BroadcastStartStore {
  return {
    async listBroadcastsToStart({ dueBefore, unqueuedBefore, unfinishedBefore, limit }) {
      const rows = await client.broadcast.findMany({
        where: {
          workspace: { status: "ACTIVE" },
          OR: [
            { status: "PENDING", startsAt: { lte: new Date(dueBefore) } },
            { status: "RUNNING", queuedAt: null, startsAt: { lte: new Date(unqueuedBefore) } },
            { status: "RUNNING", queuedAt: { lte: new Date(unfinishedBefore) }, startsAt: { not: null } },
          ],
        },
        orderBy: [{ startsAt: "asc" }, { id: "asc" }],
        take: limit,
      });
      return rows.map(mapRow);
    },

    async startBroadcast(workspaceId, id, deliveries) {
      return client.$transaction(async (transaction) => {
        const started = await transaction.broadcast.updateMany({
          where: { id, workspaceId, status: "PENDING", startsAt: { not: null } },
          data: deliveries.length > 0
            ? { status: "RUNNING", total: deliveries.length, version: { increment: 1 } }
            : { status: "COMPLETED", total: 0, completedAt: new Date(), version: { increment: 1 } },
        });
        if (started.count === 0) return null;
        if (deliveries.length > 0) {
          await transaction.outboundDelivery.createMany({
            data: deliveries.map((delivery) => ({
              id: createId("delivery"),
              ...delivery,
              payload: delivery.payload as Prisma.InputJsonValue,
            })),
            skipDuplicates: true,
          });
        }
        return mapRow(await transaction.broadcast.findUniqueOrThrow({ where: { id } }));
      });
    },

    async listBroadcastDeliveries(workspaceId, id) {
      const rows = await client.outboundDelivery.findMany({
        where: { workspaceId, broadcastId: id },
        select: { deliveryKey: true, instagramAccountId: true, recipientId: true, state: true },
        orderBy: { deliveryKey: "asc" },
      });
      return rows.flatMap((row) => row.instagramAccountId && row.recipientId ? [{
        deliveryKey: row.deliveryKey,
        instagramAccountId: row.instagramAccountId,
        igScopedUserId: row.recipientId,
        state: row.state as OutboundDeliveryState,
      }] : []);
    },

    async markBroadcastQueued(workspaceId, id) {
      await client.broadcast.updateMany({ where: { id, workspaceId, queuedAt: null }, data: { queuedAt: new Date() } });
    },

    async releaseUnsentBroadcasts(scope) {
      const which = "id" in scope
        ? Prisma.sql`b."id" = ${scope.id} AND b."workspaceId" = ${scope.workspaceId}`
        : Prisma.sql`b."status" = 'CANCELLED' AND b."startsAt" IS NOT NULL AND b."cancelledAt" >= (${scope.cancelledSince}::timestamptz AT TIME ZONE 'UTC')`;
      // One statement: a broadcast is marked as given back and the month's
      // count goes down together, so two callers can never give it back twice.
      const [result] = await client.$queryRaw<Array<{ count: number }>>(Prisma.sql`
        WITH released AS (
          UPDATE "Broadcast" b
          SET "usageReleasedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE ${which}
            AND b."usageReleasedAt" IS NULL
            AND b."status" IN ('CANCELLED', 'COMPLETED')
            AND NOT EXISTS (
              SELECT 1 FROM "OutboundDelivery" d
              WHERE d."broadcastId" = b."id" AND d."state" IN (${Prisma.join([...MAY_HAVE_BEEN_SENT])})
            )
          RETURNING b."workspaceId", DATE_TRUNC('month', b."createdAt")::date AS period
        ), given_back AS (
          UPDATE "WorkspaceUsagePeriod" u
          SET "broadcastsCreated" = GREATEST(0, u."broadcastsCreated" - r.count), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          FROM (SELECT "workspaceId", period, COUNT(*)::int AS count FROM released GROUP BY 1, 2) r
          WHERE u."workspaceId" = r."workspaceId" AND u."periodStart" = r.period
        )
        SELECT COUNT(*)::int AS count FROM released
      `);
      return Number(result?.count ?? 0);
    },
  };
}

/** The memory store's side, working on the same maps as the rest of it. */
export function createMemoryBroadcastStartStore(state: {
  broadcasts: Map<string, BroadcastRecord>;
  outboundDeliveries: Map<string, OutboundDeliveryRecord>;
  monthlyUsage: Map<string, number>;
  isActive: (workspaceId: string) => boolean;
  ensureDelivery: (input: EnsureOutboundDeliveryInput) => OutboundDeliveryRecord;
}): BroadcastStartStore {
  const { broadcasts, outboundDeliveries, monthlyUsage } = state;
  const deliveriesOf = (id: string) => [...outboundDeliveries.values()].filter((delivery) => delivery.broadcastId === id);

  return {
    async listBroadcastsToStart({ dueBefore, unqueuedBefore, unfinishedBefore, limit }) {
      return structuredClone([...broadcasts.values()]
        .filter((broadcast) => {
          if (!broadcast.startsAt || !state.isActive(broadcast.workspaceId)) return false;
          if (broadcast.status === "PENDING") return broadcast.startsAt <= dueBefore;
          return broadcast.status === "RUNNING" && (broadcast.queuedAt ? broadcast.queuedAt <= unfinishedBefore : broadcast.startsAt <= unqueuedBefore);
        })
        .sort((a, b) => a.startsAt!.localeCompare(b.startsAt!) || a.id.localeCompare(b.id))
        .slice(0, limit));
    },

    async startBroadcast(workspaceId, id, deliveries) {
      const broadcast = broadcasts.get(id);
      if (!broadcast || broadcast.workspaceId !== workspaceId || broadcast.status !== "PENDING" || !broadcast.startsAt) return null;
      const started: BroadcastRecord = deliveries.length > 0
        ? { ...broadcast, status: "RUNNING", total: deliveries.length }
        : { ...broadcast, status: "COMPLETED", total: 0, completedAt: new Date().toISOString() };
      broadcasts.set(id, started);
      for (const delivery of deliveries) state.ensureDelivery(delivery);
      return structuredClone(started);
    },

    async listBroadcastDeliveries(workspaceId, id) {
      return deliveriesOf(id)
        .filter((delivery) => delivery.workspaceId === workspaceId)
        .sort((a, b) => a.deliveryKey.localeCompare(b.deliveryKey))
        .flatMap((delivery) => delivery.instagramAccountId && delivery.recipientId ? [{
          deliveryKey: delivery.deliveryKey,
          instagramAccountId: delivery.instagramAccountId,
          igScopedUserId: delivery.recipientId,
          state: delivery.state,
        }] : []);
    },

    async markBroadcastQueued(workspaceId, id) {
      const broadcast = broadcasts.get(id);
      if (!broadcast || broadcast.workspaceId !== workspaceId || broadcast.queuedAt) return;
      broadcasts.set(id, { ...broadcast, queuedAt: new Date().toISOString() });
    },

    async releaseUnsentBroadcasts(scope) {
      let count = 0;
      for (const broadcast of [...broadcasts.values()]) {
        const wanted = "id" in scope
          ? broadcast.id === scope.id && broadcast.workspaceId === scope.workspaceId
          : broadcast.status === "CANCELLED" && Boolean(broadcast.startsAt) && (broadcast.cancelledAt ?? "") >= scope.cancelledSince;
        if (!wanted || broadcast.usageReleasedAt) continue;
        if (broadcast.status !== "CANCELLED" && broadcast.status !== "COMPLETED") continue;
        if (deliveriesOf(broadcast.id).some((delivery) => MAY_HAVE_BEEN_SENT.includes(delivery.state))) continue;
        broadcasts.set(broadcast.id, { ...broadcast, usageReleasedAt: new Date().toISOString() });
        const period = `${broadcast.workspaceId}:${broadcast.createdAt.slice(0, 7)}-01`;
        const used = monthlyUsage.get(period) ?? 0;
        if (used > 0) monthlyUsage.set(period, used - 1);
        count += 1;
      }
      return count;
    },
  };
}
