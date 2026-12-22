import { randomUUID } from "node:crypto";

import type { Prisma, PrismaClient } from "@prisma/client";

// Rows for the owner console's tests on a real Postgres (see postgres.ts).
// Every id is random, so files can share one database.

export const TEST_DEFINITION = {
  version: 1,
  trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
  conditions: [],
  actions: [{ type: "private_reply", text: "Here is the guide" }],
};

export async function createTestWorkspace(prisma: PrismaClient, input: { name?: string; planId?: string; status?: "ACTIVE" | "SUSPENDED" } = {}): Promise<string> {
  const id = `workspace_${randomUUID()}`;
  await prisma.workspace.create({ data: { id, name: input.name ?? "Acme", slug: id, status: input.status ?? "ACTIVE" } });
  await prisma.workspaceMember.create({ data: { id: `member_${randomUUID()}`, workspaceId: id, userId: randomUUID(), email: `owner-${id}@example.test`, role: "OWNER" } });
  await prisma.workspaceEntitlement.create({ data: { workspaceId: id, planId: input.planId ?? "plan_agency" } });
  return id;
}

export async function createTestInstagramAccount(prisma: PrismaClient, workspaceId: string, input: Partial<Prisma.InstagramConnectionUncheckedCreateInput> = {}) {
  const igUserId = input.igUserId ?? `ig_${randomUUID()}`;
  return prisma.instagramConnection.create({ data: { id: `conn_${randomUUID()}`, workspaceId, username: "acme", accessTokenEncrypted: "sealed", status: "CONNECTED", ...input, igUserId } });
}

export async function createTestAutomation(prisma: PrismaClient, workspaceId: string, input: Partial<Prisma.AutomationUncheckedCreateInput> = {}) {
  return prisma.automation.create({ data: { id: `automation_${randomUUID()}`, workspaceId, name: "Guide", provider: "INSTAGRAM", status: "ACTIVE", definition: TEST_DEFINITION, ...input } });
}

const TEST_OWNER = { userId: "11111111-1111-4111-8111-111111111111", email: "owner@example.test", sessionId: "mcp_key:test", aal: "aal2" as const };

/** Calls an admin route handler as the platform owner, through the real write guard. */
export async function callAsOwner(
  handler: (request: Request, context: { params: Promise<never> }) => Promise<Response>,
  input: { method?: string; params?: Record<string, string>; body?: unknown; query?: string; idempotencyKey?: string } = {},
): Promise<{ status: number; body: { data?: unknown; error?: string; message?: string }; text: string }> {
  const { runWithAdminKeyPrincipal } = await import("@/src/lib/admin/mcp/principal");
  const method = input.method ?? "PATCH";
  const request = new Request(`https://admin.example.test/api/admin/test${input.query ? `?${input.query}` : ""}`, {
    method,
    headers: { "content-type": "application/json", "x-admin-reason": "Test%20run", "idempotency-key": input.idempotencyKey ?? `test-${randomUUID()}` },
    ...(method === "GET" ? {} : { body: JSON.stringify(input.body ?? {}) }),
  });
  // The go-ahead some changes need of a key; those tests mock the challenge store.
  const confirmation = { command: "test", phrase: "test", token: "test" };
  const principal = { keyId: "test", label: "test", scope: "WRITE" as const, expiresAt: new Date(Date.now() + 60_000).toISOString(), owner: TEST_OWNER, confirmation };
  const response = await runWithAdminKeyPrincipal(principal, () => handler(request, { params: Promise.resolve(input.params ?? {}) as Promise<never> }));
  const text = await response.text();
  let body: { data?: unknown; error?: string; message?: string } = {};
  try { body = JSON.parse(text); } catch { /* a CSV */ }
  return { status: response.status, body, text };
}

/** What the audit log holds for one record, oldest first. */
export function auditRows(prisma: PrismaClient, targetId: string) {
  return prisma.adminAuditEvent.findMany({ where: { targetId }, orderBy: { createdAt: "asc" }, select: { action: true, phase: true, workspaceId: true, before: true, after: true, errorCode: true } });
}
