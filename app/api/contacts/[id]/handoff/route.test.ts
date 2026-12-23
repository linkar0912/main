import { beforeEach, describe, expect, it, vi } from "vitest";
import { PAUSED_UNTIL_RESUMED } from "@/src/lib/automation/contact-pause";
import { processNormalizedEvent } from "@/src/lib/automation/runner";
import type { FlowDefinition } from "@/src/lib/automation/types";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const mocks = vi.hoisted(() => ({ getValidatedSession: vi.fn(), sendEmail: vi.fn(), emailApiKey: undefined as string | undefined }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/mailer", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("@/src/lib/env", async (original) => {
  const { getServerEnv } = await original<typeof import("@/src/lib/env")>();
  return { getServerEnv: () => ({ ...getServerEnv(), appUrl: "https://app.example.test", emailApiKey: mocks.emailApiKey, emailFrom: mocks.emailApiKey && "hello@example.test" }) };
});

let repository = createMemoryRepository();
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));

const { POST, DELETE } = await import("./route");

const context = (id: string) => ({ params: Promise.resolve({ id }) });

describe("/api/contacts/[id]/handoff", () => {
  let contactId = "";

  beforeEach(async () => {
    repository = createMemoryRepository();
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", email: "priya@example.test", workspaceId: "workspace_1" });
    mocks.sendEmail.mockReset().mockResolvedValue({ delivered: true, id: "email_1" });
    mocks.emailApiKey = undefined;
    contactId = (await repository.touchContact("workspace_1", "ig_1", "sender_1", "2026-09-01T06:00:00.000Z")).record.id;
    await repository.createParticipant({
      workspaceId: "workspace_1",
      automationId: "automation_1",
      instagramAccountId: "ig_1",
      sourceCommentId: "comment_1",
      sourceMediaId: "media_1",
      sourceMediaSnapshot: { id: "media_1", mediaType: "VIDEO", permalink: "https://www.instagram.com/reel/media_1", timestamp: "2026-09-01T05:00:00.000Z" },
      igScopedUserId: "sender_1",
    });
  });

  it("pauses automations on handoff and resumes them on DELETE", async () => {
    const handoff = await POST(new Request("https://app.linkar.in", {
      method: "POST",
      body: JSON.stringify({ reason: "Asked for a refund", pauseAutomations: true }),
    }), context(contactId));
    expect((await handoff.json()).data.pausedCount).toBe(1);
    expect(await repository.hasPausedParticipant("workspace_1", "ig_1", "sender_1")).toBe(true);

    const resume = await DELETE(new Request("https://app.linkar.in", { method: "DELETE" }), context(contactId));
    expect(resume.status).toBe(200);
    expect((await resume.json()).data.resumedCount).toBe(1);
    expect(await repository.hasPausedParticipant("workspace_1", "ig_1", "sender_1")).toBe(false);
  });

  const handOff = (id: string, body: Record<string, unknown>) => POST(new Request("https://app.linkar.in", {
    method: "POST",
    body: JSON.stringify(body),
  }), context(id));

  // Most people a team talks to never entered a comment campaign: there was
  // nothing to pause for them, the screen said "paused", and the next message
  // was answered by the bot.
  it("keeps automations silent for someone who was never in a campaign, until they are resumed", async () => {
    const definition = {
      version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hello" }],
    } as unknown as FlowDefinition;
    await repository.ensureWorkspace("workspace_1", "owner@linkar.in");
    await repository.upsertConnection({ workspaceId: "workspace_1", igUserId: "ig_1", username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    await repository.createAutomation("workspace_1", { name: "Greeting", definition, status: "ACTIVE", instagramAccountId: "ig_1" });
    const id = (await repository.touchContact("workspace_1", "ig_1", "sender_2", "2026-09-01T06:00:00.000Z")).record.id;

    const response = await handOff(id, { reason: "Asked for a refund", pauseAutomations: true });

    const { data } = await response.json();
    expect(data).toMatchObject({ automationsPaused: true, pause: { kind: "handoff", byUserId: "user_1", reason: "Asked for a refund" } });
    expect(data.pause.until).toBeUndefined();
    expect(Date.parse(data.pause.since)).toBeCloseTo(Date.now(), -4);
    expect(await repository.getContactById("workspace_1", id)).toMatchObject({ automationsPausedUntil: PAUSED_UNTIL_RESUMED, automationsPausedBy: "user_1" });
    const nextMessage = (externalId: string) => processNormalizedEvent({
      externalId, accountId: "ig_1", type: "message.received", recipientId: "sender_2", text: "Any news?", timestamp: Date.now() + 40 * 24 * 60 * 60 * 1_000,
    } as never, repository, {} as never);
    expect(await nextMessage("m1")).toMatchObject({ matched: 0, sent: 0 });

    await DELETE(new Request("https://app.linkar.in", { method: "DELETE" }), context(id));
    expect((await repository.getContactById("workspace_1", id))?.automationsPausedUntil).toBeUndefined();
    expect(await nextMessage("m2")).toMatchObject({ matched: 1 });
  });

  it("does not pause, or say so, when the box is not ticked", async () => {
    const { data } = await (await handOff(contactId, { reason: "Just so you know", pauseAutomations: false })).json();
    expect(data).toMatchObject({ automationsPaused: false, pausedCount: 0 });
    expect(await repository.hasPausedParticipant("workspace_1", "ig_1", "sender_1")).toBe(false);
  });

  it("keeps the owner and the notes, and adds the reason under them", async () => {
    await repository.ensureWorkspace("workspace_1", "owner@linkar.in");
    await repository.addMember("workspace_1", "agent@linkar.in", "MEMBER", "user_agent");
    await repository.updateContactProfile("workspace_1", contactId, { assigneeUserId: "user_agent", notes: "VIP, ships to Pune" });

    const handoff = await handOff(contactId, { reason: "Asked for a refund" });

    expect(handoff.status).toBe(200);
    expect((await handoff.json()).data).toMatchObject({ noteAdded: true, told: "agent@linkar.in" });
    const contact = (await repository.getContactById("workspace_1", contactId))!;
    expect(contact.assigneeUserId).toBe("user_agent");
    expect(contact.notes).toMatch(/^VIP, ships to Pune\n\d{1,2} \w+ 20\d\d, .* priya@example\.test handed this chat to agent@linkar\.in: Asked for a refund$/);
  });

  it("never cuts older notes to make room for the reason, and says so", async () => {
    const full = "x".repeat(3_990);
    await repository.updateContactProfile("workspace_1", contactId, { notes: full });
    expect((await (await handOff(contactId, { reason: "Asked for a refund" })).json()).data).toMatchObject({ noteAdded: false, automationsPaused: true });
    expect((await repository.getContactById("workspace_1", contactId))?.notes).toBe(full);
  });

  it("tells the new owner in the app, and by email only once email is set up", async () => {
    await repository.ensureWorkspace("workspace_1", "owner@linkar.in");
    await repository.addMember("workspace_1", "agent@linkar.in", "MEMBER", "user_agent");
    await repository.rememberContactUsernames("workspace_1", [{ instagramAccountId: "ig_1", igScopedUserId: "sender_1", username: "asha.verma" }]);

    const first = await handOff(contactId, { reason: "Asked for a refund", assigneeUserId: "user_agent" });
    expect((await first.json()).data).toMatchObject({ told: "agent@linkar.in" });
    expect(await repository.listAssignmentNotices("workspace_1", "user_agent", 10)).toEqual([
      expect.objectContaining({ contactId, username: "asha.verma", byUserId: "user_1", reason: "Asked for a refund" }),
    ]);
    expect(mocks.sendEmail).not.toHaveBeenCalled();

    mocks.emailApiKey = "key";
    await handOff(contactId, { reason: "Still waiting", assigneeUserId: "user_agent" });
    await vi.waitFor(() => expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: "agent@linkar.in",
      subject: expect.stringContaining("@asha.verma"),
      body: expect.stringContaining(`https://app.example.test/activity?contact=${contactId}`),
    })));
  });

  it("tells nobody when nobody owns the chat, or the person hands it to themselves", async () => {
    await repository.ensureWorkspace("workspace_1", "priya@example.test", "user_1");
    expect((await (await handOff(contactId, { reason: "Needs a person" })).json()).data.told).toBeUndefined();
    expect((await (await handOff(contactId, { reason: "Mine", assigneeUserId: "user_1" })).json()).data.told).toBeUndefined();
    expect(await repository.listAssignmentNotices("workspace_1", "user_1", 10)).toEqual([]);
  });

  it("still clears the owner and notes for a tab opened before this release that sends null", async () => {
    await repository.updateContactProfile("workspace_1", contactId, { assigneeUserId: "user_agent", notes: "Old note" });

    await handOff(contactId, { reason: "Escalated", assigneeUserId: null, notes: null });

    const contact = await repository.getContactById("workspace_1", contactId);
    expect(contact?.assigneeUserId).toBeUndefined();
    expect(contact?.notes).toMatch(/handed this chat over: Escalated$/);
    expect(contact?.notes).not.toContain("Old note");
  });

  it("works for a chat whose owner has left the team", async () => {
    await repository.ensureWorkspace("workspace_1", "priya@example.test", "user_1");
    await repository.updateContactProfile("workspace_1", contactId, { assigneeUserId: "user_gone" });
    expect((await handOff(contactId, { reason: "Refund", assigneeUserId: "user_gone" })).status).toBe(200);
    expect((await handOff(contactId, { reason: "Refund", assigneeUserId: "user_never" })).status).toBe(400);
  });

  it("hands over, but keeps an owner and notes a teammate saved meanwhile, and says so", async () => {
    await repository.ensureWorkspace("workspace_1", "priya@example.test", "user_1");
    await repository.addMember("workspace_1", "agent@linkar.in", "MEMBER", "user_agent");
    await repository.addMember("workspace_1", "ravi@linkar.in", "MEMBER", "user_ravi");
    await repository.updateContactProfile("workspace_1", contactId, { assigneeUserId: "user_ravi", notes: "Promised a refund by Friday" });

    const response = await handOff(contactId, {
      reason: "Refund", assigneeUserId: "user_agent", notes: "Prefers SMS", base: { assigneeUserId: "", notes: "" },
    });

    expect((await response.json()).data).toMatchObject({ notSaved: true, automationsPaused: true, noteAdded: true, told: "ravi@linkar.in" });
    const contact = await repository.getContactById("workspace_1", contactId);
    expect(contact?.assigneeUserId).toBe("user_ravi");
    expect(contact?.notes).toMatch(/^Promised a refund by Friday\n.* handed this chat to ravi@linkar\.in: Refund$/);
    expect(contact?.automationsPausedUntil).toBe(PAUSED_UNTIL_RESUMED);
  });

  it("rejects resuming a contact from another workspace", async () => {
    mocks.getValidatedSession.mockResolvedValue({ userId: "user_2", workspaceId: "workspace_2" });
    const response = await DELETE(new Request("https://app.linkar.in", { method: "DELETE" }), context(contactId));
    expect(response.status).toBe(404);
  });
});
