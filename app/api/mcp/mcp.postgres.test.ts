import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestInstagramAccount } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench, type TestPerson } from "@/src/test/workspace-key";

// The whole way from a key to the database: the real endpoint, the app's own
// routes and the store. No request reaches Supabase or Meta.

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/meta/profile-picture", () => ({
  loadProfilePictureUrl: async () => null,
  peekProfilePictureUrl: () => null,
  clearProfilePictureCache: () => undefined,
}));

/** The key routes, as somebody signed in to the browser. */
const session = vi.hoisted(() => ({ current: null as null | { userId: string; email: string; workspaceId: string } }));
vi.mock("@/src/lib/auth/require-role", async (importActual) => {
  const actual = await importActual<typeof import("@/src/lib/auth/require-role")>();
  return {
    ...actual,
    requireRole: async (request: Request, allowed: readonly ("OWNER" | "ADMIN" | "MEMBER")[] = actual.MANAGER_ROLES) => {
      const current = session.current;
      if (!current) return actual.requireRole(request, allowed);
      const { getRepository } = await import("@/src/lib/repository-provider");
      const role = await getRepository().getMemberRole(current.workspaceId, current.email);
      return role && allowed.includes(role) ? { ok: true, session: current, role } : { ok: false, error: Response.json({ error: "forbidden" }, { status: 403 }) };
    },
  };
});

const url = testDatabaseUrl();

describe.skipIf(!url)("the Claude connection, from a key to the database", async () => {
  if (!url) return;
  // As behind the live proxy; without it no network address counts.
  process.env.TRUSTED_PROXY_HOPS = "1";
  const { prisma, workspace, addPerson, mint, send, call, cleanUp } = await workspaceKeyBench();
  const { endKeysOfPerson, MAX_KEYS_PER_MEMBER } = await import("@/src/lib/workspace-mcp/keys");
  const { runWithWorkspaceKey } = await import("@/src/lib/workspace-mcp/principal");
  const { POST } = await import("./route");
  const keysRoute = await import("@/app/api/workspace/mcp-keys/route");
  const keyRoute = await import("@/app/api/workspace/mcp-keys/[id]/route");
  const inBrowser = (workspaceId: string, person: TestPerson) => { session.current = { workspaceId, userId: person.userId, email: person.email }; };
  const keyRequest = (method: string, body?: object) => new Request("http://localhost:3000/api/workspace/mcp-keys", { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });

  beforeEach(() => { session.current = null; });
  afterAll(cleanUp);

  it("says which workspace a key opens, for whom, and with which accounts", async () => {
    const { id, owner } = await workspace();
    await createTestInstagramAccount(prisma, id, { igUserId: "1789", username: "acme.shop" });
    const { token } = await mint(id, owner);
    const { isError, value } = await call(token, "whoami");
    expect(isError).toBe(false);
    expect(value).toMatchObject({
      workspace: { id, name: "Acme" },
      actingAs: { email: owner.email, role: "OWNER" },
      key: { label: "Laptop", mayChangeThings: true },
      plan: { key: "agency" },
      instagramAccounts: [{ instagramAccountId: "1789", username: "acme.shop", status: "CONNECTED" }],
      facebookPages: [],
    });
    expect(value.untrustedText.fields).toContain("workspace.name");
  });

  it("introduces itself, and lists only tools a read-only key may use", async () => {
    const { id, owner } = await workspace();
    const { token } = await mint(id, owner, { canWrite: false });
    const hello = await (await send(token, { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } })).json();
    expect(hello.result.serverInfo).toMatchObject({ name: "linkar", title: "Linkar" });
    expect(hello.result.instructions).toContain("Start with whoami");
    const { result } = await (await send(token, { method: "tools/list" })).json();
    expect(result.tools.length).toBeGreaterThan(0);
    expect(result.tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint)).toBe(true);
  });

  it("acts with the role its member has now", async () => {
    const { id } = await workspace();
    const admin = await addPerson(id, "ADMIN");
    const { token } = await mint(id, admin);
    expect((await call(token, "whoami")).value.actingAs.role).toBe("ADMIN");
    await prisma.workspaceMember.update({ where: { id: admin.memberId }, data: { role: "MEMBER" } });
    expect((await call(token, "whoami")).value.actingAs.role).toBe("MEMBER");
  });

  describe("stops at once", () => {
    async function works(token: string): Promise<number> { return (await call(token, "whoami")).status; }

    it("when it is ended, has run out or was never made", async () => {
      const { id, owner } = await workspace();
      const { key, token } = await mint(id, owner);
      expect(await works(token)).toBe(200);
      inBrowser(id, owner);
      expect((await keyRoute.DELETE(keyRequest("DELETE"), { params: Promise.resolve({ id: key.id }) })).status).toBe(200);
      session.current = null;
      expect(await works(token)).toBe(401);
      const old = await mint(id, owner, {}, new Date(Date.now() - 91 * 86_400_000));
      expect(await works(old.token)).toBe(401);
      expect(await works(`lkapp_${"a".repeat(43)}`)).toBe(401);
      expect(await works("")).toBe(401);
    });

    it("when its member leaves, also after they are invited again", async () => {
      const { id } = await workspace();
      const member = await addPerson(id, "MEMBER");
      const { token } = await mint(id, member);
      expect(await works(token)).toBe(200);
      await prisma.workspaceMember.delete({ where: { id: member.memberId } });
      expect(await works(token)).toBe(401);
      await prisma.workspaceMember.create({ data: { id: `member_${randomUUID()}`, workspaceId: id, userId: member.userId, email: member.email, role: "MEMBER" } });
      expect(await works(token)).toBe(401);
    });

    it("when its member signs out everywhere, and a key made after that works", async () => {
      const { id, owner } = await workspace();
      const { token } = await mint(id, owner, {}, new Date(Date.now() - 60_000));
      expect(await works(token)).toBe(200);
      const now = new Date();
      await prisma.platformUserControl.create({ data: { userId: owner.userId, sessionInvalidBefore: now, signInInvalidBefore: now } });
      expect(await works(token)).toBe(401);
      expect(await works((await mint(id, owner, {}, new Date(now.getTime() + 1_000))).token)).toBe(200);
      inBrowser(id, owner);
      const { data } = await (await keysRoute.GET(keyRequest("GET"))).json();
      expect(data.keys.map((one: { status: string }) => one.status).sort()).toEqual(["ACTIVE", "SIGNED_OUT"]);
    });

    it("when its member gets a new password, in every workspace of theirs and in nobody else's", async () => {
      const { id, owner } = await workspace();
      const other = await workspace();
      const seat = { ...owner, memberId: `member_${randomUUID()}` };
      await prisma.workspaceMember.create({ data: { id: seat.memberId, workspaceId: other.id, userId: seat.userId, email: seat.email, role: "MEMBER" } });
      const [here, there, colleague] = await Promise.all([mint(id, owner), mint(other.id, seat), mint(other.id, other.owner)]);
      await endKeysOfPerson(owner.userId);
      expect(await Promise.all([here, there, colleague].map(({ token }) => works(token)))).toEqual([401, 401, 200]);
    });

    it("while its member or the workspace is suspended, and never opens another workspace instead", async () => {
      const { id, owner } = await workspace();
      const other = await workspace();
      await prisma.workspaceMember.create({ data: { id: `member_${randomUUID()}`, workspaceId: other.id, userId: owner.userId, email: owner.email, role: "ADMIN" } });
      const { token } = await mint(id, owner);
      await prisma.workspace.update({ where: { id }, data: { status: "SUSPENDED" } });
      expect(await works(token)).toBe(401);
      await prisma.workspace.update({ where: { id }, data: { status: "ACTIVE" } });
      expect(await works(token)).toBe(200);
      await prisma.platformUserControl.create({ data: { userId: owner.userId, status: "SUSPENDED" } });
      expect(await works(token)).toBe(401);
    });
  });

  describe("keys", () => {
    it("are shown once, stored as a digest, and ten at most", async () => {
      const { id, owner } = await workspace();
      inBrowser(id, owner);
      const response = await keysRoute.POST(keyRequest("POST", { label: "Laptop", canWrite: true, days: 30 }));
      expect(response.status).toBe(201);
      const { data } = await response.json();
      expect(data.token).toMatch(/^lkapp_[\w-]{43}$/);
      expect(JSON.stringify(await prisma.workspaceMcpKey.findMany({ where: { workspaceId: id } }))).not.toContain(data.token);
      const listed = await (await keysRoute.GET(keyRequest("GET"))).json();
      expect(listed.data).toMatchObject({ address: expect.stringMatching(/\/api\/mcp$/), seesAll: true, keys: [{ id: data.key.id, status: "ACTIVE", owner: { you: true } }] });
      expect(JSON.stringify(listed)).not.toContain(data.token);
      for (let made = 1; made < MAX_KEYS_PER_MEMBER; made += 1) await mint(id, owner);
      expect((await keysRoute.POST(keyRequest("POST", { label: "One more", canWrite: false, days: 30 }))).status).toBe(409);
    });

    it("refuse a missing name, another lifetime and unknown fields", async () => {
      const { id, owner } = await workspace();
      inBrowser(id, owner);
      for (const body of [{ label: " ", canWrite: true, days: 90 }, { label: "Laptop", canWrite: true, days: 4000 }, { label: "Laptop", days: 90 }, { label: "Laptop", canWrite: true, days: 90, workspaceId: "other" }]) {
        expect((await keysRoute.POST(keyRequest("POST", body))).status).toBe(400);
      }
    });

    it("belong to who made them; owners and admins see and end all of their workspace", async () => {
      const { id, owner } = await workspace();
      const member = await addPerson(id, "MEMBER");
      const mine = await mint(id, member, { label: "Mine" });
      const theirs = await mint(id, owner, { label: "Theirs" });
      const stranger = await workspace();

      inBrowser(id, member);
      expect((await (await keysRoute.GET(keyRequest("GET"))).json()).data.keys.map((one: { label: string }) => one.label)).toEqual(["Mine"]);
      expect((await keyRoute.DELETE(keyRequest("DELETE"), { params: Promise.resolve({ id: theirs.key.id }) })).status).toBe(404);
      inBrowser(stranger.id, stranger.owner);
      expect((await keyRoute.DELETE(keyRequest("DELETE"), { params: Promise.resolve({ id: mine.key.id }) })).status).toBe(404);
      expect((await call(mine.token, "whoami")).status).toBe(200);
      inBrowser(id, owner);
      expect((await (await keysRoute.GET(keyRequest("GET"))).json()).data.keys).toHaveLength(2);
      expect((await keyRoute.DELETE(keyRequest("DELETE"), { params: Promise.resolve({ id: mine.key.id }) })).status).toBe(200);
      expect((await call(mine.token, "whoami")).status).toBe(401);
    });

    it("cannot be made, listed or ended with a key", async () => {
      const { id, owner } = await workspace();
      const { key } = await mint(id, owner);
      const principal = { keyId: key.id, label: key.label, canWrite: true, expiresAt: key.expiresAt, userId: owner.userId, email: owner.email, workspaceId: id, role: "OWNER" as const };
      const statuses = await runWithWorkspaceKey(principal, async () => [
        (await keysRoute.GET(keyRequest("GET"))).status,
        (await keysRoute.POST(keyRequest("POST", { label: "Another", canWrite: true, days: 365 }))).status,
        (await keyRoute.DELETE(keyRequest("DELETE"), { params: Promise.resolve({ id: key.id }) })).status,
      ]);
      expect(statuses).toEqual([403, 403, 403]);
    });
  });

  it("answers all of many calls at the same moment, also from two keys of one person", async () => {
    const { id, owner } = await workspace();
    const keys = await Promise.all([mint(id, owner), mint(id, owner)]);
    const answers = await Promise.all(Array.from({ length: 30 }, (_, index) => call(keys[index % 2]!.token, "whoami")));
    expect(answers.filter(({ isError }) => isError)).toEqual([]);
  });

  it("slows down a client that keeps trying an ended key, and nobody else on its network", async () => {
    const { id, owner } = await workspace();
    const { token } = await mint(id, owner);
    const network = { "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7" };
    const ended = `lkapp_${"b".repeat(43)}`;
    const statuses = [];
    for (let attempt = 0; attempt < 31; attempt += 1) statuses.push((await send(ended, { method: "ping" }, network)).status);
    expect(statuses).toEqual([...Array<number>(30).fill(401), 429]);
    expect((await send(token, { method: "ping" }, network)).status).toBe(200);
  });

  it("refuses other websites, long bodies, batches and other formats", async () => {
    const { id, owner } = await workspace();
    const { token } = await mint(id, owner);
    expect((await send(token, { method: "ping" }, { origin: "https://example.com" })).status).toBe(403);
    expect((await send(token, { method: "ping" }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await send(token, { method: "ping" }, { "mcp-protocol-version": "1999-01-01" })).status).toBe(400);
    expect((await send(token, { method: "ping", params: { filler: "a".repeat(1_000_001) } })).status).toBe(413);
    const batch = await POST(new Request("http://localhost:3000/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "[]" }));
    expect(batch.status).toBe(400);
  });
});
