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
