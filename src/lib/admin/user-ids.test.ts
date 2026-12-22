import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  getAdminUser: vi.fn(async (_id: string) => ({ id: "user" })),
  ok: vi.fn(async (..._args: unknown[]) => ({})),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/admin/request-guard", () => ({ requireAdminRead: vi.fn(async () => ({})), requireAdminWrite: mocks.guard }));
vi.mock("@/src/lib/admin/audit", () => ({ appendAdminAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/src/lib/admin/audit-snapshots", () => ({ userAuditSnapshot: vi.fn(async () => ({ email: "person@example.com" })), membershipAuditSnapshot: vi.fn(async () => null) }));
vi.mock("@/src/lib/admin/accounts-provider", () => ({ getAdminAccountsRepository: () => ({ getAdminUser: mocks.getAdminUser }) }));
vi.mock("@/src/lib/admin/user-service", () => ({ setAdminUserAccess: mocks.ok, updateAdminUser: mocks.ok, sendAdminPasswordReset: mocks.ok, changeAdminUserMembership: mocks.ok }));
vi.mock("@/src/lib/admin/workspace-service", () => ({ changeAdminWorkspaceMember: mocks.ok, removeAdminWorkspaceMember: mocks.ok, createAdminWorkspace: mocks.ok }));

const { DeletionTargetSchema } = await import("./deletion/target-schema");
const user = await import("@/app/api/admin/users/[userId]/route");
const access = await import("@/app/api/admin/users/[userId]/access/route");
const reset = await import("@/app/api/admin/users/[userId]/reset/route");
const memberships = await import("@/app/api/admin/users/[userId]/memberships/route");
const members = await import("@/app/api/admin/workspaces/[workspaceId]/members/route");
const workspaces = await import("@/app/api/admin/workspaces/route");

const STORED = "abcdef12-3456-4abc-8def-abcdef123456";
const TYPED = STORED.toUpperCase();
const request = (body?: object, query = "") => new Request(`https://admin.linkar.in/api/admin/x${query}`, body ? { method: "POST", body: JSON.stringify(body) } : undefined);
const person = { params: Promise.resolve({ userId: TYPED }) };
const workspace = { params: Promise.resolve({ workspaceId: "w1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.guard.mockResolvedValue({ owner: { userId: "owner", email: "owner@example.com" }, reason: "Test", action: "x", targetType: "user", targetId: "x" });
});

// Supabase finds an account by its id in capitals too. Linkar's own tables
// would not, and a person looks like someone without a workspace.
describe("a user id typed in capitals", () => {
  it("is read as the one that is stored, for a deletion", () => {
    expect(DeletionTargetSchema.parse({ kind: "USER", id: TYPED })).toEqual({ kind: "USER", id: STORED });
    expect(DeletionTargetSchema.parse({ kind: "WORKSPACE", id: "workspace_ABC" })).toEqual({ kind: "WORKSPACE", id: "workspace_ABC" });
  });

  it.each<[string, () => Promise<Response>]>([
    ["opening the person", () => user.GET(request(), person)],
    ["changing the address", () => user.PATCH(request({ email: "new@example.com" }), person)],
    ["changing access", () => access.POST(request({ action: "SUSPEND" }), person)],
    ["sending a password link", () => reset.POST(request({}), person)],
    ["changing a membership", () => memberships.POST(request({ action: "REMOVE", workspaceId: "w1" }), person)],
    ["changing a member", () => members.POST(request({ action: "TRANSFER_OWNERSHIP", userId: TYPED }), workspace)],
    ["removing a member", () => members.DELETE(request(undefined, `?userId=${TYPED}`), workspace)],
    ["creating a workspace", () => workspaces.POST(request({ name: "Bakery", slug: "bakery", ownerUserId: TYPED }))],
  ])("is read as the one that is stored when %s", async (_case, call) => {
    expect((await call()).status).toBeLessThan(300);
    const passedOn = JSON.stringify([mocks.getAdminUser.mock.calls, mocks.ok.mock.calls, mocks.guard.mock.calls.map(([, target]) => target)]);
    expect(passedOn).toContain(STORED);
    expect(passedOn).not.toContain(TYPED);
  });

  it("is refused when it is no id at all", async () => {
    const nobody = { params: Promise.resolve({ userId: "someone" }) };
    for (const answer of [await user.GET(request(), nobody), await access.POST(request({ action: "BAN" }), nobody), await reset.POST(request({}), nobody)]) {
      expect(answer.status).toBe(404);
    }
    expect((await members.DELETE(request(undefined, "?userId=someone"), workspace)).status).toBe(422);
    expect(mocks.ok).not.toHaveBeenCalled();
  });
});
