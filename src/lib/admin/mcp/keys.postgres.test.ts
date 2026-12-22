import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();
const OWNER = randomUUID();

describe.skipIf(!url)("MCP keys, on Postgres", async () => {
  if (!url) return;
  process.env.PLATFORM_OWNER_USER_IDS = OWNER;
  const { prisma } = await import("@/src/lib/prisma");
  const { getRepository } = await import("@/src/lib/repository-provider");
  const { authenticateAdminMcpKey, listAdminMcpKeys, MAX_ACTIVE_MCP_KEYS, mintAdminMcpKey, revokeAdminMcpKey } = await import("./keys");
  const owner = { userId: OWNER, email: "owner@example.test", sessionId: "browser", aal: "aal2" as const };
  const mint = (label: string) => mintAdminMcpKey({ owner, label, scope: "READ", ttlDays: 90 });
  afterAll(async () => {
    await prisma.adminMcpKey.deleteMany({ where: { ownerUserId: OWNER } });
    await prisma.platformUserControl.deleteMany({ where: { userId: OWNER } });
    await prisma.$disconnect();
  });

  it("shows, counts and accepts the same keys after the owner signed out everywhere", async () => {
    const old = [];
    for (let index = 0; index < MAX_ACTIVE_MCP_KEYS; index += 1) old.push(await mint(`Old ${index}`));
    await expect(mint("One too many")).rejects.toMatchObject({ code: "mcp_key_limit" });
    await expect(authenticateAdminMcpKey(old[0].token)).resolves.toMatchObject({ keyId: old[0].key.id });

    await new Promise((resolve) => setTimeout(resolve, 20));
    await getRepository().revokeUserSessions(OWNER, new Date().toISOString());
    await expect(authenticateAdminMcpKey(old[0].token)).rejects.toMatchObject({ code: "invalid_mcp_key" });
    expect(new Set((await listAdminMcpKeys(OWNER)).map((key) => key.status))).toEqual(new Set(["SIGNED_OUT"]));

    const fresh = await mint("New laptop");
    expect(fresh.key.status).toBe("ACTIVE");
    await expect(authenticateAdminMcpKey(fresh.token)).resolves.toMatchObject({ keyId: fresh.key.id });
  });

  it("always lists a key that works, however many came after it, so that it can be revoked", async () => {
    const [working] = (await listAdminMcpKeys(OWNER)).filter((key) => key.status === "ACTIVE");
    await prisma.adminMcpKey.createMany({
      data: Array.from({ length: 60 }, (_, index) => ({
        id: `mcpkey_${randomUUID()}`, ownerUserId: OWNER, ownerEmail: owner.email, label: `Daily ${index}`, scope: "READ" as const, tokenHash: randomUUID(), tokenPrefix: "lkadm_x",
        createdAt: new Date(Date.now() + index), expiresAt: new Date(Date.now() + 86_400_000), revokedAt: new Date(),
      })),
    });
    const listed = await listAdminMcpKeys(OWNER);
    expect(listed).toHaveLength(51);
    expect(listed.at(-1)).toMatchObject({ id: working.id, status: "ACTIVE" });
    expect((await revokeAdminMcpKey({ id: working.id, ownerUserId: OWNER })).status).toBe("REVOKED");
    expect(await listAdminMcpKeys(OWNER)).toHaveLength(50);
  });
});
