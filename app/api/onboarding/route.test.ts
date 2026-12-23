import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { createPrismaRepository, prisma } from "@/src/lib/prisma";
import { FACEBOOK_PAGES_OPEN } from "@/src/lib/facebook/availability";
import type { AutomationRepository, MemberRole } from "@/src/lib/repository";

const state = vi.hoisted(() => ({
  session: { userId: "u1", email: "priya.shah@studio.test", workspaceId: "w1" } as { userId: string; email: string; workspaceId: string } | null,
  role: "OWNER" as MemberRole | null,
  repository: null as unknown as AutomationRepository,
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: async () => state.session }));
vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => new Proxy(state.repository, {
    get(target, key) {
      if (key === "getMemberRole") return async () => state.role;
      return Reflect.get(target, key);
    },
  }),
}));

const { GET, PUT } = await import("./route");

function put(body: unknown): Request {
  return new Request("http://localhost/api/onboarding", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function view(response: Response) {
  return (await response.json()).data;
}

describe("/api/onboarding", () => {
  beforeEach(() => {
    state.session = { userId: "u1", email: "priya.shah@studio.test", workspaceId: "w1" };
    state.role = "OWNER";
    state.repository = createMemoryRepository();
  });

  it("requires a session", async () => {
    state.session = null;
    expect((await GET(new Request("http://localhost/api/onboarding"))).status).toBe(401);
    expect((await PUT(put({ step: 2 }))).status).toBe(401);
  });

  it("starts an owner at step one with a name guessed from the email", async () => {
    const data = await view(await GET(new Request("http://localhost/api/onboarding")));
    expect(data).toMatchObject({ flow: "owner", step: 1, answers: {}, suggestedName: "Priya", canConnect: true, completedAt: null });
  });

  it("offers Facebook Pages only to a workspace that has or had one, until Meta approves", async () => {
    const offered = async () => (await view(await GET(new Request("http://localhost/api/onboarding")))).facebookPages;
    expect(await offered()).toBe(FACEBOOK_PAGES_OPEN);
    await state.repository.upsertFacebookPage({ workspaceId: "w1", pageId: "p1", pageName: "Studio", facebookUserId: "f1", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    expect(await offered()).toBe(true);
  });

  it("saves answers per step and resumes where the owner left off", async () => {
    await PUT(put({ step: 3, answers: { name: "Priya", accountType: "brand" } }));
    await PUT(put({ step: 4, answers: { niches: ["fashion", "beauty"] } }));
    const data = await view(await GET(new Request("http://localhost/api/onboarding")));
    expect(data.step).toBe(4);
    expect(data.answers).toEqual({ name: "Priya", accountType: "brand", niches: ["fashion", "beauty"] });
    // The name is also the person's own display name.
    expect((await state.repository.getMemberOnboarding("w1", "priya.shah@studio.test"))?.displayName).toBe("Priya");
  });

  it("keeps both answers when two step saves arrive at the same time", async () => {
    const [niches, audience] = await Promise.all([
      PUT(put({ step: 4, answers: { niches: ["fashion"] } })),
      PUT(put({ step: 5, answers: { audience: "1k_10k" } })),
    ]);
    expect(niches.status).toBe(200);
    expect(audience.status).toBe(200);
    const data = await view(await GET(new Request("http://localhost/api/onboarding")));
    expect(data.answers).toEqual({ niches: ["fashion"], audience: "1k_10k" });
  });

  it("rejects values outside the enums and unknown fields", async () => {
    expect((await PUT(put({ answers: { accountType: "pirate" } }))).status).toBe(400);
    expect((await PUT(put({ answers: { goals: ["sell"], admin: true } }))).status).toBe(400);
    expect((await PUT(put({ step: 42 }))).status).toBe(400);
    expect((await PUT(put({ action: "delete-everything" }))).status).toBe(400);
    expect(await state.repository.getWorkspaceOnboarding("w1")).toBeNull();
  });

  it("marks a skip as skipped, not completed, and a finish as completed", async () => {
    let data = await view(await PUT(put({ action: "skip" })));
    expect(data.skippedAt).toEqual(expect.any(String));
    expect(data.completedAt).toBeNull();
    data = await view(await PUT(put({ action: "complete" })));
    expect(data).toMatchObject({ completedAt: expect.any(String), skippedAt: null, step: 9 });
  });

  it("lets the owner dismiss the Home cards for good", async () => {
    await PUT(put({ action: "dismiss-invite" }));
    await PUT(put({ action: "dismiss-plan" }));
    const record = await state.repository.getWorkspaceOnboarding("w1");
    expect(record?.inviteDismissedAt).toEqual(expect.any(String));
    expect(record?.planDismissedAt).toEqual(expect.any(String));
  });

  it("gives a team member the short flow and keeps them out of the workspace answers", async () => {
    state.role = "MEMBER";
    state.session = { userId: "u2", email: "arjun@studio.test", workspaceId: "w1" };
    let data = await view(await GET(new Request("http://localhost/api/onboarding")));
    expect(data).toMatchObject({ flow: "member", step: 1, canConnect: false });
    data = await view(await PUT(put({ step: 2, answers: { name: "Arjun", focus: "inbox" } })));
    expect(data.member).toEqual({ name: "Arjun", focus: "inbox" });
    expect((await PUT(put({ answers: { accountType: "brand" } }))).status).toBe(400);
    expect((await PUT(put({ step: 5 }))).status).toBe(400);
    expect((await PUT(put({ action: "dismiss-plan" }))).status).toBe(403);
    expect(await state.repository.getWorkspaceOnboarding("w1")).toBeNull();
    data = await view(await PUT(put({ action: "complete" })));
    expect(data.completedAt).toEqual(expect.any(String));
  });
});

describe("updateWorkspaceOnboarding", () => {
  const row = (answers: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
    workspaceId: "w1",
    answers,
    step: 3,
    completedAt: null,
    skippedAt: null,
    existingWorkspace: false,
    inviteDismissedAt: null,
    planDismissedAt: null,
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
    ...overrides,
  });

  function fakeClient(locks: Array<ReturnType<typeof row>[]>, inserted = 1) {
    const queryRaw = vi.fn(async () => locks.shift() ?? []);
    const executeRaw = vi.fn().mockResolvedValue(inserted);
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => row((data.answers ?? {}) as Record<string, unknown>, { step: data.step ?? 3 }));
    const transaction = { $queryRaw: queryRaw, $executeRaw: executeRaw, workspaceOnboarding: { update } };
    const client = { $transaction: vi.fn(async (work: (tx: typeof transaction) => unknown) => work(transaction)) } as unknown as typeof prisma;
    return { client, queryRaw, executeRaw, update };
  }

  it("memory: hands the current row to the change and applies what it returns", async () => {
    const memory = createMemoryRepository();
    const seen: unknown[] = [];
    await memory.updateWorkspaceOnboarding("w1", (current) => {
      seen.push(current);
      return { answers: { niches: ["fashion"] }, step: 4 };
    });
    const saved = await memory.updateWorkspaceOnboarding("w1", (current) => {
      seen.push(current?.answers);
      return { answers: { ...current?.answers, audience: "1k_10k" } };
    });
    expect(seen).toEqual([null, { niches: ["fashion"] }]);
    expect(saved).toMatchObject({ step: 4, answers: { niches: ["fashion"], audience: "1k_10k" }, existingWorkspace: false });
  });

  it("prisma: locks the row, merges from what is stored and writes inside the same transaction", async () => {
    const { client, queryRaw, executeRaw, update } = fakeClient([[row({ niches: ["fashion"] })]]);

    const saved = await createPrismaRepository(client).updateWorkspaceOnboarding("w1", (current) => ({
      answers: { ...current?.answers, audience: "1k_10k" },
      step: 5,
    }));

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [lockStatement] = queryRaw.mock.calls[0] as unknown as [{ sql: string; values: unknown[] }];
    expect(lockStatement.sql).toMatch(/FROM "WorkspaceOnboarding" WHERE "workspaceId" = \? FOR UPDATE/);
    expect(lockStatement.values).toEqual(["w1"]);
    expect(executeRaw).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ where: { workspaceId: "w1" }, data: { answers: { niches: ["fashion"], audience: "1k_10k" }, step: 5 } });
    expect(saved.answers).toEqual({ niches: ["fashion"], audience: "1k_10k" });
  });

  it("prisma: creates the row on the first save and treats it as new", async () => {
    const { client, executeRaw, update } = fakeClient([[], [row({}, { step: 1 })]]);
    const seen: unknown[] = [];

    await createPrismaRepository(client).updateWorkspaceOnboarding("w1", (current) => {
      seen.push(current);
      return { answers: { niches: ["fashion"] } };
    });

    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect((executeRaw.mock.calls[0][0] as { sql: string }).sql).toMatch(/ON CONFLICT \("workspaceId"\) DO NOTHING/);
    expect(seen).toEqual([null]);
    expect(update).toHaveBeenCalledWith({ where: { workspaceId: "w1" }, data: { answers: { niches: ["fashion"] } } });
  });

  it("prisma: merges into the answers of a first save that won the race to create the row", async () => {
    const { client } = fakeClient([[], [row({ niches: ["fashion"] })]], 0);
    const seen: unknown[] = [];

    await createPrismaRepository(client).updateWorkspaceOnboarding("w1", (current) => {
      seen.push(current?.answers);
      return { answers: { ...current?.answers, audience: "1k_10k" } };
    });

    expect(seen).toEqual([{ niches: ["fashion"] }]);
  });
});
