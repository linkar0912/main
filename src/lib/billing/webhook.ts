import "server-only";

import { createHash } from "node:crypto";
import { AdminAuditPhase, BillingSubscriptionStatus, BillingWebhookState, type Prisma, type PrismaClient } from "@prisma/client";

import { getServerEnv, type ServerEnv } from "@/src/lib/env";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { createId } from "@/src/lib/id";
import { logger } from "@/src/lib/logger";
import { prisma } from "@/src/lib/prisma";
import { applySubscription } from "./apply-subscription";
import { resolveLinkarPlanFromRazorpayId } from "./catalog";
import { statusFromRazorpay } from "./observe";
import { verifyWebhookSignature } from "./signatures";
import type { SubscriptionObservation } from "./subscription-state";
import { serializable } from "./sync";

export { isStaleProviderEvent } from "./apply-subscription";

const RELEVANT_EVENTS = new Set([
  "subscription.authenticated",
  "subscription.activated",
  "subscription.charged",
  "subscription.pending",
  "subscription.halted",
  "subscription.paused",
  "subscription.resumed",
  "subscription.cancelled",
  "subscription.completed",
  "subscription.expired",
  "subscription.updated",
]);

export type NormalizedRazorpayEvent = SubscriptionObservation;

export class WebhookError extends Error {
  constructor(public readonly code: "billing_not_configured" | "invalid_webhook_signature" | "invalid_webhook_payload") {
    super(code);
    this.name = "WebhookError";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 500) throw new WebhookError("invalid_webhook_payload");
  return value;
}

function unixDate(value: unknown, required = false): Date | undefined {
  if (value === null || value === undefined) {
    if (required) throw new WebhookError("invalid_webhook_payload");
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new WebhookError("invalid_webhook_payload");
  return new Date(value * 1_000);
}

function normalizedStatus(eventType: string, providerStatus: string): BillingSubscriptionStatus {
  const suffix = eventType.slice("subscription.".length);
  const mapping: Record<string, BillingSubscriptionStatus> = {
    authenticated: BillingSubscriptionStatus.AUTHENTICATED,
    activated: BillingSubscriptionStatus.ACTIVE,
    charged: BillingSubscriptionStatus.ACTIVE,
    pending: BillingSubscriptionStatus.PENDING,
    halted: BillingSubscriptionStatus.HALTED,
    paused: BillingSubscriptionStatus.PAUSED,
    resumed: BillingSubscriptionStatus.ACTIVE,
    cancelled: BillingSubscriptionStatus.CANCELLED,
    completed: BillingSubscriptionStatus.COMPLETED,
    expired: BillingSubscriptionStatus.EXPIRED,
  };
  const status = suffix === "updated" ? statusFromRazorpay(providerStatus) : mapping[suffix];
  if (!status) throw new WebhookError("invalid_webhook_payload");
  return status;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function normalizeRazorpaySubscriptionEvent(
  value: unknown,
  env: Pick<ServerEnv, "razorpay">,
): NormalizedRazorpayEvent | null {
  const root = record(value);
  const eventType = root && typeof root.event === "string" ? root.event : "";
  if (!RELEVANT_EVENTS.has(eventType)) return null;
  const payload = record(root?.payload);
  const subscription = record(payload?.subscription);
  const entity = record(subscription?.entity);
  if (!entity) throw new WebhookError("invalid_webhook_payload");
  const providerPlanId = requiredString(entity.plan_id);
  // An unknown plan id (rotated env, dashboard-created plan) is not a malformed
  // payload: a 400 would make Razorpay retry and eventually disable the
  // endpoint. The repository falls back to the stored plan or ignores it.
  const trustedPlan = resolveLinkarPlanFromRazorpayId(providerPlanId, env);
  const notes = record(entity.notes);
  const payment = record(record(payload?.payment)?.entity);
  const providerStatus = requiredString(entity.status);
  return {
    eventType,
    subscriptionId: requiredString(entity.id),
    providerPlanId,
    linkarPlanId: trustedPlan?.planId ?? null,
    interval: trustedPlan?.interval ?? null,
    providerStatus,
    status: normalizedStatus(eventType, providerStatus),
    providerCreatedAt: unixDate(root?.created_at, true)!,
    currentPeriodStart: unixDate(entity.current_start),
    currentPeriodEnd: unixDate(entity.current_end),
    customerId: typeof entity.customer_id === "string" ? entity.customer_id : undefined,
    paymentMethod: typeof entity.payment_method === "string" ? entity.payment_method.toLowerCase() : undefined,
    totalCount: count(entity.total_count),
    paidCount: count(entity.paid_count),
    remainingCount: count(entity.remaining_count),
    paymentCaptured: payment?.status === "captured",
    hasScheduledChanges: typeof entity.has_scheduled_changes === "boolean" ? entity.has_scheduled_changes : undefined,
    workspaceId: typeof notes?.workspace_id === "string" ? notes.workspace_id : undefined,
    attemptId: typeof notes?.attempt_id === "string" ? notes.attempt_id : undefined,
  };
}

export interface BillingWebhookRepository {
  applyEvent(input: NormalizedRazorpayEvent & { eventId: string; payloadHash: string; now: Date }): Promise<{
    outcome: "applied" | "duplicate" | "stale" | "ignored";
    workspaceId?: string;
  }>;
  /** Keeps a trace of a genuine webhook that could not be processed, so the owner hears about it. */
  recordFailure(input: { eventId: string; eventType: string; payloadHash: string; failureCode: string; now: Date }): Promise<void>;
}

type WebhookPrismaClient = Pick<PrismaClient, "$transaction">;

export function createPrismaBillingWebhookRepository(client: WebhookPrismaClient = prisma): BillingWebhookRepository {
  type ApplyInput = Parameters<BillingWebhookRepository["applyEvent"]>[0];

  async function applyInTransaction(transaction: Prisma.TransactionClient, input: ApplyInput) {
    // Razorpay sends an event again until it is answered; one that failed here gets a new chance.
    await transaction.billingWebhookEvent.deleteMany({ where: { eventId: input.eventId, state: BillingWebhookState.FAILED } });
    const replayed = await transaction.billingWebhookEvent.findFirst({
      where: { payloadHash: input.payloadHash, state: { not: BillingWebhookState.FAILED } },
      select: { id: true },
    });
    if (replayed) return { outcome: "duplicate" as const };
    let receipt: { id: string };
    try {
      receipt = await transaction.billingWebhookEvent.create({
        data: {
          id: createId("billing_event"), eventId: input.eventId, eventType: input.eventType,
          entityId: input.subscriptionId, providerCreatedAt: input.providerCreatedAt,
          payloadHash: input.payloadHash,
        },
        select: { id: true },
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") return { outcome: "duplicate" as const };
      throw error;
    }
    const applied = await applySubscription(transaction, input, { now: input.now, eventId: input.eventId });
    const { workspaceId } = applied;
    await transaction.billingWebhookEvent.update({
      where: { id: receipt.id },
      data: {
        workspaceId, processedAt: input.now, failureCode: applied.problem ?? null,
        state: applied.outcome === "applied" ? BillingWebhookState.PROCESSED : BillingWebhookState.IGNORED,
      },
    });
    if (applied.outcome !== "applied") {
      return applied.outcome === "stale" ? { outcome: applied.outcome, workspaceId } : { outcome: applied.outcome };
    }
    await transaction.adminAuditEvent.create({
      data: {
        id: createId("audit"), requestId: `razorpay:${input.eventId}`, phase: AdminAuditPhase.SUCCESS,
        actorUserId: "razorpay", actorEmail: "system@linkar.in", sessionId: input.eventId,
        action: "billing.webhook.apply", targetType: "billing_subscription", targetId: input.subscriptionId,
        workspaceId, reason: input.eventType, before: { planId: applied.plan?.before ?? null },
        after: { planId: applied.plan?.after ?? null, status: input.status }, ipHash: "provider", userAgent: "Razorpay webhook",
      },
    });
    return { outcome: "applied" as const, workspaceId };
  }

  return {
    // The receipt insert rolls back with a failed attempt, so retrying is idempotent.
    applyEvent: (input) => serializable(client, (transaction) => applyInTransaction(transaction, input)),

    async recordFailure({ eventId, eventType, payloadHash, failureCode, now }) {
      const failure = { eventType, payloadHash, state: BillingWebhookState.FAILED, failureCode, processedAt: now };
      await client.$transaction(async (transaction) => {
        const known = await transaction.billingWebhookEvent.findUnique({ where: { eventId }, select: { state: true } });
        if (known && known.state !== BillingWebhookState.FAILED) return;
        await transaction.billingWebhookEvent.upsert({
          where: { eventId },
          create: { id: createId("billing_event"), eventId, providerCreatedAt: now, ...failure },
          update: { ...failure, receivedAt: now },
        });
      });
    },
  };
}

export function createWebhookProcessor(dependencies: {
  repository: BillingWebhookRepository;
  env: Pick<ServerEnv, "razorpay">;
  invalidate: (workspaceId: string) => void;
  now?: () => Date;
}) {
  return {
    async process(input: { eventId: string; rawBody: Buffer; signature: string }) {
      const secret = dependencies.env.razorpay.webhookSecret;
      if (!secret) throw new WebhookError("billing_not_configured");
      if (!verifyWebhookSignature({ rawBody: input.rawBody, signature: input.signature, secret })) {
        throw new WebhookError("invalid_webhook_signature");
      }
      let payload: unknown;
      try { payload = JSON.parse(input.rawBody.toString("utf8")); } catch { throw new WebhookError("invalid_webhook_payload"); }
      const now = dependencies.now?.() ?? new Date();
      const payloadHash = createHash("sha256").update(input.rawBody).digest("hex");
      let result: Awaited<ReturnType<BillingWebhookRepository["applyEvent"]>>;
      try {
        const normalized = normalizeRazorpaySubscriptionEvent(payload, dependencies.env);
        if (!normalized) return { outcome: "ignored" as const };
        result = await dependencies.repository.applyEvent({ ...normalized, eventId: input.eventId, payloadHash, now });
      } catch (error) {
        // The signature was right, so this is a real event about real money.
        const failureCode = error instanceof WebhookError ? error.code : "processing_failed";
        const eventType = record(payload)?.event;
        await dependencies.repository.recordFailure({
          eventId: input.eventId, eventType: typeof eventType === "string" ? eventType.slice(0, 100) : "unknown", payloadHash, failureCode, now,
        }).catch((failure: unknown) => logger.error("Could not record a failed Razorpay webhook", { error: failure instanceof Error ? failure.message : String(failure) }));
        throw error;
      }
      if (result.outcome === "applied" && result.workspaceId) dependencies.invalidate(result.workspaceId);
      return { outcome: result.outcome };
    },
  };
}

let productionProcessor: ReturnType<typeof createWebhookProcessor> | undefined;

export function getWebhookProcessor() {
  productionProcessor ??= createWebhookProcessor({
    repository: createPrismaBillingWebhookRepository(),
    env: getServerEnv(),
    invalidate: (workspaceId) => getEntitlementService().invalidateWorkspace(workspaceId),
  });
  return productionProcessor;
}
