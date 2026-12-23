import { randomUUID } from "node:crypto";

import type { MemberRole } from "@/src/lib/repository";

export type TestPerson = { userId: string; email: string; memberId: string };
export type ToolAnswer = { status: number; isError: boolean; value: Record<string, any>; texts: string[] };

/**
 * For tests that go the whole way Claude does: a real key, the real address,
 * the app's own routes and a real Postgres (see postgres.ts). Call it after
 * testDatabaseUrl(), and in the test file itself mock "server-only" and
 * "@/src/lib/meta/profile-picture", as app/api/mcp/mcp.postgres.test.ts does.
 * Every id is random, so files can share one database.
 */
export async function workspaceKeyBench() {
  const { prisma } = await import("@/src/lib/prisma");
  const { mintWorkspaceKey } = await import("@/src/lib/workspace-mcp/keys");
  const { POST } = await import("@/app/api/mcp/route");
  const workspaceIds: string[] = [];
  const userIds: string[] = [];

  async function addPerson(workspaceId: string, role: MemberRole): Promise<TestPerson> {
    const person = { userId: randomUUID(), email: `${randomUUID()}@example.test`, memberId: `member_${randomUUID()}` };
    await prisma.workspaceMember.create({ data: { id: person.memberId, workspaceId, userId: person.userId, email: person.email, role } });
    userIds.push(person.userId);
    return person;
  }

  /** `planId`: plan_free, plan_creator, plan_growth or plan_agency. */
  async function workspace({ name = "Acme", planId = "plan_agency" }: { name?: string; planId?: string } = {}): Promise<{ id: string; owner: TestPerson }> {
    const id = `workspace_${randomUUID()}`;
    workspaceIds.push(id);
    await prisma.workspace.create({ data: { id, name, slug: id } });
    await prisma.workspaceEntitlement.create({ data: { workspaceId: id, planId } });
    return { id, owner: await addPerson(id, "OWNER") };
  }

  function mint(workspaceId: string, person: Pick<TestPerson, "userId">, input: { canWrite?: boolean; label?: string } = {}, now?: Date) {
    return mintWorkspaceKey({ workspaceId, userId: person.userId, label: input.label ?? "Laptop", canWrite: input.canWrite ?? true, days: 90 }, now);
  }

  /** A workspace, its owner and a key of theirs that may change things. */
  async function ownerKey(input: { name?: string; planId?: string } = {}): Promise<{ id: string; owner: TestPerson; token: string }> {
    const { id, owner } = await workspace(input);
    return { id, owner, token: (await mint(id, owner)).token };
  }

  async function memberKey(workspaceId: string, role: MemberRole = "MEMBER"): Promise<{ person: TestPerson; token: string }> {
    const person = await addPerson(workspaceId, role);
    return { person, token: (await mint(workspaceId, person)).token };
  }

  /** One JSON-RPC message to the address, as Claude sends it. */
  function send(token: string, message: object, headers: Record<string, string> = {}): Promise<Response> {
    return POST(new Request("http://localhost:3000/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
    }));
  }

  /** One tool call. `value` is the answer read as JSON; for a file it holds nothing, read `texts`. */
  async function call(token: string, name: string, input: Record<string, unknown> = {}): Promise<ToolAnswer> {
    const response = await send(token, { method: "tools/call", params: { name, arguments: input } });
    const body = await response.json();
    if (response.status !== 200 || !body.result) return { status: response.status, isError: true, value: body, texts: [] };
    const texts = (body.result.content as { text: string }[]).map(({ text }) => text);
    let value = {};
    try { value = JSON.parse(texts[0]); } catch { /* a file */ }
    return { status: 200, isError: Boolean(body.result.isError), value, texts };
  }

  /** For afterAll. */
  async function cleanUp(): Promise<void> {
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.platformUserControl.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.$disconnect();
  }

  return { prisma, workspace, addPerson, mint, ownerKey, memberKey, send, call, cleanUp };
}
