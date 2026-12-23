import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({ getValidatedSession: vi.fn() }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));

let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));

const { GET, PATCH } = await import("./route");

describe("GET /api/contacts/[id]", () => {
  beforeEach(() => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", workspaceId: "workspace_1" });
  });

  it("returns the resolved Instagram username used by the Inbox row", async () => {
    const touched = await repository.touchContact(
      "workspace_1",
      "ig_1",
      "person_1",
      "2026-09-02T08:07:00.000Z",
    );
    await repository.recordWebhookEvent("workspace_1", {
      providerEventId: "message_1",
      eventType: "message.received",
      receivedAt: "2026-09-02T08:07:00.000Z",
      payload: {
        accountId: "ig_1",
        recipientId: "person_1",
        senderUsername: "tejastelkar9",
      },
    });

    const response = await GET(
      new Request(`https://app.linkar.in/api/contacts/${touched.record.id}`),
      { params: Promise.resolve({ id: touched.record.id }) },
    );
    const body = await response.json();

    expect(body.data.contact.instagramUsername).toBe("tejastelkar9");
  });

  it("returns what the person answered, with the question", async () => {
    const automation = await repository.createAutomation("workspace_1", {
      name: "Webinar",
      definition: {
        version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [],
        emailCapture: { promptText: "Email?", confirmationText: "Thanks", fields: [{ id: "field-1731913423000", question: "What's your name?" }] },
      },
    });
    const { record } = await repository.touchContact("workspace_1", "ig_1", "person_1", "2026-12-20T08:00:00.000Z");
    const read = async () => {
      const response = await GET(new Request(`https://app.linkar.in/api/contacts/${record.id}`), { params: Promise.resolve({ id: record.id }) });
      return (await response.json()).data.contact.answers;
    };
    expect(await read()).toEqual([]);

    const question = { id: "field-1731913423000", question: "What's your name?" };
    await repository.beginContactFieldCollection("workspace_1", "ig_1", "person_1", [question], automation.id, "2026-12-20T08:01:00.000Z");
    await repository.recordContactFieldAnswer("workspace_1", "ig_1", "person_1", question.id, "Asha Verma", [], "2026-12-20T08:02:00.000Z");
    expect(await read()).toEqual([{ question: "What's your name?", answer: "Asha Verma", at: "2026-12-20T08:02:00.000Z" }]);
  });
});

describe("PATCH /api/contacts/[id] sourceAutomationId", () => {
  beforeEach(() => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", workspaceId: "workspace_1" });
  });

  function patch(id: string, body: unknown) {
    return PATCH(new Request(`https://app.linkar.in/api/contacts/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }), { params: Promise.resolve({ id }) });
  }

  it("refuses an automation id that does not belong to the workspace", async () => {
    const contact = (await repository.touchContact("workspace_1", "ig_1", "person_1", "2026-09-02T08:07:00.000Z")).record;
    const foreign = await repository.createAutomation("workspace_2", {
      name: "Other",
      definition: { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] },
    });

    const response = await patch(contact.id, { sourceAutomationId: foreign.id });

    expect(response.status).toBe(400);
    expect((await repository.getContactById("workspace_1", contact.id))?.sourceAutomationId).toBeUndefined();
  });

  it("accepts one of the workspace's own automations", async () => {
    const contact = (await repository.touchContact("workspace_1", "ig_1", "person_1", "2026-09-02T08:07:00.000Z")).record;
    const own = await repository.createAutomation("workspace_1", {
      name: "Mine",
      definition: { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] },
    });

    const response = await patch(contact.id, { sourceAutomationId: own.id });

    expect(response.status).toBe(200);
    expect((await response.json()).data.sourceAutomationId).toBe(own.id);
  });
});

describe("PATCH /api/contacts/[id] while a teammate has the same contact open", () => {
  let id = "";
  beforeEach(async () => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", email: "priya@example.test", workspaceId: "workspace_1" });
    await repository.ensureWorkspace("workspace_1", "priya@example.test", "user_1");
    await repository.addMember("workspace_1", "ravi@example.test", "MEMBER", "user_ravi");
    id = (await repository.touchContact("workspace_1", "ig_1", "person_1", "2026-09-02T08:07:00.000Z")).record.id;
  });
  const stored = async () => (await repository.getContactById("workspace_1", id))!;
  async function patch(body: unknown) {
    const response = await PATCH(new Request(`https://app.linkar.in/api/contacts/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ id }) });
    return { status: response.status, body: await response.json() };
  }

  it("leaves a teammate's newer note alone when only the stage is saved", async () => {
    await repository.updateContactProfile("workspace_1", id, { notes: "Promised a refund of Rs 1,200 by Friday" });
    expect((await patch({ leadStatus: "CUSTOMER", base: { leadStatus: "NEW" } })).status).toBe(200);
    expect(await stored()).toMatchObject({ leadStatus: "CUSTOMER", notes: "Promised a refund of Rs 1,200 by Friday" });
  });

  it("saves nothing and hands back the current values when both changed the note", async () => {
    await repository.updateContactProfile("workspace_1", id, { notes: "Promised a refund" });
    const answer = await patch({ notes: "Wants size M", leadStatus: "CUSTOMER", base: { notes: null, leadStatus: "NEW" } });
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ changed: ["notes"], data: { notes: "Promised a refund", leadStatus: "NEW" } });
    expect(await stored()).toMatchObject({ notes: "Promised a refund", leadStatus: "NEW" });

    // Saving again, now knowing the current note, goes through.
    expect((await patch({ notes: "Wants size M", base: { notes: "Promised a refund" } })).status).toBe(200);
    expect((await stored()).notes).toBe("Wants size M");
  });

  it("puts a line under the notes, whoever changed those meanwhile, and says when there is no room", async () => {
    await repository.updateContactProfile("workspace_1", id, { notes: "Promised a refund" });
    const added = await patch({ addNote: "  Refund paid  ", leadStatus: "CUSTOMER", base: { notes: null } });
    expect(added).toMatchObject({ status: 200, body: { data: { notes: "Promised a refund\nRefund paid", leadStatus: "CUSTOMER", noteAdded: true } } });
    expect((await patch({ leadStatus: "NEW" })).body.data).not.toHaveProperty("noteAdded");
    expect((await patch({ notes: "New start", addNote: "Size M" })).body.data.notes).toBe("New start\nSize M");

    const full = "x".repeat(3_998);
    await repository.updateContactProfile("workspace_1", id, { notes: full });
    expect((await patch({ addNote: "Size M" })).body.data).toMatchObject({ notes: full, noteAdded: false });
    for (const addNote of ["  ", "", null, 5, "x".repeat(4_001)]) expect((await patch({ addNote })).status).toBe(400);
    expect((await stored()).notes).toBe(full);
  });

  it("keeps a label a teammate added meanwhile", async () => {
    await repository.setContactTags("workspace_1", "ig_1", "person_1", ["vip", "pune"]);
    const answer = await patch({ tags: ["vip", "diwali"], base: { tags: ["vip"] } });
    expect(answer.body.data.tags).toEqual(["vip", "pune", "diwali"]);
    expect((await patch({ tags: ["pune"], base: { tags: ["vip", "pune", "diwali"] } })).body.data.tags).toEqual(["pune"]);
    // A tab from before this release sends no base: its list replaces the labels, as before.
    expect((await patch({ tags: ["only"] })).body.data.tags).toEqual(["only"]);
  });

  it("refuses more labels than a contact can hold instead of dropping some", async () => {
    const answer = await patch({ tags: Array.from({ length: 21 }, (_, index) => `t${index}`) });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toContain("20");
    expect((await stored()).tags).toEqual([]);
  });

  it("can be saved while its owner has left the team", async () => {
    await repository.updateContactProfile("workspace_1", id, { assigneeUserId: "user_gone" });
    expect((await patch({ notes: "Paid" })).status).toBe(200);
    // Tabs from before this release still send the owner with every save.
    expect((await patch({ notes: "Paid twice", assigneeUserId: "user_gone", leadStatus: "NEW" })).status).toBe(200);
    expect(await stored()).toMatchObject({ notes: "Paid twice", assigneeUserId: "user_gone" });
    expect((await patch({ assigneeUserId: "user_stranger" })).status).toBe(400);
  });

  it("tells a teammate when the contact becomes theirs, once", async () => {
    await patch({ assigneeUserId: "user_ravi", base: { assigneeUserId: null } });
    expect(await repository.listAssignmentNotices("workspace_1", "user_ravi", 10)).toEqual([expect.objectContaining({ contactId: id, byUserId: "user_1" })]);
    await repository.markAssignmentNoticeSeen("workspace_1", id, "user_ravi", new Date().toISOString());
    await patch({ assigneeUserId: "user_ravi", notes: "x" });
    await patch({ notes: "y" });
    expect(await repository.listAssignmentNotices("workspace_1", "user_ravi", 10)).toEqual([]);
    await patch({ assigneeUserId: "user_1" });
    expect(await repository.listAssignmentNotices("workspace_1", "user_1", 10)).toEqual([]);
  });
});

describe("GET /api/contacts/[id] while automations are paused", () => {
  let id = "";
  beforeEach(async () => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", email: "priya@example.test", workspaceId: "workspace_1" });
    id = (await repository.touchContact("workspace_1", "ig_1", "person_1", "2026-09-02T08:07:00.000Z")).record.id;
  });
  const read = async () => (await (await GET(new Request(`https://app.linkar.in/api/contacts/${id}?profile=0`), { params: Promise.resolve({ id }) })).json()).data.contact;

  it("says who paused them, since when and why", async () => {
    expect(await read()).toMatchObject({ automationsPaused: false });
    const until = new Date(Date.now() + 60_000).toISOString();
    await repository.pauseContactAutomations("workspace_1", "ig_1", "person_1", until, "manual_reply", { userId: "user_1", atIso: "2026-12-23T06:00:00.000Z" });
    expect(await read()).toMatchObject({ automationsPaused: true, pause: { kind: "manual_reply", until, since: "2026-12-23T06:00:00.000Z", byUserId: "user_1" } });
  });

  // Handoffs made before this release marked only the campaigns the person was in.
  it("explains a handoff from before the contact kept its own pause", async () => {
    const { record } = await repository.createParticipant({
      workspaceId: "workspace_1", automationId: "automation_1", instagramAccountId: "ig_1", sourceCommentId: "comment_1", sourceMediaId: "media_1",
      sourceMediaSnapshot: { id: "media_1", mediaType: "VIDEO", permalink: "https://www.instagram.com/reel/media_1", timestamp: "2026-09-01T05:00:00.000Z" },
      igScopedUserId: "person_1",
    });
    await repository.pauseParticipant(record.id, "Asked for a refund", "user_2", "2026-12-01T06:00:00.000Z");
    expect(await read()).toMatchObject({ automationsPaused: true, pause: { kind: "handoff", since: "2026-12-01T06:00:00.000Z", byUserId: "user_2", reason: "Asked for a refund" } });
  });
});
