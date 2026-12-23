import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({ getValidatedSession: vi.fn() }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));

const { GET } = await import("./route");

describe("GET /api/automations/[id]/versions", () => {
  beforeEach(() => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", workspaceId: "workspace_1", email: "owner@example.test" });
  });

  it("reaches every version, 50 at a time", async () => {
    const automation = await repository.createAutomation("workspace_1", {
      name: "Guide",
      definition: { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] },
    });
    for (let index = 0; index < 120; index += 1) await repository.snapshotAutomation("workspace_1", automation.id, "user_1");
    const read = async (query = "") => {
      const response = await GET(new Request(`http://localhost/api/automations/${automation.id}/versions${query}`), { params: Promise.resolve({ id: automation.id }) });
      const body = await response.json() as { data: { version: number }[]; hasMore: boolean };
      return { numbers: body.data.map((version) => version.version), hasMore: body.hasMore };
    };

    const first = await read();
    const second = await read(`?before=${first.numbers.at(-1)}`);
    const third = await read(`?before=${second.numbers.at(-1)}`);

    expect([first.hasMore, second.hasMore, third.hasMore]).toEqual([true, true, false]);
    expect([...first.numbers, ...second.numbers, ...third.numbers]).toEqual(Array.from({ length: 120 }, (_, index) => 120 - index));
  });

  it("asks the database for nothing it cannot compare", async () => {
    const automation = await repository.createAutomation("workspace_1", {
      name: "Guide",
      definition: { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] },
    });
    const list = vi.spyOn(repository, "listAutomationVersions");
    for (const before of ["1e309", "99999999999999999999", "12.5", "x", ""]) {
      const response = await GET(new Request(`http://localhost/api/automations/${automation.id}/versions?before=${before}`), { params: Promise.resolve({ id: automation.id }) });
      expect(response.status, before).toBe(200);
    }
    expect(list.mock.calls.map((call) => call[3])).toEqual([2_147_483_647, 2_147_483_647, 12, undefined, undefined]);
  });
});
