import "server-only";

import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";

import { bestOfPlans } from "@/src/lib/entitlements/effective";
import { readWorkspaceEntitlement, type WorkspaceEntitlementConfig } from "@/src/lib/entitlements/repository";
import { effectiveEntitlements } from "@/src/lib/entitlements/service";
import type { PlanEntitlements } from "@/src/lib/entitlements/types";
import { createId } from "@/src/lib/id";
import { prisma } from "@/src/lib/prisma";
import { withPlanLimits } from "./plan-limits";
import { serializable } from "./sync";

const DAY_MS = 24 * 60 * 60 * 1_000;
const NEWEST_CODES = 100;

export function normalizePremiumInviteCode(code: string): string {
  return code.trim().toUpperCase().replace(/\s+/g, "");
}

export function hashPremiumInviteCode(code: string): string {
  return createHash("sha256").update(normalizePremiumInviteCode(code)).digest("hex");
}

function generateCode(): string {
  const token = randomBytes(9).toString("base64url").toUpperCase();
  return `LINKAR-${token.slice(0, 4)}-${token.slice(4, 8)}-${token.slice(8, 12)}`;
}

/** Whether the invited plan gives this workspace anything it does not have already. */
function addsSomething(current: WorkspaceEntitlementConfig, invited: PlanEntitlements): boolean {
  const has = effectiveEntitlements(current);
  const gets = effectiveEntitlements({ ...current, plan: bestOfPlans(current.plan, [invited]) });
  return (Object.keys(gets) as Array<keyof typeof gets>).some((key) => gets[key] !== has[key]);
}

export function createPremiumInviteService(client: PrismaClient = prisma, now: () => Date = () => new Date()) {
  async function redeem(input: { code: string; workspaceId: string; userId: string }) {
    const startsAt = now();
    try {
      return await serializable(client, async (transaction) => {
        const invite = await transaction.premiumInviteCode.findUnique({
          where: { codeHash: hashPremiumInviteCode(input.code) },
          include: { plan: true, redemption: { select: { id: true } } },
        });
        if (!invite) throw new Error("invite_code_invalid");
        if (invite.redemption) throw new Error("invite_code_used");
        if (invite.revokedAt) throw new Error("invite_code_revoked");
        if (invite.expiresAt && invite.expiresAt <= startsAt) throw new Error("invite_code_expired");
        // Also one that starts a moment later: it may have been asked for after this one, but saved before.
        const active = await transaction.premiumInviteRedemption.findFirst({
          where: { workspaceId: input.workspaceId, expiresAt: { gt: startsAt } },
          select: { id: true },
        });
        if (active) throw new Error("premium_access_already_active");
        // Its days start now, so a code that adds nothing stays unused for later.
        const current = await readWorkspaceEntitlement(transaction, input.workspaceId, startsAt);
        if (current && !addsSomething(current, invite.plan)) throw new Error("invite_code_not_needed");
        const expiresAt = new Date(startsAt.getTime() + invite.durationDays * DAY_MS);
        const redemption = await withPlanLimits(transaction, input.workspaceId, startsAt, () => transaction.premiumInviteRedemption.create({
          data: {
            id: createId("premium"),
            codeId: invite.id,
            workspaceId: input.workspaceId,
            redeemedByUserId: input.userId,
            planId: invite.planId,
            startsAt,
            expiresAt,
          },
        }));
        const { key, name } = invite.plan;
        return { ...redemption, plan: { key, name }, startsAt: startsAt.toISOString(), expiresAt: expiresAt.toISOString() };
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") throw new Error("invite_code_used");
      throw error;
    }
  }

  async function create(input: { label: string; planKey: string; createdByUserId: string; expiresAt?: Date | null }) {
    if (input.planKey === "free") {
      throw Object.assign(new Error("invite_plan_unavailable"), { status: 422, code: "invite_plan_unavailable" });
    }
    const plan = await client.planDefinition.findFirst({
      where: { key: input.planKey, isActive: true },
      select: { id: true, key: true, name: true, isActive: true },
    });
    if (!plan) {
      throw Object.assign(new Error("invite_plan_unavailable"), { status: 422, code: "invite_plan_unavailable" });
    }
    if (input.expiresAt && input.expiresAt <= now()) {
      throw Object.assign(new Error("invite_expiry_past"), { status: 422, code: "invite_expiry_past", publicMessage: "That day has already passed, so nobody could use the code. Pick a later one, or none." });
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const code = generateCode();
      try {
        const record = await client.premiumInviteCode.create({
          data: {
            id: createId("invite"), codeHash: hashPremiumInviteCode(code), label: input.label.trim(),
            planId: plan.id, durationDays: 30, expiresAt: input.expiresAt ?? null, createdByUserId: input.createdByUserId,
          },
        });
        return { ...record, code, plan: { key: plan.key, name: plan.name } };
      } catch (error) {
        if ((error as { code?: string }).code !== "P2002" || attempt === 2) throw error;
      }
    }
    throw new Error("invite_code_generation_failed");
  }

  /** The newest 100, and every older one that still works or still gives access. */
  async function list() {
    const find = (where: Prisma.PremiumInviteCodeWhereInput, take?: number) => client.premiumInviteCode.findMany({
      where,
      take,
      orderBy: { createdAt: "desc" },
      select: {
        id: true, label: true, durationDays: true, expiresAt: true, revokedAt: true, createdAt: true,
        plan: { select: { key: true, name: true } },
        redemption: { select: { workspaceId: true, startsAt: true, expiresAt: true, createdAt: true } },
      },
    });
    const newest = await find({}, NEWEST_CODES);
    const at = now();
    const older = newest.length < NEWEST_CODES ? [] : await find({
      id: { notIn: newest.map(({ id }) => id) },
      OR: [
        { redemption: { is: null }, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: at } }] },
        { redemption: { is: { expiresAt: { gt: at } } } },
      ],
    });
    return [...newest, ...older].map((record) => ({
      ...record,
      createdAt: record.createdAt.toISOString(),
      expiresAt: record.expiresAt?.toISOString() ?? null,
      revokedAt: record.revokedAt?.toISOString() ?? null,
      redemption: record.redemption ? {
        ...record.redemption,
        startsAt: record.redemption.startsAt.toISOString(),
        expiresAt: record.redemption.expiresAt.toISOString(),
        createdAt: record.redemption.createdAt.toISOString(),
      } : null,
    }));
  }

  async function revoke(id: string) {
    // Serializable, as in redeem: a code used at this very moment is either used or revoked.
    return serializable(client, async (transaction) => {
      const invite = await transaction.premiumInviteCode.findUnique({ where: { id }, select: { redemption: { select: { expiresAt: true } } } });
      if (!invite) throw Object.assign(new Error("invite_code_not_found"), { status: 404, code: "invite_code_not_found" });
      if (invite.redemption) {
        throw Object.assign(new Error("invite_code_used"), {
          status: 409, code: "invite_code_used",
          publicMessage: invite.redemption.expiresAt > now()
            ? "This code was already used, so revoking it changes nothing. “End access” ends the plan it gave."
            : "This code was already used, and the plan it gave has ended.",
        });
      }
      return transaction.premiumInviteCode.update({ where: { id }, data: { revokedAt: now() }, select: { id: true, label: true, expiresAt: true, revokedAt: true } });
    });
  }

  return { create, list, redeem, revoke };
}

let productionService: ReturnType<typeof createPremiumInviteService> | undefined;
export function getPremiumInviteService() {
  productionService ??= createPremiumInviteService();
  return productionService;
}
