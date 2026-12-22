import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({ session: vi.fn() }));
let repository = createMemoryRepository();
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.session }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
const { PATCH } = await import("./route");

const rename = (body: string) => PATCH(new Request("https://app.linkar.in/api/workspace/name", { method: "PATCH", headers: { "content-type": "application/json" }, body }));
const as = (name: string) => mocks.session.mockResolvedValue({ userId: name, email: `${name}@example.com`, workspaceId: "w1" });

beforeEach(async () => {
  repository = createMemoryRepository();
  await repository.ensureWorkspace("w1", "owner@example.com", "owner");
  await repository.addMember("w1", "member@example.com", "MEMBER", "member");
});

describe("PATCH /api/workspace/name", () => {
  it("renames the workspace for owners and admins", async () => {
    as("owner");
    const response = await rename(JSON.stringify({ name: "  Priya's\n bakery  " }));
    expect([response.status, await response.json()]).toEqual([200, { data: { name: "Priya's bakery" } }]);
    expect(await repository.getWorkspaceLabel("w1")).toBe("Priya's bakery");
    // Any script is a name.
    expect((await rename(JSON.stringify({ name: "प्रिया" }))).status).toBe(200);

    as("member");
    expect((await rename(JSON.stringify({ name: "Mine" }))).status).toBe(403);
    mocks.session.mockResolvedValue(null);
    expect((await rename(JSON.stringify({ name: "Mine" }))).status).toBe(401);
    expect(await repository.getWorkspaceLabel("w1")).toBe("प्रिया");
  });

  it("refuses a name nobody could read", async () => {
    as("owner");
    for (const body of ["null", "nonsense", "{}", JSON.stringify({ name: "   " }), JSON.stringify({ name: "---" }), JSON.stringify({ name: "a".repeat(81) }), JSON.stringify({ name: 7 })]) {
      expect((await rename(body)).status, body).toBe(400);
    }
  });
});
