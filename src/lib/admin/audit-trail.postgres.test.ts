import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { auditRows, callAsOwner, createTestAutomation, createTestInstagramAccount, createTestWorkspace } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const newOwner = vi.hoisted(() => ({ id: "22222222-2222-4222-8222-222222222222", email: "new-owner@example.test" }));
vi.mock("@/src/lib/supabase/admin", () => ({ createSupabaseAdminClient: () => ({ auth: { admin: { getUserById: async () => ({ data: { user: newOwner }, error: null }) } } }) }));
vi.mock("@/src/lib/admin/challenges", () => ({ createAdminChallenge: async () => ({ token: "t".repeat(32), expiresAt: new Date().toISOString() }), consumeAdminChallenge: async () => undefined }));

const url = testDatabaseUrl();

describe.skipIf(!url)("what the audit log keeps about a change, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { listAdminAuditEvents } = await import("./audit/repository");
  const operation = await import("@/app/api/admin/operations/[kind]/[id]/route");
  const integration = await import("@/app/api/admin/integrations/[provider]/[id]/route");
  const preview = await import("@/app/api/admin/deletions/preview/route");
  const deletionJob = await import("@/app/api/admin/deletions/[id]/route");
  const invite = await import("@/app/api/admin/invite-codes/[id]/route");
  const inviteAccess = await import("@/app/api/admin/invite-codes/[id]/access/route");
  const workspaces = await import("@/app/api/admin/workspaces/route");
  const workspaceIds: string[] = [];
  let workspaceId = "";
  beforeAll(async () => { workspaceId = await createTestWorkspace(prisma); workspaceIds.push(workspaceId); });
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }); await prisma.$disconnect(); });
  const success = async (targetId: string) => (await auditRows(prisma, targetId)).find((row) => row.phase === "SUCCESS");
  const activity = async (id: string) => (await listAdminAuditEvents({ workspaceId: id })).items.filter((event) => event.phase === "SUCCESS").map((event) => event.action);

  it("names the workspace and keeps before and after for a changed link", async () => {
    const link = await prisma.trackedLink.create({ data: { id: `link_${randomUUID()}`, workspaceId, slug: randomUUID(), destination: "https://old.example/" } });
    expect((await callAsOwner(operation.PATCH, { params: { kind: "tracked_link", id: link.id }, body: { action: "update_destination", version: 1, input: { destination: "https://new.example/" } } })).status).toBe(200);
    expect(await success(link.id)).toMatchObject({
      action: "operation.tracked_link.update_destination", workspaceId,
      before: { slug: link.slug, destination: "https://old.example/", version: 1 },
      after: { slug: link.slug, destination: "https://new.example/", version: 2 },
    });
  });

  it("shows a paused automation, an exported and a deleted contact in the workspace's activity, without the contact's details", async () => {
    const automation = await createTestAutomation(prisma, workspaceId);
    const contact = await prisma.automationContact.create({ data: { id: `contact_${randomUUID()}`, workspaceId, instagramAccountId: "ig_A", igScopedUserId: `p_${randomUUID()}`, email: "fan@private.test", notes: "private note" } });
    await callAsOwner(operation.PATCH, { params: { kind: "automation", id: automation.id }, body: { action: "pause", version: 1 } });
    await callAsOwner(operation.PATCH, { params: { kind: "contact", id: contact.id }, body: { action: "export_one", version: 1 } });
    await callAsOwner(operation.PATCH, { params: { kind: "contact", id: contact.id }, body: { action: "delete", version: 1 } });
    expect(await activity(workspaceId)).toEqual(expect.arrayContaining(["operation.automation.pause", "operation.contact.export_one", "operation.contact.delete"]));
    expect(await success(automation.id)).toMatchObject({ before: { name: "Guide", status: "ACTIVE" }, after: { name: "Guide", status: "PAUSED" } });
    const rows = JSON.stringify(await auditRows(prisma, contact.id));
    expect(rows).toContain("leadStatus");
    expect(rows).not.toMatch(/fan@private|private note/);
  });

  it("does the same for a connected account, a deletion preview and a deletion job", async () => {
    const account = await createTestInstagramAccount(prisma, workspaceId, { username: "acme_shop" });
    expect((await callAsOwner(integration.PATCH, { params: { provider: "instagram", id: account.id }, body: { action: "mark_expired", version: 1 } })).status).toBe(200);
    expect(await success(account.id)).toMatchObject({ workspaceId, before: { accountName: "@acme_shop", status: "CONNECTED" }, after: { accountName: "@acme_shop", status: "EXPIRED" } });

    const target = await createTestWorkspace(prisma);
    workspaceIds.push(target);
    expect((await callAsOwner(preview.POST, { method: "POST", body: { target: { kind: "WORKSPACE", id: target } } })).status).toBe(200);
    expect(await activity(target)).toEqual(["deletion.preview"]);

    const job = await prisma.adminDeletionJob.create({ data: { id: `del_${randomUUID()}`, targetKind: "WORKSPACE", targetId: target, state: "COMPLETED", progress: 100, irreversibleAt: new Date(), startedAt: new Date(), finishedAt: new Date(), impact: {}, impactVersion: 1, impactDigest: "x", requestedByUserId: "owner", requestedByEmail: "owner@example.test", reason: "test", idempotencyKey: randomUUID() } });
    expect((await callAsOwner(deletionJob.PATCH, { params: { id: job.id }, body: { action: "cancel" } })).status).toBe(409);
    expect((await auditRows(prisma, job.id)).at(-1)).toMatchObject({ phase: "FAILURE", workspaceId: target, before: { state: "COMPLETED" } });
    // One that does not exist is not "past the point of no return".
    expect(await callAsOwner(deletionJob.PATCH, { params: { id: `del_${randomUUID()}` }, body: { action: "cancel" } })).toMatchObject({ status: 404, body: { error: "deletion_job_not_found" } });
  });

  it("does the same for access that an invite code gave", async () => {
    const code = await prisma.premiumInviteCode.create({ data: { id: `invite_${randomUUID()}`, codeHash: randomUUID(), label: "Friend", planId: "plan_agency", createdByUserId: "owner" } });
    const until = new Date(Date.now() + 86_400_000);
    await prisma.premiumInviteRedemption.create({ data: { id: `premium_${randomUUID()}`, codeId: code.id, workspaceId, redeemedByUserId: "u", planId: "plan_agency", startsAt: new Date(), expiresAt: until } });
    expect((await callAsOwner(inviteAccess.DELETE, { method: "DELETE", params: { id: code.id } })).status).toBe(200);
    expect(await success(code.id)).toMatchObject({ workspaceId, before: { label: "Friend", accessEndsAt: until.toISOString() } });
  });

  it("says which invite code was revoked, and in whose workspace a used one stayed", async () => {
    const create = () => prisma.premiumInviteCode.create({ data: { id: `invite_${randomUUID()}`, codeHash: randomUUID(), label: "Friend", planId: "plan_agency", createdByUserId: "owner" } });
    const revoke = (id: string) => callAsOwner(invite.DELETE, { method: "DELETE", params: { id } });
    const [ready, used] = [await create(), await create()];
    await prisma.premiumInviteRedemption.create({ data: { id: `premium_${randomUUID()}`, codeId: used.id, workspaceId, redeemedByUserId: "u", planId: "plan_agency", startsAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) } });

    const revoked = await revoke(ready.id);
    expect(revoked.status).toBe(200);
    expect(revoked.text).not.toContain(ready.codeHash);
    expect(await success(ready.id)).toMatchObject({ workspaceId: null, before: { label: "Friend", revokedAt: null }, after: { revokedAt: expect.any(String) } });

    expect(await revoke(used.id)).toMatchObject({ status: 409, body: { error: "invite_code_used", message: expect.stringContaining("“End access”") } });
    expect((await auditRows(prisma, used.id)).map(({ phase, workspaceId: where, errorCode }) => ({ phase, where, errorCode }))).toEqual([
      { phase: "ATTEMPT", where: workspaceId, errorCode: null }, { phase: "FAILURE", where: workspaceId, errorCode: "invite_code_used" },
    ]);
  });

  it("says which workspace was created", async () => {
    const created = await callAsOwner(workspaces.POST, { method: "POST", body: { name: "Fresh", slug: `fresh-${randomUUID()}`.slice(0, 40), ownerUserId: newOwner.id } });
    expect(created.status).toBe(201);
    const id = (created.body.data as { id: string }).id;
    workspaceIds.push(id);
    expect(await activity(id)).toEqual(["workspace.create"]);
    expect(await success(id)).toMatchObject({ workspaceId: id, after: { name: "Fresh" } });
  });
});
