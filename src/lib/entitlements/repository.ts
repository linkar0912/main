import { Prisma, type PrismaClient } from "@prisma/client";

import { prisma } from "@/src/lib/prisma";
import { bestOfPlans } from "./effective";
import type { EntitlementOverrides, PlanEntitlements } from "./types";

export { higherPlan } from "./effective";

export type WorkspaceEntitlementConfig = {
  /** The best of what the workspace pays for, was given by the owner, and has from an invite code. */
  plan: PlanEntitlements;
  overrides: unknown;
  /** Which `overrides` are extras; null or missing means they replace the plan's values. */
  overrideFloors?: unknown;
};

export type MonthlyReservationResult = { reserved: boolean; used: number; limit: number | null };

export interface EntitlementRepository {
  getWorkspaceEntitlement(workspaceId: string): Promise<WorkspaceEntitlementConfig | null>;
  reserveMonthlyDelivery(input: {
    workspaceId: string;
    periodStart: string;
    deliveryKey: string;
    limit: number | null;
  }): Promise<MonthlyReservationResult>;
  releaseMonthlyDelivery(deliveryKey: string): Promise<boolean>;
}

function mapPlan(plan: {
  key: string;
  name: string;
  memberLimit: number | null;
  automationLimit: number | null;
  instagramConnectionLimit: number | null;
  facebookConnectionLimit: number | null;
  sequenceLimit: number | null;
  monthlyBroadcastLimit: number | null;
  monthlyDeliveryLimit: number | null;
  sequencesEnabled: boolean;
  broadcastsEnabled: boolean;
  trackedLinksEnabled: boolean;
  teamEnabled: boolean;
  facebookEnabled: boolean;
  exportsEnabled: boolean;
  linkarLineEnabled: boolean;
}): PlanEntitlements {
  return plan;
}

class MonthlyLimitReached extends Error {}

/** What a workspace may use at a given moment. Also runs inside a transaction that changes it. */
export async function readWorkspaceEntitlement(
  client: Pick<PrismaClient, "workspaceEntitlement" | "premiumInviteRedemption">,
  workspaceId: string,
  at: Date,
): Promise<WorkspaceEntitlementConfig | null> {
  const [entitlement, premium] = await Promise.all([
    client.workspaceEntitlement.findUnique({
      where: { workspaceId },
      select: { overrides: true, overrideFloors: true, plan: true, grantPlan: true },
    }),
    client.premiumInviteRedemption.findFirst({
      where: { workspaceId, startsAt: { lte: at }, expiresAt: { gt: at } },
      orderBy: { expiresAt: "desc" },
      select: { plan: true },
    }),
  ]);
  // An invite or a plan from the owner never downgrades a paid plan and never
  // drops the workspace's custom limits; it only lifts what is paid for.
  if (!entitlement) return premium ? { plan: mapPlan(premium.plan), overrides: {} } : null;
  return {
    plan: bestOfPlans(mapPlan(entitlement.plan), [entitlement.grantPlan, premium?.plan].map((plan) => plan && mapPlan(plan))),
    overrides: entitlement.overrides,
    overrideFloors: entitlement.overrideFloors,
  };
}

export function createPrismaEntitlementRepository(client = prisma, now: () => Date = () => new Date()): EntitlementRepository {
  return {
    async getWorkspaceEntitlement(workspaceId) {
      return readWorkspaceEntitlement(client, workspaceId, now());
    },

    async reserveMonthlyDelivery(input) {
      const periodStart = new Date(`${input.periodStart}T00:00:00.000Z`);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          return await client.$transaction(async (transaction) => {
            await transaction.workspaceUsagePeriod.upsert({
              where: { workspaceId_periodStart: { workspaceId: input.workspaceId, periodStart } },
              create: { workspaceId: input.workspaceId, periodStart },
              update: {},
            });
            await transaction.workspaceUsageReservation.create({
              data: { deliveryKey: input.deliveryKey, workspaceId: input.workspaceId, periodStart },
            });
            const updated = await transaction.workspaceUsagePeriod.updateMany({
              where: {
                workspaceId: input.workspaceId,
                periodStart,
                ...(input.limit === null ? {} : { deliveriesReserved: { lt: input.limit } }),
              },
              data: { deliveriesReserved: { increment: 1 } },
            });
            if (updated.count !== 1) throw new MonthlyLimitReached();
            const usage = await transaction.workspaceUsagePeriod.findUniqueOrThrow({
              where: { workspaceId_periodStart: { workspaceId: input.workspaceId, periodStart } },
              select: { deliveriesReserved: true },
            });
            return { reserved: true, used: usage.deliveriesReserved, limit: input.limit };
          }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === "P2034" && attempt < 3) continue;
          const usage = await client.workspaceUsagePeriod.findUnique({
            where: { workspaceId_periodStart: { workspaceId: input.workspaceId, periodStart } },
            select: { deliveriesReserved: true },
          });
          if (error instanceof MonthlyLimitReached) {
            return { reserved: false, used: usage?.deliveriesReserved ?? 0, limit: input.limit };
          }
          if (code === "P2002") {
            // Only a duplicate deliveryKey means "already reserved"; losing the
            // race to create this month's period row is retried, not counted.
            const reservation = await client.workspaceUsageReservation.findUnique({
              where: { deliveryKey: input.deliveryKey },
              select: { deliveryKey: true },
            });
            if (reservation) return { reserved: true, used: usage?.deliveriesReserved ?? 0, limit: input.limit };
            if (attempt < 3) continue;
          }
          throw error;
        }
      }
      throw new Error("monthly_reservation_retry_exhausted");
    },

    async releaseMonthlyDelivery(deliveryKey) {
      return client.$transaction(async (transaction) => {
        const reservation = await transaction.workspaceUsageReservation.findUnique({ where: { deliveryKey } });
        if (!reservation) return false;
        await transaction.workspaceUsageReservation.delete({ where: { deliveryKey } });
        await transaction.workspaceUsagePeriod.updateMany({
          where: {
            workspaceId: reservation.workspaceId,
            periodStart: reservation.periodStart,
            deliveriesReserved: { gt: 0 },
          },
          data: { deliveriesReserved: { decrement: 1 } },
        });
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    },
  };
}

export type { EntitlementOverrides };
