import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { describeDeletedLinks } from "@/src/test/tracked-link-contract";

vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();

describe.skipIf(!url)("deleting a short link on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("@/src/lib/prisma");
  const { executeAdminOperation } = await import("@/src/lib/admin/operations/service");
  const repository = createPrismaRepository(prisma);
  const newWorkspace = async () => {
    const id = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(id, "owner@example.test", randomUUID());
    return id;
  };
  afterAll(async () => { await prisma.$disconnect(); });

  describeDeletedLinks({ repository: () => repository, newWorkspace });

  it("comes back whole when the owner console enables it", async () => {
    const own = await newWorkspace();
    const slug = `back-${randomUUID().slice(0, 8)}`;
    const link = await repository.createTrackedLink(own, { slug, destination: "https://example.com/" });
    await repository.deleteTrackedLink(own, link.id);
    const { version } = await prisma.trackedLink.findUniqueOrThrow({ where: { id: link.id } });

    await executeAdminOperation("tracked_link", link.id, { action: "enable", version, input: {} }, "user_owner");

    expect((await repository.getTrackedLinkBySlugPublic(slug))?.id).toBe(link.id);
    const [listed] = await repository.listTrackedLinks(own, 10);
    expect(listed).toMatchObject({ id: link.id });
    expect(listed?.deletedAt).toBeUndefined();
    expect(await repository.countTrackedLinks(own)).toEqual({ inUse: 1, deleted: 0 });
  });
});
