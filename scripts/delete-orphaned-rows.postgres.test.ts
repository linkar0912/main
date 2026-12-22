import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { deleteOrphanedRows } from "./delete-orphaned-rows.mjs";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

it("rejects an unusable batch size before touching the database", async () => {
  const prisma = { $queryRaw: vi.fn(), $executeRaw: vi.fn() };
  await expect(deleteOrphanedRows({ prisma, apply: true, batchSize: 0 })).rejects.toThrow("invalid_batch_size");
  expect(prisma.$executeRaw).not.toHaveBeenCalled();
});

describe.skipIf(!url)("what earlier deletions left behind", async () => {
  if (!url) return;
  const { prisma, createPrismaRepository } = await import("@/src/lib/prisma");
  const store = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });

  /** A workspace with one automation, two saved versions, an invitation, and an owner and a member who gave their names. */
  async function workspace() {
    const id = `workspace_${randomUUID()}`;
    await store.ensureWorkspace(id, "owner@example.com", randomUUID());
    await store.addMember(id, "member@example.com", "MEMBER", randomUUID());
    for (const email of ["owner@example.com", "member@example.com"]) await store.saveMemberOnboarding(id, email, { displayName: "Sam" });
    await store.createInvitation({ workspaceId: id, email: "friend@example.com", role: "MEMBER", tokenHash: randomUUID(), invitedByUserId: "user", expiresAt: new Date().toISOString() });
    const automation = await prisma.automation.create({ data: { id: `automation_${randomUUID()}`, workspaceId: id, name: "Guide", status: "PAUSED", provider: "INSTAGRAM", definition: {} } });
    for (let copy = 0; copy < 2; copy += 1) await store.snapshotAutomation(id, automation.id, "user");
    return { id, automationId: automation.id };
  }
  const left = async (workspaceId: string) => ({
    automationVersions: await prisma.automationVersion.count({ where: { workspaceId } }),
    invitations: await prisma.workspaceInvitation.count({ where: { workspaceId } }),
    memberDetails: await prisma.memberOnboarding.count({ where: { workspaceId } }),
  });

  it("is counted first, then deleted, and nothing that is still in use goes with it", async () => {
    const [gone, trimmed, kept] = [await workspace(), await workspace(), await workspace()];
    // The way deletions used to do it: only the row itself.
    await prisma.workspace.delete({ where: { id: gone.id } });
    await prisma.automation.delete({ where: { id: trimmed.automationId } });
    await prisma.workspaceMember.deleteMany({ where: { workspaceId: trimmed.id, role: "MEMBER" } });

    // Other test files can leave rows in the same database, so these are lower limits.
    const found = await deleteOrphanedRows({ prisma });
    expect(found.automationVersions).toBeGreaterThanOrEqual(2);
    expect(found.invitations).toBeGreaterThanOrEqual(1);
    expect(found.memberDetails).toBeGreaterThanOrEqual(1);
    expect(await left(gone.id)).toMatchObject({ automationVersions: 2, invitations: 1 });

    const deleted = await deleteOrphanedRows({ prisma, apply: true, batchSize: 1, pauseMs: 0 });
    expect(deleted.automationVersions).toBeGreaterThanOrEqual(2);
    expect(await left(gone.id)).toEqual({ automationVersions: 0, invitations: 0, memberDetails: 0 });
    // Links in messages the deleted automation sent still need its versions.
    expect(await left(trimmed.id)).toEqual({ automationVersions: 2, invitations: 1, memberDetails: 1 });
    expect(await left(kept.id)).toEqual({ automationVersions: 2, invitations: 1, memberDetails: 2 });
  });
});
