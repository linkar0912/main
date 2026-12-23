import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  listContactsByLeadStatus: vi.fn(),
  assertEntitled: vi.fn(),
  getMemberRole: vi.fn(),
  listAnswerShapes: vi.fn(),
  listCaptureQuestions: vi.fn(),
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ getMemberRole: mocks.getMemberRole, listContactsByLeadStatus: mocks.listContactsByLeadStatus, listAnswerShapes: mocks.listAnswerShapes, listCaptureQuestions: mocks.listCaptureQuestions, listMembers: async () => [] }) }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/entitlements/service")>()),
  getEntitlementService: () => ({ assertEntitled: mocks.assertEntitled }),
}));

const { GET } = await import("./route");
const { createMemoryRepository } = await import("@/src/lib/memory-repository");

describe("GET /api/contacts/export", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "u1", workspaceId: "w1" });
    mocks.listContactsByLeadStatus.mockReset();
    mocks.assertEntitled.mockReset().mockResolvedValue(undefined);
    mocks.getMemberRole.mockReset().mockResolvedValue("OWNER");
    mocks.listAnswerShapes.mockReset().mockResolvedValue([]);
    mocks.listCaptureQuestions.mockReset().mockResolvedValue([]);
  });

  it("refuses plain members before checking entitlements or loading contacts", async () => {
    mocks.getMemberRole.mockResolvedValue("MEMBER");

    const response = await GET(new Request("https://app.linkar.in/api/contacts/export"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "forbidden" });
    expect(mocks.assertEntitled).not.toHaveBeenCalled();
    expect(mocks.listContactsByLeadStatus).not.toHaveBeenCalled();
  });

  it("marks the CSV private and caps exports per workspace", async () => {
    mocks.getValidatedSession.mockResolvedValue({ userId: "u_cap", workspaceId: "w_cap" });
    mocks.listContactsByLeadStatus.mockResolvedValue([]);

    const first = await GET(new Request("https://app.linkar.in/api/contacts/export"));
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");

    for (let i = 1; i < 20; i++) await GET(new Request("https://app.linkar.in/api/contacts/export"));
    mocks.listContactsByLeadStatus.mockClear();
    const limited = await GET(new Request("https://app.linkar.in/api/contacts/export"));
    expect(limited.status).toBe(429);
    expect(mocks.listContactsByLeadStatus).not.toHaveBeenCalled();
  });

  it("neutralizes spreadsheet formulas in attacker-controlled fields", async () => {
    mocks.listContactsByLeadStatus.mockResolvedValue([{
      id: "contact_1",
      email: "=HYPERLINK(\"https://evil.example\",\"x\")",
      instagramAccountId: "ig_1",
      igScopedUserId: "person_1",
      leadStatus: "NEW",
      score: 0,
      tags: ["@cmd", "lead"],
      lastSeenAt: "2026-09-01T10:00:00.000Z",
      createdAt: "2026-08-31T10:00:00.000Z",
    }]);

    const csv = await (await GET(new Request("https://app.linkar.in/api/contacts/export"))).text();

    expect(csv).toContain("\"'=HYPERLINK(\"\"https://evil.example\"\",\"\"x\"\")\"");
    expect(csv).toContain(",'@cmd;lead,");
  });

  it("adds a column for each question people answered, after the columns imports rely on", async () => {
    const contact = {
      id: "contact_1", instagramAccountId: "ig_1", igScopedUserId: "person_1", instagramUsername: "asha", leadStatus: "NEW", score: 0, tags: [],
      lastSeenAt: "2026-12-20T10:00:00.000Z", createdAt: "2026-12-19T10:00:00.000Z",
    };
    const older = { ...contact, fields: { "field-1731913423000": "=cmd|' /C calc'!A0" }, emailCapturedBy: "automation_1" };
    const answered = { ...contact, id: "contact_2", igScopedUserId: "person_2", instagramUsername: "ravi", fields: { city: "पुणे" }, fieldAnswers: [{ id: "city", question: "आप किस शहर से हैं?", answer: "पुणे", at: "2026-12-20T10:00:00.000Z" }] };
    mocks.listContactsByLeadStatus.mockResolvedValue([older, answered, { ...contact, id: "contact_3" }]);
    mocks.listAnswerShapes.mockResolvedValue([older, answered]);
    mocks.listCaptureQuestions.mockResolvedValue([{ automationId: "automation_1", fieldId: "field-1731913423000", question: "=What's your name, {username}?" }]);

    const body = new Uint8Array(await (await GET(new Request("https://app.linkar.in/api/contacts/export"))).arrayBuffer());
    // Excel reads a file without this mark in the computer's own alphabet, and Hindi turns to noise.
    expect([...body.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = new TextDecoder().decode(body).trimEnd().split("\n");

    expect(lines[0]).toMatch(/^contact_id,email,.*,created_at,instagram_username,assignee_email,'=What's your name\?,आप किस शहर से हैं\?$/);
    expect(lines[1]).toMatch(/,asha,,'=cmd\|' \/C calc'!A0,$/);
    expect(lines[2]).toMatch(/,ravi,,,पुणे$/);
    expect(lines[3]).toMatch(/,asha,,,$/);
  });

  it("starts with the plain first header while nothing in the file needs the mark", async () => {
    mocks.listContactsByLeadStatus.mockResolvedValue([]);
    const body = new Uint8Array(await (await GET(new Request("https://app.linkar.in/api/contacts/export"))).arrayBuffer());
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(body)).toMatch(/^contact_id,/);
  });

  it("returns the literal export-feature contract before loading contacts", async () => {
    const { EntitlementError } = await import("@/src/lib/entitlements/service");
    mocks.assertEntitled.mockRejectedValue(new EntitlementError("entitlement_required", "exports"));

    const response = await GET(new Request("https://app.linkar.in/api/contacts/export"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "entitlement_required", capability: "exports", plan: { key: "growth", name: "Growth" } });
    expect(mocks.listContactsByLeadStatus).not.toHaveBeenCalled();
  });

  it("exports the complete CRM contact set, including contacts without email", async () => {
    mocks.listContactsByLeadStatus.mockResolvedValue([{
      id: "contact_1",
      email: undefined,
      instagramAccountId: "ig_1",
      igScopedUserId: "person_1",
      leadStatus: "ENGAGED",
      score: 4,
      tags: ["commenter", "priority"],
      assigneeUserId: "owner@example.com",
      suppressedAt: undefined,
      lastSeenAt: "2026-09-01T10:00:00.000Z",
      createdAt: "2026-08-31T10:00:00.000Z",
    }]);

    const response = await GET(new Request("https://app.linkar.in/api/contacts/export"));
    const csv = await response.text();

    expect(response.status).toBe(200);
    expect(mocks.listContactsByLeadStatus).toHaveBeenCalledWith("w1", expect.anything());
    expect(csv).toContain("contact_id,email,instagram_account_id,instagram_user_id,lead_status,score,tags,assignee,opted_out,last_seen_at,created_at");
    expect(csv).toContain("contact_1,,ig_1,person_1,ENGAGED,4,commenter;priority,owner@example.com,false");
    expect(csv.trimEnd().split("\n")).toHaveLength(2);
  });

  it("holds every contact once, also somebody who writes while the file is being made", async () => {
    const repository = createMemoryRepository();
    const start = Date.now();
    const total = 2_345;
    for (let index = 0; index < total; index += 1) {
      await repository.touchContact("w1", "ig_1", `person_${index}`, new Date(start - (index + 1) * 60_000).toISOString());
    }
    mocks.listContactsByLeadStatus.mockImplementation(async (...args: Parameters<typeof repository.listContactsByLeadStatus>) => {
      const page = await repository.listContactsByLeadStatus(...args);
      // The last one in line, and one who is in the file already, write now.
      if (!args[1].after) for (const person of [total - 1, 0]) await repository.touchContact("w1", "ig_1", `person_${person}`, new Date().toISOString());
      return page;
    });

    const csv = await (await GET(new Request("https://app.linkar.in/api/contacts/export"))).text();
    const people = csv.trimEnd().split("\n").slice(1).map((line) => line.split(",")[3]);
    expect(people).toHaveLength(total);
    expect(new Set(people).size).toBe(total);
  });

  it("holds only the contacts asked for, in the same words as the list", async () => {
    mocks.getValidatedSession.mockResolvedValue({ userId: "u_only", workspaceId: "w_only" });
    const repository = createMemoryRepository();
    for (const [person, day] of [["one", 1], ["two", 2], ["three", 3]] as const) {
      const { record } = await repository.touchContact("w_only", "ig_1", person, `2026-09-0${day}T06:00:00.000Z`);
      await repository.updateContactProfile("w_only", record.id, { tags: { add: [person === "two" ? "pune" : "delhi"], remove: [] }, ...(person === "three" ? { leadStatus: "CUSTOMER" as const } : {}) });
    }
    mocks.listContactsByLeadStatus.mockImplementation(repository.listContactsByLeadStatus);
    const people = async (query: string) => (await (await GET(new Request(`https://app.linkar.in/api/contacts/export?${query}`))).text()).trimEnd().split("\n").slice(1).map((line) => line.split(",")[3]);
    expect(await people("")).toEqual(["three", "two", "one"]);
    expect(await people("tag=delhi")).toEqual(["three", "one"]);
    expect(await people("tag=delhi&leadStatus=NEW")).toEqual(["one"]);
    expect(await people("q=pun")).toEqual(["two"]);
    expect(await people("lastSeenBefore=2026-09-03T06:00:00Z")).toEqual(["two", "one"]);
  });

  it("refuses a wrong filter before it counts as an export, and a member before that", async () => {
    mocks.getValidatedSession.mockResolvedValue({ userId: "u_wrong", workspaceId: "w_wrong" });
    mocks.listContactsByLeadStatus.mockResolvedValue([]);
    for (let i = 0; i < 25; i++) {
      const query = i % 2 ? "lastSeenBefore=tomorrow" : "leadStatus=FRIEND";
      expect((await GET(new Request(`https://app.linkar.in/api/contacts/export?${query}`))).status).toBe(400);
    }
    expect(mocks.assertEntitled).not.toHaveBeenCalled();
    expect((await GET(new Request("https://app.linkar.in/api/contacts/export"))).status).toBe(200);
    mocks.getMemberRole.mockResolvedValue("MEMBER");
    expect((await GET(new Request("https://app.linkar.in/api/contacts/export?lastSeenBefore=tomorrow"))).status).toBe(403);
  });

  it("opens correctly in Excel: ids stay whole, and Hindi is readable", async () => {
    const contact = {
      id: "contact_1", instagramAccountId: "17841400000000001", igScopedUserId: "1789569566800455", leadStatus: "NEW", score: 0, tags: ["दिवाली"],
      lastSeenAt: "2026-09-01T10:00:00.000Z", createdAt: "2026-08-31T10:00:00.000Z",
    };
    mocks.listContactsByLeadStatus.mockResolvedValue([contact]);
    const bytes = await (await GET(new Request("https://app.linkar.in/api/contacts/export"))).arrayBuffer();
    expect([...new Uint8Array(bytes).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toContain("\ncontact_1,,'17841400000000001,'1789569566800455,NEW,0,दिवाली,");
  });
});
