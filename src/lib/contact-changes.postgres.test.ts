import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { describeContactStore } from "@/src/test/contact-store-cases";
import { testDatabaseUrl } from "@/src/test/postgres";
import { Prisma } from "@prisma/client";
import { loadAnswerColumns } from "./contact-answers";
import type { ContactFilter } from "./contact-filter";
import { releaseContactsOfRemovedMembers, releaseContactsOfUser } from "./contact-owners";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("contacts on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("./prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });

  describeContactStore("the same rules as the memory store", () => repository);

  // Reading, changing in memory and writing back lost one of two changes made
  // at the same moment, every time.
  it("keeps both of two changes made at the same moment", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    for (let round = 0; round < 12; round += 1) {
      const person = `person_${round}`;
      const { record } = await repository.touchContact(workspaceId, "ig_1", person, "2026-12-20T06:00:00.000Z");
      await Promise.all([
        repository.addContactTags(workspaceId, "ig_1", person, ["commented"]),
        repository.addContactTags(workspaceId, "ig_1", person, ["clicked"]),
        repository.updateContactProfile(workspaceId, record.id, { tags: { add: ["vip"], remove: [] } }),
        repository.suppressContact(workspaceId, "ig_1", person, "2026-12-20T07:00:00.000Z"),
        repository.updateContactProfile(workspaceId, record.id, { leadStatus: "CUSTOMER" }),
        repository.updateContactProfile(workspaceId, record.id, { notes: "Promised a refund" }),
        ...Array.from({ length: 5 }, () => repository.bumpContactScore(workspaceId, "ig_1", person, 5)),
      ]);
      const contact = (await repository.getContactById(workspaceId, record.id))!;
      expect([...contact.tags].sort()).toEqual(["clicked", "commented", "opted_out", "vip"]);
      expect(contact).toMatchObject({ score: 40, leadStatus: "CUSTOMER", notes: "Promised a refund" });
    }
  }, 30_000);

  it("lets one of two people win the same field and tells the other", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    const { record } = await repository.touchContact(workspaceId, "ig_1", "person", "2026-12-20T06:00:00.000Z");
    const answers = await Promise.all(["one", "two", "three"].map((notes) =>
      repository.updateContactProfile(workspaceId, record.id, { notes }, { notes: null })));
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect((await repository.getContactById(workspaceId, record.id))!.notes).toBe(answers.find(Boolean)!.notes);
  });

  it("leaves the chats of a deleted account without an owner, in that person's workspaces only", async () => {
    const [mine, foreign] = [`workspace_${randomUUID()}`, `workspace_${randomUUID()}`];
    const user = `user_${randomUUID()}`;
    const ids: string[] = [];
    for (const workspaceId of [mine, foreign]) {
      await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
      const { record } = await repository.touchContact(workspaceId, "ig_1", "person", "2026-12-20T06:00:00.000Z");
      await repository.updateContactProfile(workspaceId, record.id, { assigneeUserId: user });
      ids.push(record.id);
    }
    await repository.addMember(mine, "ravi@example.test", "MEMBER", user);

    await prisma.$transaction([releaseContactsOfUser(prisma, user), prisma.workspaceMember.deleteMany({ where: { userId: user } })]);

    expect((await repository.getContactById(mine, ids[0]))!.assigneeUserId).toBeUndefined();
    expect((await repository.getContactById(foreign, ids[1]))!.assigneeUserId).toBe(user);
  });

  it("does the same for people who were taken out of the workspace", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    const [gone, stays] = [`user_${randomUUID()}`, `user_${randomUUID()}`];
    await repository.addMember(workspaceId, "ravi@example.test", "MEMBER", stays);
    for (const user of [gone, stays]) {
      const { record } = await repository.touchContact(workspaceId, "ig_1", user, "2026-12-20T06:00:00.000Z");
      await repository.updateContactProfile(workspaceId, record.id, { assigneeUserId: user });
    }

    await releaseContactsOfRemovedMembers(prisma, workspaceId);

    expect((await repository.getContact(workspaceId, "ig_1", gone))!.assigneeUserId).toBeUndefined();
    expect((await repository.getContact(workspaceId, "ig_1", stays))!.assigneeUserId).toBe(stays);
  });

  // Contacts from before this release have `fields` only, and some rows hold JSON null.
  it("finds the questions of answers collected before this release", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    const automation = await repository.createAutomation(workspaceId, {
      name: "Webinar",
      definition: {
        version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [],
        emailCapture: { promptText: "Email?", confirmationText: "Thanks", fields: [{ id: "field-1731913423000", question: "Best phone number?" }] },
      },
    });
    for (const [person, fields] of [["a", { "field-1731913423000": "+919876543210" }], ["b", { gone: "yes" }], ["c", null]] as const) {
      const { record } = await repository.touchContact(workspaceId, "ig_1", person, "2026-12-20T06:00:00.000Z");
      await prisma.automationContact.update({ where: { id: record.id }, data: { fields: fields ?? Prisma.JsonNull, emailCapturedBy: automation.id } });
    }
    const answers = await loadAnswerColumns(repository, workspaceId);
    expect(answers.columns).toEqual(["Best phone number?", "Gone"]);
    expect(answers.cells((await repository.getContact(workspaceId, "ig_1", "a"))!)).toEqual(["+919876543210", undefined]);
    expect(answers.cells((await repository.getContact(workspaceId, "ig_1", "c"))!)).toEqual([undefined, undefined]);
  });

  it("filters by moments in UTC whatever the database's own time zone is", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    await repository.touchContact(workspaceId, "ig_1", "early", "2026-12-20T06:00:00.000Z");
    await repository.touchContact(workspaceId, "ig_1", "late", "2026-12-20T08:00:00.000Z");
    const found = await prisma.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe(`SET LOCAL TIME ZONE 'Asia/Kolkata'`);
      const there = createPrismaRepository(transaction as never);
      const people = async (filter: ContactFilter, after?: { lastSeenAt: string; id: string }) => (await there.listContactsByLeadStatus(workspaceId, { limit: 5, filter, ...(after ? { after } : {}) }));
      const [latest] = await people({ firstSeenFrom: "2026-12-20T00:00:00.000Z" });
      return {
        after: await people({ lastSeenFrom: "2026-12-20T07:00:00.000Z" }),
        before: await people({ lastSeenBefore: "2026-12-20T07:00:00.000Z", firstSeenBefore: "2026-12-20T07:00:00.000Z" }),
        nextPage: await people({ firstSeenFrom: "2026-12-20T00:00:00.000Z" }, { lastSeenAt: latest.lastSeenAt, id: latest.id }),
        counts: await there.countContactsByLeadStatus(workspaceId, undefined, { lastSeenFrom: "2026-12-20T07:00:00.000Z" }),
      };
    });
    expect(found.after.map((one) => one.igScopedUserId)).toEqual(["late"]);
    expect(found.before.map((one) => one.igScopedUserId)).toEqual(["early"]);
    expect(found.nextPage.map((one) => one.igScopedUserId)).toEqual(["early"]);
    expect(found.counts.NEW).toBe(1);
  });

  it("stamps changes in UTC whatever the database's own time zone is", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    const { record } = await repository.touchContact(workspaceId, "ig_1", "person", "2026-12-20T06:00:00.000Z");
    const updated = await prisma.$transaction(async (transaction) => {
      await transaction.$executeRawUnsafe(`SET LOCAL TIME ZONE 'Asia/Kolkata'`);
      return createPrismaRepository(transaction as never).updateContactProfile(workspaceId, record.id, { notes: "x" });
    });
    expect(Math.abs(Date.parse(updated!.updatedAt) - Date.now())).toBeLessThan(60_000);
  });
});
