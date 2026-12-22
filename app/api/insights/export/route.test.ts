import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyLogEntry, ReplyLogQuery } from "@/src/lib/reply-export";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  getAutomation: vi.fn(),
  listAutomations: vi.fn(),
  getSavedTimeZone: vi.fn(),
  listReplyLog: vi.fn(),
  getMemberRole: vi.fn(),
  assertEntitled: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => mocks }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/entitlements/service")>()),
  getEntitlementService: () => ({ assertEntitled: mocks.assertEntitled }),
}));

const { EntitlementError } = await import("@/src/lib/entitlements/error");
const { GET } = await import("./route");

const comment: ReplyLogEntry = {
  type: "comment", id: "participant_1", participantId: "participant_1", automationId: "automation_1", personId: "1789000000000001",
  state: "LINK_SENT", createdAt: "2026-09-01T20:00:00.000Z",
};
const exported = async (query = "") => (await GET(new Request(`http://localhost/api/insights/export${query}`))).text();

describe("GET /api/insights/export", () => {
  beforeEach(() => {
    // A workspace of its own each time: exports are counted per workspace.
    mocks.getValidatedSession.mockReset().mockResolvedValue({ workspaceId: `workspace_${Math.random()}`, userId: "user_1" });
    mocks.getAutomation.mockReset().mockResolvedValue({ id: "automation_1" });
    mocks.listAutomations.mockReset().mockResolvedValue([{ id: "automation_1", name: "Diwali offer" }]);
    mocks.getSavedTimeZone.mockReset().mockResolvedValue(null);
    mocks.listReplyLog.mockReset().mockResolvedValue([]);
    mocks.getMemberRole.mockReset().mockResolvedValue("ADMIN");
    mocks.assertEntitled.mockReset().mockResolvedValue(undefined);
  });

  it("needs a plan with exports, like the contacts export, and names it", async () => {
    mocks.assertEntitled.mockRejectedValue(new EntitlementError("entitlement_required", "exports"));
    const response = await GET(new Request("http://localhost/api/insights/export"));
    expect(mocks.assertEntitled).toHaveBeenCalledWith(expect.stringMatching(/^workspace_/), "exports", 0);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "entitlement_required", capability: "exports", plan: { key: "growth", name: "Growth" } });
    expect(mocks.listReplyLog).not.toHaveBeenCalled();
  });

  it("refuses plain members", async () => {
    mocks.getMemberRole.mockResolvedValue("MEMBER");
    const response = await GET(new Request("http://localhost/api/insights/export"));
    expect(response.status).toBe(403);
    expect(mocks.listReplyLog).not.toHaveBeenCalled();
  });

  it("neutralizes formulas in matched keywords", async () => {
    mocks.listReplyLog.mockResolvedValue([{ ...comment, matchedKeyword: "+cmd|' /C calc'!A0" }]);
    expect(await exported()).toContain(",'+cmd|' /C calc'!A0,");
  });

  it("keeps the columns imports rely on, then says which automation, who, how many replies and by whose clock", async () => {
    mocks.listReplyLog.mockResolvedValue([
      { type: "reply", id: "delivery_1", automationId: "automation_2", personId: "1789000000000002", createdAt: "2026-09-02T04:00:00.000Z", deliveredAt: "2026-09-02T04:00:01.000Z" },
      { type: "reply", id: "delivery_2", automationId: "automation_1", participantId: "participant_1", personId: "1789000000000001", hasComment: true, createdAt: "2026-09-01T20:01:00.000Z", deliveredAt: "2026-09-01T20:01:00.000Z" },
      { ...comment, mediaId: "17895695668004550", matchedKeyword: "link", instagramUsername: "asha", deliveredAt: "2026-09-01T20:01:00.000Z", clickedAt: "2026-09-01T20:02:00.000Z" },
    ]);
    expect((await exported()).split("\n")).toEqual([
      "participant_id,automation_id,state,matched_keyword,media_id,created_at,delivered_at,clicked_at,instagram_username,automation_name,person_id,replies_sent,time_zone",
      "delivery_1,automation_2,REPLY_SENT,,,2026-09-02 09:30:00,2026-09-02 09:30:01,,,Deleted automation,'1789000000000002,1,Asia/Kolkata",
      "participant_1,automation_1,LINK_SENT,link,'17895695668004550,2026-09-02 01:30:00,2026-09-02 01:31:00,2026-09-02 01:32:00,asha,Diwali offer,'1789000000000001,1,Asia/Kolkata",
      "",
    ]);

    mocks.getSavedTimeZone.mockResolvedValue("Asia/Dubai");
    expect(await exported()).toContain(",2026-09-02 08:00:00,2026-09-02 08:00:01,,,Deleted automation,'1789000000000002,1,Asia/Dubai\n");
  });

  it("holds every line, however many there are", async () => {
    const all = Array.from({ length: 12_000 }, (_, index): ReplyLogEntry => ({ ...comment, id: `participant_${index}`, participantId: `participant_${index}` }));
    mocks.listReplyLog.mockImplementation(async (_workspaceId: string, { after, limit }: ReplyLogQuery) => {
      const start = after ? all.findIndex((entry) => entry.id === after.id) + 1 : 0;
      return all.slice(start, start + limit);
    });
    const lines = (await exported()).trimEnd().split("\n");
    expect(lines).toHaveLength(12_001);
    expect(lines.at(-1)).toMatch(/^participant_11999,/);
  });

  it("exports only the selected automation", async () => {
    const response = await GET(new Request("http://localhost/api/insights/export?automationId=automation_1"));
    expect(response.status).toBe(200);
    expect(mocks.getAutomation).toHaveBeenCalledWith(expect.any(String), "automation_1");
    expect(mocks.listReplyLog).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ automationId: "automation_1" }));

    mocks.getAutomation.mockResolvedValue(null);
    expect((await GET(new Request("http://localhost/api/insights/export?automationId=someone_elses"))).status).toBe(404);
  });
});
