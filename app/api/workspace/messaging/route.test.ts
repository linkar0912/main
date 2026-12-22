import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  getMemberRole: vi.fn(),
  setMessagingWindow: vi.fn(),
  getMessagingWindow: vi.fn(),
  getSavedTimeZone: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => ({
    getMemberRole: mocks.getMemberRole,
    setMessagingWindow: mocks.setMessagingWindow,
    getMessagingWindow: mocks.getMessagingWindow,
    getSavedTimeZone: mocks.getSavedTimeZone,
  }),
}));

const { GET, PATCH } = await import("./route");

function patch(body: unknown): Request {
  return new Request("http://localhost/api/workspace/messaging", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("PATCH /api/workspace/messaging", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "u1", email: "a@linkar.in", workspaceId: "w1" });
    mocks.getMemberRole.mockReset().mockResolvedValue("ADMIN");
    mocks.setMessagingWindow.mockReset().mockResolvedValue(undefined);
  });

  it("lets a manager change quiet hours", async () => {
    const response = await PATCH(patch({ startHour: 22, endHour: 7, timezone: "UTC" }));
    expect(response.status).toBe(200);
    expect(mocks.setMessagingWindow).toHaveBeenCalledWith("w1", { startHour: 22, endHour: 7, timezone: "UTC" }, "UTC");
  });

  it("keeps the time zone through switching quiet hours off, and saves one without quiet hours", async () => {
    const repository = createMemoryRepository();
    mocks.setMessagingWindow.mockImplementation(repository.setMessagingWindow);
    mocks.getMessagingWindow.mockImplementation(repository.getMessagingWindow);
    mocks.getSavedTimeZone.mockImplementation(repository.getSavedTimeZone);
    const read = async () => (await GET(new Request("http://localhost/api/workspace/messaging"))).json();

    expect(await read()).toEqual({ data: null, timezone: null });
    const window = { startHour: 22, endHour: 7, timezone: "Asia/Dubai" };
    await PATCH(patch(window));
    expect(await read()).toEqual({ data: window, timezone: "Asia/Dubai" });
    // What a page opened before this release sends to switch quiet hours off.
    await PATCH(patch(null));
    expect(await read()).toEqual({ data: null, timezone: "Asia/Dubai" });
    expect((await PATCH(patch({ timezone: "Europe/London" }))).status).toBe(200);
    expect(await read()).toEqual({ data: null, timezone: "Europe/London" });
  });

  it("refuses an unknown time zone and half a window", async () => {
    for (const body of [{ timezone: "Not/AZone" }, { startHour: 22, timezone: "UTC" }, {}]) {
      expect((await PATCH(patch(body))).status).toBe(400);
    }
    expect(mocks.setMessagingWindow).not.toHaveBeenCalled();
  });

  it("refuses a plain member, including clearing the window", async () => {
    mocks.getMemberRole.mockResolvedValue("MEMBER");
    const response = await PATCH(patch(null));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
    expect(mocks.setMessagingWindow).not.toHaveBeenCalled();
  });
});
