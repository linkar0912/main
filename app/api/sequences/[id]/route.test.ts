import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  updateSequence: vi.fn(),
  deleteSequence: vi.fn(),
  getMemberRole: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", () => ({
  getValidatedSession: mocks.getValidatedSession,
}));

vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => ({ updateSequence: mocks.updateSequence, deleteSequence: mocks.deleteSequence, getMemberRole: mocks.getMemberRole }),
}));

const { PATCH, DELETE } = await import("./route");
const context = { params: Promise.resolve({ id: "sequence_1" }) };

describe("/api/sequences/[id] session validation", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue(null);
    mocks.updateSequence.mockReset();
    mocks.deleteSequence.mockReset();
  });

  it("rejects a revoked session before updating", async () => {
    const response = await PATCH(new Request("http://localhost/api/sequences/sequence_1", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAUSED" }),
    }), context);
    expect(response.status).toBe(401);
    expect(mocks.updateSequence).not.toHaveBeenCalled();
  });

  it("rejects a revoked session before deleting", async () => {
    const response = await DELETE(new Request("http://localhost/api/sequences/sequence_1", { method: "DELETE" }), context);
    expect(response.status).toBe(401);
    expect(mocks.deleteSequence).not.toHaveBeenCalled();
  });

  it.each([["OWNER", 200], ["ADMIN", 200], ["MEMBER", 403], [null, 403]])("lets owners and admins delete, like an automation: %s", async (role, status) => {
    mocks.getValidatedSession.mockResolvedValue({ userId: "u1", workspaceId: "w1", email: "a@example.com" });
    mocks.getMemberRole.mockReset().mockResolvedValue(role);
    mocks.deleteSequence.mockResolvedValue(true);
    const response = await DELETE(new Request("http://localhost/api/sequences/sequence_1", { method: "DELETE" }), context);
    expect(response.status).toBe(status);
    expect(mocks.deleteSequence).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
});
