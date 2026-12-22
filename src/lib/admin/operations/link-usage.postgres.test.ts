import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestAutomation, createTestWorkspace, TEST_DEFINITION } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("deleting a tracked link, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { getRepository } = await import("@/src/lib/repository-provider");
  const { executeAdminOperation } = await import("./service");
  const { createAdminOperationsRepository } = await import("./repository");
  const workspaceIds: string[] = [];
  let workspaceId = "";
  let slug = "";
  let id = "";

  const detail = async () => (await createAdminOperationsRepository(prisma, "s".repeat(48)).get("tracked_link", id))!;
  const effects = async () => (await detail()).effects!;
  const run = async (action: string) => {
    const { version } = await prisma.trackedLink.findUniqueOrThrow({ where: { id } });
    return executeAdminOperation("tracked_link", id, { action, version, input: {} }, "owner");
  };
  const reply = (text: string) => ({ ...TEST_DEFINITION, actions: [{ type: "private_reply", text }] });

  beforeEach(async () => {
    workspaceId = await createTestWorkspace(prisma);
    workspaceIds.push(workspaceId);
    // An underscore is a wildcard in SQL's LIKE.
    slug = `sale_${randomUUID().slice(0, 8)}`;
    id = `link_${randomUUID()}`;
    await prisma.trackedLink.create({ data: { id, workspaceId, slug, destination: "https://example.com/sale" } });
    await prisma.trackedLinkClick.createMany({ data: [1, 2, 3].map(() => ({ id: `click_${randomUUID()}`, linkId: id, workspaceId, ipHash: "abc" })) });
  });
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }); await prisma.$disconnect(); });

  it("names everything that would still send the link, and refuses", async () => {
    await createTestAutomation(prisma, workspaceId, { name: "Guide", status: "PAUSED", definition: reply(`Here: https://app.example.test/r/${slug.toUpperCase()}?x=1`) });
    await createTestAutomation(prisma, workspaceId, { name: "Longer name", definition: reply(`https://app.example.test/r/${slug}-2`) });
    await createTestAutomation(prisma, workspaceId, { name: "Wildcard", definition: reply(`https://app.example.test/r/${slug.replace("_", "x")}`) });
    await createTestAutomation(prisma, workspaceId, { name: "Archived", archivedAt: new Date(), definition: reply(`https://app.example.test/r/${slug}`) });
    await prisma.automationSequence.create({ data: { id: `sequence_${randomUUID()}`, workspaceId, name: "Welcome", steps: [{ id: "1", delayHours: 0, text: `Look: app.example.test/r/${slug}.` }] } });
    const broadcast = (name: string, status: string) => prisma.broadcast.create({ data: { id: `broadcast_${randomUUID()}`, workspaceId, name, status, segment: "all_contacts", text: `Now on: https://app.example.test/r/${slug}` } });
    await broadcast("Tomorrow", "PENDING");
    await broadcast("Last week", "COMPLETED");
    const other = await createTestWorkspace(prisma);
    workspaceIds.push(other);
    await createTestAutomation(prisma, other, { name: "Someone else's", definition: reply(`https://app.example.test/r/${slug}`) });

    const users = "Still used by “Guide” (automation), “Tomorrow” (broadcast), “Welcome” (sequence).";
    expect(await effects()).toMatchObject({
      delete: { refused: true, instead: "disable", lines: [users, "Take it out there first. Deleting it would also remove its 3 clicks for good.", expect.stringContaining("can be turned on again")] },
      disable: { lines: [users, expect.any(String)] },
    });
    await expect(run("delete")).rejects.toMatchObject({ status: 409, code: "link_in_use", publicMessage: `${users} Take it out there first, or turn the link off.` });

    await run("disable");
    expect(await prisma.trackedLinkClick.count({ where: { linkId: id } })).toBe(3);
    expect((await effects()).delete).not.toHaveProperty("instead");
  });

  it("deletes a link nobody uses, after saying what goes with it", async () => {
    const { delete: effect } = await effects();
    expect(effect.refused).toBeUndefined();
    expect(effect.lines.slice(0, 3)).toEqual([
      "Goes for good: the link and its 3 clicks. It stops opening in messages already sent.",
      "Its name is free afterwards. Another customer could take it, and messages already sent would open their page.",
      "No automation, sequence or waiting broadcast uses it.",
    ]);
    await run("delete");
    expect(await prisma.trackedLink.count({ where: { id } })).toBe(0);
  });

  it("says that the customer deleted a link, before it is brought back", async () => {
    expect((await detail()).attributes).not.toHaveProperty("deletedByCustomer");
    expect((await effects()).enable).toBeUndefined();
    await getRepository().deleteTrackedLink(workspaceId, id);
    expect(await detail()).toMatchObject({ status: "DISABLED", attributes: { deletedByCustomer: expect.stringMatching(/^2\d{3}-/) } });
    expect((await effects()).enable).toEqual({ lines: ["The customer deleted this link. Turned on, it opens again and is back in their list."] });
    await run("enable");
    expect((await detail()).attributes).not.toHaveProperty("deletedByCustomer");
    expect(await getRepository().getTrackedLinkBySlugPublic(slug)).toMatchObject({ id });
  });
});
