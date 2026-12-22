import type { Prisma } from "@prisma/client";

import type { PauseReason } from "@/src/lib/automation/pause-reason";
import { lockPlanCounts } from "@/src/lib/entitlements/plan-room";
import { readWorkspaceEntitlement } from "@/src/lib/entitlements/repository";
import { effectiveEntitlements } from "@/src/lib/entitlements/service";
import type { EffectiveEntitlements } from "@/src/lib/entitlements/types";

/** What keeps running on a plan; null is unlimited. */
type RunningLimits = Record<"instagram" | "facebook" | "automations" | "sequences", number | null>;

export type PlanLimitChange = { accounts: number; automations: number; sequences: number };

const PLAN_LIMIT: PauseReason = "plan_limit";
const NOTHING: PlanLimitChange = { accounts: 0, automations: 0, sequences: 0 };

const PAUSED_BY_PLAN = { status: "PAUSED", pausedReason: PLAN_LIMIT, archivedAt: null } as const;
const SWITCH_ON = { status: "ACTIVE", pausedAt: null, pausedReason: null, version: { increment: 1 } } as const;
const OLDEST: Array<{ createdAt: "asc" } | { id: "asc" }> = [{ createdAt: "asc" }, { id: "asc" }];
const OLDEST_ACCOUNT: Array<{ connectedAt: "asc" } | { id: "asc" }> = [{ connectedAt: "asc" }, { id: "asc" }];

function runningLimits(plan: EffectiveEntitlements): RunningLimits {
  return {
    instagram: plan.instagramConnectionLimit,
    facebook: plan.facebookEnabled ? plan.facebookConnectionLimit : 0,
    automations: plan.automationLimit,
    sequences: plan.sequencesEnabled ? plan.sequenceLimit : 0,
  };
}

/** The accounts of a workspace, oldest first; an expired one still takes its place. */
function accountsOf(transaction: Prisma.TransactionClient, workspaceId: string) {
  return transaction.instagramConnection.findMany({
    where: { workspaceId, status: { not: "DISCONNECTED" } }, orderBy: OLDEST_ACCOUNT, select: { id: true, igUserId: true, planLimitedAt: true },
  });
}

function pagesOf(transaction: Prisma.TransactionClient, workspaceId: string) {
  return transaction.facebookPageConnection.findMany({
    where: { workspaceId, status: { not: "DISCONNECTED" } }, orderBy: OLDEST_ACCOUNT, select: { id: true, pageId: true, planLimitedAt: true },
  });
}

/**
 * After a downgrade: up to each limit the oldest stay on, the rest wait.
 * Nothing is deleted, no account is disconnected and no member is removed.
 * A kind that is left out of `limits` is left alone.
 */
export async function pauseBeyondPlanLimits(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  limits: Partial<RunningLimits>,
  now: Date,
): Promise<PlanLimitChange> {
  const paused = { ...NOTHING };
  const pauseAutomations = async (where: Prisma.AutomationWhereInput) => {
    paused.automations += (await transaction.automation.updateMany({
      where: { ...where, workspaceId, status: "ACTIVE" },
      data: { status: "PAUSED", pausedAt: now, pausedReason: PLAN_LIMIT, version: { increment: 1 } },
    })).count;
  };

  if (typeof limits.instagram === "number") {
    const over = (await accountsOf(transaction, workspaceId)).slice(limits.instagram);
    if (over.length) {
      paused.accounts += (await transaction.instagramConnection.updateMany({
        where: { id: { in: over.map((account) => account.id) }, planLimitedAt: null }, data: { planLimitedAt: now },
      })).count;
      await pauseAutomations({ instagramAccountId: { in: over.map((account) => account.igUserId) } });
    }
  }
  if (typeof limits.facebook === "number") {
    const over = (await pagesOf(transaction, workspaceId)).slice(limits.facebook);
    if (over.length) {
      paused.accounts += (await transaction.facebookPageConnection.updateMany({
        where: { id: { in: over.map((page) => page.id) }, planLimitedAt: null }, data: { planLimitedAt: now },
      })).count;
      await pauseAutomations({ facebookPageId: { in: over.map((page) => page.pageId) } });
    }
  }
  if (typeof limits.automations === "number") {
    const over = (await transaction.automation.findMany({
      where: { workspaceId, status: "ACTIVE" }, orderBy: OLDEST, select: { id: true },
    })).slice(limits.automations);
    if (over.length) await pauseAutomations({ id: { in: over.map((automation) => automation.id) } });
  }
  if (typeof limits.sequences === "number") {
    const over = (await transaction.automationSequence.findMany({
      where: { workspaceId, status: "ACTIVE" }, orderBy: OLDEST, select: { id: true },
    })).slice(limits.sequences);
    if (over.length) {
      paused.sequences = (await transaction.automationSequence.updateMany({
        where: { id: { in: over.map((sequence) => sequence.id) } },
        data: { status: "PAUSED", pausedAt: now, pausedReason: PLAN_LIMIT, version: { increment: 1 } },
      })).count;
    }
  }
  return paused;
}

/** Accounts within the limit answer again, oldest first. Returns the ones that waited. */
async function resumeAccounts(transaction: Prisma.TransactionClient, workspaceId: string, limits: Partial<RunningLimits>) {
  const within = <T extends { planLimitedAt: Date | null }>(accounts: T[], limit: number | null) =>
    (limit === null ? accounts : accounts.slice(0, limit)).filter((account) => account.planLimitedAt);
  const accounts = limits.instagram === undefined ? [] : within(await accountsOf(transaction, workspaceId), limits.instagram);
  const pages = limits.facebook === undefined ? [] : within(await pagesOf(transaction, workspaceId), limits.facebook);
  if (accounts.length) {
    await transaction.instagramConnection.updateMany({ where: { id: { in: accounts.map((account) => account.id) } }, data: { planLimitedAt: null } });
  }
  if (pages.length) {
    await transaction.facebookPageConnection.updateMany({ where: { id: { in: pages.map((page) => page.id) } }, data: { planLimitedAt: null } });
  }
  return { count: accounts.length + pages.length, igUserIds: accounts.map((account) => account.igUserId), pageIds: pages.map((page) => page.pageId) };
}

/** Switches automations on again that the plan had paused, as far as it allows and only where their account answers. */
async function resumeAutomations(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  limit: number | null,
  scope: Prisma.AutomationWhereInput = {},
): Promise<number> {
  const accounts = (await accountsOf(transaction, workspaceId)).filter((account) => !account.planLimitedAt);
  const pages = (await pagesOf(transaction, workspaceId)).filter((page) => !page.planLimitedAt);
  const active = await transaction.automation.count({ where: { workspaceId, status: "ACTIVE" } });
  const waiting = await transaction.automation.findMany({
    where: {
      AND: [scope, {
        workspaceId, ...PAUSED_BY_PLAN,
        OR: [
          { provider: "INSTAGRAM", instagramAccountId: null },
          { provider: "INSTAGRAM", instagramAccountId: { in: accounts.map((account) => account.igUserId) } },
          { provider: "FACEBOOK", facebookPageId: { in: pages.map((page) => page.pageId) } },
        ],
      }],
    },
    orderBy: OLDEST,
    select: { id: true },
    ...(limit === null ? {} : { take: Math.max(0, limit - active) }),
  });
  if (!waiting.length) return 0;
  return (await transaction.automation.updateMany({ where: { id: { in: waiting.map((automation) => automation.id) } }, data: SWITCH_ON })).count;
}

/**
 * After an upgrade: brings back what the plan had paused, oldest first, as far
 * as the plan allows. Whatever a person switched off stays off.
 */
export async function resumeWithinPlanLimits(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  limits: Partial<RunningLimits> & Pick<RunningLimits, "automations">,
): Promise<PlanLimitChange> {
  const accounts = await resumeAccounts(transaction, workspaceId, limits);
  const automations = await resumeAutomations(transaction, workspaceId, limits.automations);
  if (limits.sequences === undefined) return { accounts: accounts.count, automations, sequences: 0 };
  const active = await transaction.automationSequence.count({ where: { workspaceId, status: "ACTIVE" } });
  const waiting = await transaction.automationSequence.findMany({
    where: { workspaceId, ...PAUSED_BY_PLAN }, orderBy: OLDEST, select: { id: true },
    ...(limits.sequences === null ? {} : { take: Math.max(0, limits.sequences - active) }),
  });
  const sequences = waiting.length
    ? (await transaction.automationSequence.updateMany({ where: { id: { in: waiting.map((sequence) => sequence.id) } }, data: SWITCH_ON })).count
    : 0;
  return { accounts: accounts.count, automations, sequences };
}

/** Applies the difference between two plans, and only that: a limit that stays the same touches nothing. */
export async function followPlanLimits(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  before: EffectiveEntitlements,
  after: EffectiveEntitlements,
  now: Date,
): Promise<{ paused: PlanLimitChange; resumed: PlanLimitChange }> {
  const amount = (limit: number | null) => limit ?? Number.POSITIVE_INFINITY;
  const was = runningLimits(before);
  const is = runningLimits(after);
  const changed = (compare: (now: number, then: number) => boolean) => Object.fromEntries(
    Object.entries(is).filter(([kind, limit]) => compare(amount(limit), amount(was[kind as keyof RunningLimits]))),
  ) as Partial<RunningLimits>;
  const fell = changed((limit, then) => limit < then);
  const rose = changed((limit, then) => limit > then);
  const paused = Object.keys(fell).length ? await pauseBeyondPlanLimits(transaction, workspaceId, fell, now) : NOTHING;
  const resumed = Object.keys(rose).length
    ? await resumeWithinPlanLimits(transaction, workspaceId, { ...rose, automations: is.automations })
    : NOTHING;
  return { paused, resumed };
}

/**
 * Runs a change to what a workspace may use (its plan, the owner's grant, an
 * invite code) and brings accounts, automations and sequences in line with it,
 * in the same transaction.
 */
export async function withPlanLimits<T>(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  now: Date,
  change: () => Promise<T>,
): Promise<T> {
  await lockPlanCounts(transaction, workspaceId);
  const before = await readWorkspaceEntitlement(transaction, workspaceId, now);
  const result = await change();
  const after = await readWorkspaceEntitlement(transaction, workspaceId, now);
  if (before && after) await followPlanLimits(transaction, workspaceId, effectiveEntitlements(before), effectiveEntitlements(after), now);
  return result;
}

/**
 * Disconnecting an account makes room for the next one that waits: it answers
 * again, together with its own automations. Everything else that waits stays as
 * it is, so switching one thing off never switches another one on.
 */
export async function answerFromFreedAccounts(transaction: Prisma.TransactionClient, workspaceId: string, now: Date): Promise<PlanLimitChange> {
  const waiting = { where: { workspaceId, planLimitedAt: { not: null } } } as const;
  if (!await transaction.instagramConnection.count(waiting) && !await transaction.facebookPageConnection.count(waiting)) return NOTHING;
  await lockPlanCounts(transaction, workspaceId);
  const config = await readWorkspaceEntitlement(transaction, workspaceId, now);
  if (!config) return NOTHING;
  const limits = runningLimits(effectiveEntitlements(config));
  const accounts = await resumeAccounts(transaction, workspaceId, { instagram: limits.instagram, facebook: limits.facebook });
  if (!accounts.count) return NOTHING;
  const automations = await resumeAutomations(transaction, workspaceId, limits.automations, {
    OR: [{ instagramAccountId: { in: accounts.igUserIds } }, { facebookPageId: { in: accounts.pageIds } }],
  });
  return { accounts: accounts.count, automations, sequences: 0 };
}
