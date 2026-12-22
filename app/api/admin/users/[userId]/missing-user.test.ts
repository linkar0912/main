import { beforeEach, expect, it, vi } from "vitest";

import { callAsOwner } from "@/src/test/console-fixtures";

const mocks = vi.hoisted(() => ({ getAdminUser: vi.fn(), update: vi.fn(), access: vi.fn(), audit: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/admin/accounts-provider", () => ({ getAdminAccountsRepository: () => ({ getAdminUser: mocks.getAdminUser }) }));
vi.mock("@/src/lib/admin/user-service", () => ({ updateAdminUser: mocks.update, setAdminUserAccess: mocks.access }));
vi.mock("@/src/lib/admin/audit", () => ({ appendAdminAuditEvent: mocks.audit }));
vi.mock("@/src/lib/admin/challenges", () => ({ consumeAdminChallenge: async () => undefined }));
const { PATCH } = await import("./route");
const { POST } = await import("./access/route");

const params = { userId: "33333333-3333-4333-8333-333333333333" };
beforeEach(() => { vi.clearAllMocks(); mocks.getAdminUser.mockResolvedValue(null); mocks.audit.mockResolvedValue(undefined); });

it("says that the user does not exist, and logs the try", async () => {
  await expect(callAsOwner(PATCH, { params, body: { email: "new@acme.test" } })).resolves.toMatchObject({ status: 404, body: { error: "user_not_found" } });
  await expect(callAsOwner(POST, { method: "POST", params, body: { action: "BAN" } })).resolves.toMatchObject({ status: 404, body: { error: "user_not_found" } });
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.access).not.toHaveBeenCalled();
  expect(mocks.audit.mock.calls.map(([event]) => [event.action, event.phase, event.errorCode])).toEqual([
    ["user.update", "ATTEMPT", undefined], ["user.update", "FAILURE", "user_not_found"],
    ["user.access.ban", "ATTEMPT", undefined], ["user.access.ban", "FAILURE", "user_not_found"],
  ]);
});
