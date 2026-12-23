import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { withoutLinkarLine } from "@/src/lib/automation/linkar-line";
import type { AutomationRunnerClient } from "@/src/lib/automation/runner";
import type { FlowDefinition, NormalizedEvent } from "@/src/lib/automation/types";
import type { AutomationRepository, WorkspaceStatus } from "@/src/lib/repository";
import { sealSecret } from "@/src/lib/security/secrets";

/**
 * Somebody who said STOP hears nothing until they ask for messages again, also
 * when their contact was deleted since. Through the real runners, for both
 * stores: src/lib/automation/opt-out.test.ts and opt-out.postgres.test.ts.
 */
const KEY = randomBytes(32).toString("hex");
const HOUR = 60 * 60_000;
const POST = { id: "post_1", mediaType: "IMAGE" as const, permalink: "https://www.instagram.com/p/post_1/", timestamp: "2026-12-01T09:00:00.000Z" };
const AUTOMATIONS: Record<string, FlowDefinition> = {
  Guide: { version: 1, trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Here is the guide" }] },
  Price: { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: "Rs 499" }] },
  Course: {
    version: 1, trigger: { type: "message", match: "keyword", keywords: ["course"] }, conditions: [],
    actions: [{ type: "send_text", text: "It starts in May" }, { type: "send_text", text: "It takes six weeks" }],
    emailCapture: { promptText: "Where shall we send the plan?", confirmationText: "It is on its way", retryText: "That is no address" },
  },
  Welcome: { version: 1, trigger: { type: "first_contact" }, conditions: [], actions: [{ type: "send_text", text: "Welcome!" }] },
  Launch: {
    version: 2,
    trigger: { type: "comment", source: "specific_media", mediaIds: [POST.id], mediaSnapshots: [POST], match: "keyword", keywords: ["link"] },
    publicReplies: ["Check your messages!"],
    openingMessage: { text: "Want the link?", optInButtonLabel: "Send it" },
    followGate: { required: false, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" },
    delivery: { text: "Here it is!", url: "https://shop.example.com/launch" },
  },
};

async function shop(store: AutomationRepository) {
  // Imported here, because the shared database client reads its address when it is imported.
  const { processNormalizedEvent } = await import("@/src/lib/automation/runner");
  const { processDueSequences } = await import("@/src/lib/automation/sequence-runner");
  const workspaceId = `workspace_${randomUUID()}`;
  const account = `ig_${randomUUID()}`;
  await store.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
  const connect = (status: "CONNECTED" | "EXPIRED") =>
    store.upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: sealSecret("token", KEY), status });
  await connect("CONNECTED");
  for (const [name, definition] of Object.entries(AUTOMATIONS)) {
    await store.createAutomation(workspaceId, { name, definition, status: "ACTIVE", instagramAccountId: account });
  }

  let sent: string[] = [];
  let whileSending: { text: string; work: () => Promise<unknown> } | undefined;
  const send = async (message: unknown) => {
    const text = withoutLinkarLine(typeof message === "string" ? message : (message as { text: string }).text);
    sent.push(text);
    if (whileSending?.text === text) await whileSending.work();
    return { message_id: `mid_${randomUUID()}`, recipient_id: "somebody", id: `reply_${randomUUID()}` };
  };
  const client = {
    sendPrivateReply: async (_connection: unknown, _comment: string, message: unknown) => send(message),
    replyToComment: async (_connection: unknown, _comment: string, text: string) => send(text),
    sendDirectMessage: async (_connection: unknown, _person: string, message: unknown) => send(message),
    getUserFollowStatus: async () => ({ isUserFollowingBusiness: true }),
    getMedia: async () => POST,
  } as unknown as AutomationRunnerClient;

  /** Everything that goes out while `work` runs, in order. */
  const during = async (work: () => Promise<unknown>) => {
    sent = [];
    await work();
    return [...sent].sort();
  };
  // Whether a START counts depends on what came first, so no two events share a moment.
  let clock = Date.now() - 10 * 60_000;
  type Received = Partial<NormalizedEvent> & Pick<NormalizedEvent, "type" | "text" | "recipientId">;
  const handle = (event: Received) => processNormalizedEvent(
    { id: `event_${randomUUID()}`, accountId: account, timestamp: clock += 1_000, ...event },
    store, { client, tokenEncryptionKey: KEY, interactionSecret: "s".repeat(48), campaignsEnabled: true, finalAttempt: true },
  );
  const receive = (event: Received) => during(() => handle(event));
  return {
    workspaceId,
    account,
    connect,
    switchTo: (status: WorkspaceStatus) => store.setWorkspaceLifecycle(workspaceId, { status, reason: "test", actorUserId: "user", at: new Date().toISOString() }),
    writes: (person: string, text: string) => receive({ type: "message.received", text, recipientId: person }),
    /** They write `text`, and STOP at the moment `answer` goes out. */
    writesAndStops(person: string, text: string, answer: string) {
      whileSending = { text: answer, work: () => handle({ type: "message.received", text: "STOP", recipientId: person }) };
      return receive({ type: "message.received", text, recipientId: person });
    },
    comments: (person: string, text: string) => receive({ type: "comment.created", text, recipientId: person, commentId: `comment_${randomUUID()}`, mediaId: POST.id }),
    /** What a sequence with one step sends this person. */
    async sequence(person: string) {
      const { id } = await store.createSequence(workspaceId, { name: "Tips", status: "ACTIVE", steps: [{ id: "s1", delayHours: 0, text: "Here's a tip" }] });
      const contact = await store.getContact(workspaceId, account, person);
      await store.enrollContactInSequence(workspaceId, id, contact!.id, 0, new Date(Date.now() - 1_000).toISOString());
      return during(() => processDueSequences(store, { client, tokenEncryptionKey: KEY, batchSize: 500 }));
    },
    broadcastTo: async () => (await store.listBroadcastRecipients(workspaceId, "all_contacts", 100)).recipients.map(({ igScopedUserId }) => igScopedUserId),
  };
}

export function describeOptOut(
  name: string,
  store: () => AutomationRepository,
  { deleteContact, putOverPlan }: {
    deleteContact?: (workspaceId: string, person: string) => Promise<unknown>;
    putOverPlan?: (account: string) => Promise<unknown>;
  } = {},
) {
  describe(name, () => {
    it("answers a person who is new to the account", async () => {
      const { writes, comments, sequence, broadcastTo } = await shop(store());
      expect(await comments("asha", "guide")).toEqual(["Here is the guide"]);
      expect(await comments("asha", "link")).toEqual(["Check your messages!", "Want the link?"]);
      expect(await writes("asha", "price")).toEqual(["Rs 499", "Welcome!"]);
      expect(await sequence("asha")).toEqual(["Here's a tip"]);
      expect(await writes("asha", "thanks!")).toEqual([]);
      await vi.waitFor(async () => expect(await broadcastTo()).toEqual(["asha"]));
    });

    it("stays silent for somebody who opted out and whose contact is gone, until that is lifted", async () => {
      const { workspaceId, account, writes, comments, sequence, broadcastTo } = await shop(store());
      const optedOutAt = new Date(Date.now() - HOUR).toISOString();
      await store().recordMessagingOptOut({ workspaceId, instagramAccountId: account, igScopedUserId: "asha", source: "contact_deleted", optedOutAt });

      expect(await comments("asha", "guide")).toEqual([]);
      expect(await comments("asha", "link")).toEqual([]);
      expect(await store().getContact(workspaceId, account, "asha")).toBeNull();
      // A message brings the contact back, opted out from the start.
      expect(await writes("asha", "price")).toEqual([]);
      expect(await store().getContact(workspaceId, account, "asha")).toMatchObject({ suppressedAt: optedOutAt, tags: ["opted_out"] });
      expect(await writes("asha", "price")).toEqual([]);
      expect(await writes("asha", "stop")).toEqual([]);
      expect(await comments("asha", "guide")).toEqual([]);
      expect(await sequence("asha")).toEqual([]);
      expect(await broadcastTo()).toEqual([]);
      // Nobody else is affected.
      expect(await comments("ravi", "guide")).toEqual(["Here is the guide"]);
    });

    it("sends nothing more of an answer once STOP has come in", async () => {
      const { workspaceId, account, writes, writesAndStops } = await shop(store());
      await writes("asha", "price");
      const sent = await writesAndStops("asha", "course", "It starts in May");
      expect(sent).toEqual([expect.stringMatching(/won't receive/), "It starts in May"]);
      const [course] = (await store().listAutomations(workspaceId)).filter(({ name: title }) => title === "Course");
      expect(await store().listAutomationExecutions(workspaceId, course.id, 10)).toMatchObject([{ status: "SENT", reason: expect.stringContaining("no more messages") }]);
      expect((await store().getContact(workspaceId, account, "asha"))?.state).not.toBe("AWAITING_EMAIL");
    });

    it("hears about the opt-out from a second STOP only once", async () => {
      const { workspaceId, account, writes } = await shop(store());
      await store().recordMessagingOptOut({ workspaceId, instagramAccountId: account, igScopedUserId: "asha", source: "stop", optedOutAt: new Date(Date.now() - HOUR).toISOString() });
      expect(await writes("asha", "stop")).toEqual([]);
    });

    it("answers a comment again when the opt-out is lifted", async () => {
      const { workspaceId, account, comments } = await shop(store());
      await store().recordMessagingOptOut({ workspaceId, instagramAccountId: account, igScopedUserId: "asha", source: "contact_deleted", optedOutAt: new Date(Date.now() - HOUR).toISOString() });
      await store().clearMessagingOptOut(workspaceId, account, "asha");
      expect(await comments("asha", "guide")).toEqual(["Here is the guide"]);
    });

    it("remembers a STOP apart from the contact", async () => {
      const { workspaceId, account, writes, comments } = await shop(store());
      expect(await writes("asha", "stop")).toEqual([expect.stringMatching(/won't receive any more automated messages/)]);
      const { suppressedAt } = (await store().getContact(workspaceId, account, "asha"))!;
      expect(await store().findMessagingOptOut(workspaceId, account, "asha"))
        .toEqual({ workspaceId, instagramAccountId: account, igScopedUserId: "asha", source: "stop", optedOutAt: suppressedAt });
      await deleteContact?.(workspaceId, "asha");
      expect(await comments("asha", "guide")).toEqual([]);
      expect(await writes("asha", "price")).toEqual([]);
    });

    describe.each<{ now: string; status: WorkspaceStatus; connection: "CONNECTED" | "EXPIRED" }>([
      { now: "the workspace is suspended", status: "SUSPENDED", connection: "CONNECTED" },
      { now: "the workspace is about to be deleted", status: "DELETION_PENDING", connection: "CONNECTED" },
      { now: "the workspace is suspended and its account has to be connected again", status: "SUSPENDED", connection: "EXPIRED" },
    ])("while $now", ({ status, connection }) => {
      it("counts a STOP, also from somebody who never wrote before", async () => {
        const { writes, comments, broadcastTo, switchTo, connect } = await shop(store());
        expect(await writes("asha", "price")).toEqual(["Rs 499", "Welcome!"]);
        await connect(connection);
        await switchTo(status);
        expect(await writes("asha", "stop")).toEqual([]);
        expect(await writes("ravi", "stop")).toEqual([]);

        await switchTo("ACTIVE");
        await connect("CONNECTED");
        for (const person of ["asha", "ravi"]) {
          expect(await comments(person, "guide")).toEqual([]);
          expect(await comments(person, "link")).toEqual([]);
          expect(await writes(person, "price")).toEqual([]);
        }
        expect(await broadcastTo()).toEqual([]);
      });

      it("counts a START, unless a STOP came after it", async () => {
        const { workspaceId, account, writes, comments, switchTo, connect } = await shop(store());
        for (const person of ["asha", "ravi"]) await writes(person, "stop");
        await store().recordMessagingOptOut({ workspaceId, instagramAccountId: account, igScopedUserId: "meera", source: "contact_deleted", optedOutAt: new Date(Date.now() - HOUR).toISOString() });
        await connect(connection);
        await switchTo(status);
        for (const person of ["asha", "ravi", "meera"]) expect(await writes(person, "start")).toEqual([]);
        expect(await writes("ravi", "stop")).toEqual([]);

        await switchTo("ACTIVE");
        await connect("CONNECTED");
        expect(await comments("asha", "guide")).toEqual(["Here is the guide"]);
        expect(await comments("meera", "guide")).toEqual(["Here is the guide"]);
        expect(await comments("ravi", "guide")).toEqual([]);
      });

      it("keeps nothing else of what somebody writes", async () => {
        const { workspaceId, account, writes, switchTo, connect } = await shop(store());
        await connect(connection);
        await switchTo(status);
        expect(await writes("asha", "price")).toEqual([]);
        expect(await writes("asha", "stop")).toEqual([]);
        expect(await store().getContact(workspaceId, account, "asha")).toBeNull();
        expect(await store().listRecentWebhookEvents(workspaceId, 10)).toEqual([]);
      });
    });

    it.skipIf(!putOverPlan)("counts a STOP and a START for an account the plan has no room for", async () => {
      const { workspaceId, account, writes } = await shop(store());
      await writes("ravi", "stop");
      await putOverPlan!(account);
      await writes("asha", "stop");
      await writes("ravi", "start");
      expect(await writes("ravi", "price")).toEqual([]);
      expect(await store().findMessagingOptOut(workspaceId, account, "asha")).toMatchObject({ source: "stop" });
      expect(await store().findMessagingOptOut(workspaceId, account, "ravi")).toBeNull();
      expect(await store().getContact(workspaceId, account, "ravi")).toMatchObject({ tags: [] });
    });

    it("keeps the opt-out when the contact is rebuilt from the conversation", async () => {
      const { workspaceId, account } = await shop(store());
      const optedOutAt = new Date(Date.now() - HOUR).toISOString();
      await store().recordMessagingOptOut({ workspaceId, instagramAccountId: account, igScopedUserId: "asha", source: "contact_deleted", optedOutAt });
      const seen = { firstSeenAt: optedOutAt, lastSeenAt: optedOutAt };
      expect(await store().reconcileContacts(workspaceId, [
        { instagramAccountId: account, igScopedUserId: "asha", ...seen },
        { instagramAccountId: account, igScopedUserId: "ravi", ...seen },
        { instagramAccountId: "another_account", igScopedUserId: "asha", ...seen },
      ])).toBe(3);
      expect((await store().getContact(workspaceId, account, "asha"))?.suppressedAt).toBe(optedOutAt);
      expect((await store().getContact(workspaceId, account, "ravi"))?.suppressedAt).toBeUndefined();
      expect((await store().getContact(workspaceId, "another_account", "asha"))?.suppressedAt).toBeUndefined();
    });
  });
}
