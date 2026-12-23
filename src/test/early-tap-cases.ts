import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { withoutLinkarLine } from "@/src/lib/automation/linkar-line";
import { createInteractionPayload } from "@/src/lib/automation/postback";
import type { AutomationRunnerClient } from "@/src/lib/automation/runner";
import { findSendDeferral } from "@/src/lib/automation/send-deferral";
import type { FlowDefinition, NormalizedEvent } from "@/src/lib/automation/types";
import { MetaApiError } from "@/src/lib/meta/client";
import type { AutomationRepository } from "@/src/lib/repository";
import { sealSecret } from "@/src/lib/security/secrets";

/**
 * People can be faster than our own notes: a message is on their phone before
 * Linkar has written down that it went out. Whatever they tap or answer then
 * counts. Through the real runner, for both stores:
 * src/lib/automation/early-tap.test.ts and early-tap.postgres.test.ts.
 */
const KEY = randomBytes(32).toString("hex");
const SECRET = "s".repeat(48);
const SECOND = 1_000;
const POST = { id: "post_1", mediaType: "IMAGE" as const, permalink: "https://www.instagram.com/p/post_1/", timestamp: "2026-12-01T09:00:00.000Z" };
const NOTICE = "Give it a few more seconds, then tap the button below again.";
const campaign = (followFirst: boolean): FlowDefinition => ({
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: [POST.id], mediaSnapshots: [POST], match: "keyword", keywords: ["link"] },
  publicReplies: ["Check your messages!"],
  openingMessage: { text: "Want the link?", optInButtonLabel: "Send it" },
  followGate: { required: followFirst, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" },
  delivery: { text: "Here it is!", url: "https://shop.example.com/launch" },
});
const form: FlowDefinition = {
  version: 1, trigger: { type: "message", match: "keyword", keywords: ["guide"] }, conditions: [],
  actions: [{ type: "send_text", text: "Happy to share it" }],
  emailCapture: { promptText: "Your email?", confirmationText: "Saved, thank you!" },
};
const longForm: FlowDefinition = {
  version: 1, trigger: { type: "message", match: "keyword", keywords: ["guide"] }, conditions: [],
  actions: [{ type: "send_text", text: "Happy to share it" }],
  emailCapture: {
    promptText: "Your email?", retryText: "That is no email address", confirmationText: "Saved, thank you!",
    fields: [{ id: "name", kind: "text", question: "Your name?" }, { id: "phone", kind: "phone", question: "Your phone number?" }],
  },
};
const anyMessage: FlowDefinition = {
  version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "We'll get back to you" }],
};

type Message = { text: string; buttons?: Array<{ payload?: string }> };

async function shop(store: AutomationRepository, automations: FlowDefinition[]) {
  // Imported here, because the shared database client reads its address when it is imported.
  const { processNormalizedEvent } = await import("@/src/lib/automation/runner");
  const workspaceId = `workspace_${randomUUID()}`;
  const account = `ig_${randomUUID()}`;
  await store.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
  await store.upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: sealSecret("token", KEY), status: "CONNECTED" });
  const [first] = await Promise.all(automations.map((definition, index) =>
    store.createAutomation(workspaceId, { name: `Automation ${index + 1}`, definition, status: "ACTIVE", instagramAccountId: account })));

  const messages: Message[] = [];
  const publicReplies: string[] = [];
  const during = new Map<string, () => Promise<unknown>>();
  /** What happens when this message is with the person, and Meta has not answered Linkar yet. */
  const while_ = (text: string, work: () => Promise<unknown>) => { during.set(text, work); };
  const reached = async (text: string) => {
    const work = during.get(text);
    during.delete(text);
    await work?.();
  };
  const send = async (sent: unknown) => {
    const message = { ...sent as Message, text: withoutLinkarLine((sent as Message).text) };
    messages.push(message);
    await reached(message.text);
    return { message_id: `mid_${randomUUID()}`, recipient_id: "asha" };
  };
  let follows = false;
  const client = {
    sendPrivateReply: (_connection: unknown, _comment: string, message: unknown) => send(message),
    sendDirectMessage: (_connection: unknown, _person: string, message: unknown) => send(typeof message === "string" ? { text: message } : message),
    replyToComment: async (_connection: unknown, _comment: string, text: string) => {
      publicReplies.push(text);
      await reached(text);
      return { id: `reply_${randomUUID()}` };
    },
    getUserFollowStatus: async () => ({ isUserFollowingBusiness: follows }),
    getMedia: async () => POST,
  } as unknown as AutomationRunnerClient;

  const handle = (event: NormalizedEvent, through = store) => processNormalizedEvent(event, through, {
    client, tokenEncryptionKey: KEY, interactionSecret: SECRET, campaignsEnabled: true,
  });
  const event = (rest: Partial<NormalizedEvent> & Pick<NormalizedEvent, "type">): NormalizedEvent =>
    ({ id: `event_${randomUUID()}`, accountId: account, timestamp: Date.now(), text: "", recipientId: "asha", ...rest });
  const newComment = () => event({ type: "comment.created", text: "link please", commentId: `comment_${randomUUID()}`, mediaId: POST.id });
  const comment = newComment();
  /** The button of the latest message with this text. */
  const button = (text: string) => messages.findLast((message) => message.text === text)!.buttons!.findLast(({ payload }) => payload)!.payload!;
  const presses = (payload: string, at = Date.now(), who = "asha") =>
    handle(event({ type: "postback.received", interactionPayload: payload, timestamp: at, recipientId: who }));
  return {
    workspaceId,
    account,
    automation: first,
    while_,
    texts: () => messages.map(({ text }) => text),
    publicReplies,
    startsToFollow: () => { follows = true; },
    comments: () => handle(comment),
    commentsAgain: () => handle(newComment()),
    button,
    presses,
    taps: (on: string, at?: number, who?: string) => presses(button(on), at, who),
    written: (text: string) => event({ type: "message.received", text }),
    handle,
    participant: async () => (await store.listParticipants(workspaceId, first.id, 5))[0],
    states: async () => (await store.listRecentParticipants(workspaceId, 5, first.id)).map(({ state }) => state).sort(),
    runs: async () => (await store.listAutomationExecutions(workspaceId, first.id, 20)).map(({ status }) => status),
    problems: () => store.listOutboundDeliveryProblems(workspaceId, 20),
  };
}

/** The worker is gone: nothing it was waiting for comes back. */
const gone = () => new Promise<never>(() => undefined);

function signal() {
  let give: () => void = () => undefined;
  const given = new Promise<void>((resolve) => { give = resolve; });
  return { give, given };
}

export function describeEarlyTaps(name: string, store: () => AutomationRepository) {
  describe(name, () => {
    it("brings the link when it comes before the first message was written down", async () => {
      const { while_, comments, taps, texts, participant, runs } = await shop(store(), [campaign(false)]);
      while_("Want the link?", () => taps("Want the link?"));
      await comments();
      expect(texts()).toEqual(["Want the link?", "Here it is!"]);
      expect(await participant()).toMatchObject({ state: "LINK_SENT", openingStatus: "SENT", igScopedUserId: "asha", variantLabel: "A", finalDeliveryStatus: "SENT", publicReplyStatus: "SENT" });
      expect(new Set(await runs())).toEqual(new Set(["SENT"]));

      await comments();
      await taps("Want the link?");
      expect(texts()).toHaveLength(2);
    });

    it("brings the link once, however often they tap", async () => {
      const { while_, comments, taps, texts, participant } = await shop(store(), [campaign(false)]);
      while_("Want the link?", () => Promise.all([taps("Want the link?"), taps("Want the link?"), taps("Want the link?")]));
      await comments();
      await taps("Want the link?");
      expect(texts()).toEqual(["Want the link?", "Here it is!"]);
      expect(await participant()).toMatchObject({ state: "LINK_SENT" });
    });

    it("brings the link when the worker stopped before it wrote anything down", async () => {
      const { while_, comments, taps, texts, participant } = await shop(store(), [campaign(false)]);
      while_("Want the link?", gone);
      void comments();
      await vi.waitFor(() => expect(texts()).toEqual(["Want the link?"]));
      await taps("Want the link?");
      expect(texts()).toEqual(["Want the link?", "Here it is!"]);
      expect(await participant()).toMatchObject({ state: "LINK_SENT", openingStatus: "SENT" });
    });

    it("brings the link when Meta never said whether the first message arrived", async () => {
      const { while_, comments, taps, texts, participant, problems } = await shop(store(), [campaign(false)]);
      while_("Want the link?", async () => { throw new MetaApiError("Meta request timed out", 0, false); });
      await comments();
      expect(await participant()).toMatchObject({ state: "FAILED", openingStatus: "FAILED" });
      expect(await problems()).toEqual([expect.objectContaining({ state: "UNKNOWN" })]);

      await taps("Want the link?");
      expect(texts()).toEqual(["Want the link?", "Here it is!"]);
      expect((await participant()).openingError).toBeUndefined();
      expect(await participant()).toMatchObject({ state: "LINK_SENT", openingStatus: "SENT" });
      // It did arrive, so the owner has nothing to look at.
      expect(await problems()).toEqual([]);
    });

    it("doesn't lose sight of a public reply that takes longer than the link", async () => {
      const { while_, comments, taps, texts, publicReplies, participant } = await shop(store(), [campaign(false)]);
      const link = signal();
      while_("Check your messages!", () => link.given);
      while_("Want the link?", async () => { await taps("Want the link?"); link.give(); });
      await comments();
      expect(texts()).toEqual(["Want the link?", "Here it is!"]);
      expect(publicReplies).toEqual(["Check your messages!"]);
      expect(await participant()).toMatchObject({ state: "LINK_SENT", publicReplyStatus: "SENT" });
    });

    it("sends a public reply that needs a second try, though the link is out already", async () => {
      const { while_, comments, taps, texts, publicReplies, participant } = await shop(store(), [campaign(false)]);
      while_("Check your messages!", async () => { throw new MetaApiError("Service temporarily unavailable", 503, true); });
      while_("Want the link?", () => taps("Want the link?"));
      await expect(comments()).rejects.toThrow("Service temporarily unavailable");
      expect(await participant()).toMatchObject({ state: "LINK_SENT", publicReplyStatus: "PENDING" });

      await comments();
      await comments();
      expect(publicReplies).toEqual(["Check your messages!", "Check your messages!"]);
      expect(texts()).toEqual(["Want the link?", "Here it is!"]);
      expect(await participant()).toMatchObject({ state: "LINK_SENT", publicReplyStatus: "SENT" });
    });

    describe("on the older of two buttons, after they commented again", () => {
      async function withTwoButtons() {
        const it = await shop(store(), [campaign(false)]);
        it.while_("Want the link?", async () => { throw new MetaApiError("Meta request timed out", 0, false); });
        await it.comments();
        const older = it.button("Want the link?");
        await it.commentsAgain();
        expect(it.texts()).toEqual(["Want the link?", "Want the link?"]);
        return { ...it, older, newer: it.button("Want the link?") };
      }

      it("brings the link once, whichever they use first", async () => {
        for (const order of [["older", "newer"], ["newer", "older"]] as const) {
          const shown = await withTwoButtons();
          for (const which of order) await shown.presses(shown[which]);
          expect(shown.texts().slice(2)).toEqual(["Here it is!"]);
          expect(await shown.states()).toEqual(["FAILED", "LINK_SENT"]);
          expect(await shown.problems()).toEqual([]);
        }
      });

      it("leads on at once while the newer message is on its way, and so does the newer one", async () => {
        const { while_, comments, commentsAgain, button, presses, taps, texts } = await shop(store(), [campaign(false)]);
        while_("Want the link?", async () => { throw new MetaApiError("Meta request timed out", 0, false); });
        await comments();
        const older = button("Want the link?");
        while_("Want the link?", () => presses(older));
        await commentsAgain();
        expect(texts()).toEqual(["Want the link?", "Want the link?", "Here it is!"]);
        await taps("Want the link?");
        expect(texts().slice(3)).toEqual(["Here it is!"]);
      });
    });

    it("answers “I follow you” when it comes before “please follow” was written down", async () => {
      const { while_, comments, taps, texts, participant, startsToFollow } = await shop(store(), [campaign(true)]);
      await comments();
      const start = Date.now();
      while_("Follow us first", () => taps("Follow us first", start + 2 * SECOND));
      await taps("Want the link?", start);
      expect(texts()).toEqual(["Want the link?", "Follow us first", NOTICE]);
      expect(await participant()).toMatchObject({ state: "FOLLOW_REQUIRED", followStatus: false, recheckCount: 0 });

      startsToFollow();
      await taps(NOTICE, start + 12 * SECOND);
      expect(texts().slice(3)).toEqual(["Here it is!"]);
      expect(await participant()).toMatchObject({ state: "LINK_SENT", recheckCount: 0 });
    });

    it("answers “I follow you” when the worker stopped before it wrote “please follow” down", async () => {
      const { while_, comments, taps, texts, participant, startsToFollow } = await shop(store(), [campaign(true)]);
      await comments();
      const start = Date.now();
      while_("Follow us first", gone);
      void taps("Want the link?", start);
      await vi.waitFor(() => expect(texts()).toEqual(["Want the link?", "Follow us first"]));
      startsToFollow();
      await taps("Follow us first", start + 20 * SECOND);
      expect(texts().slice(2)).toEqual(["Here it is!"]);
      expect(await participant()).toMatchObject({ state: "LINK_SENT" });
    });

    it("does the same after the second “please follow”", async () => {
      const { while_, comments, taps, texts, participant, startsToFollow } = await shop(store(), [campaign(true)]);
      await comments();
      const start = Date.now();
      await taps("Want the link?", start);
      while_("Follow us first", () => taps("Follow us first", start + 32 * SECOND));
      await taps("Follow us first", start + 30 * SECOND);
      expect(texts()).toEqual(["Want the link?", "Follow us first", "Follow us first", NOTICE]);
      expect(await participant()).toMatchObject({ state: "FOLLOW_REQUIRED", recheckCount: 1 });

      while_("Follow us first", gone);
      void taps("Follow us first", start + 60 * SECOND);
      await vi.waitFor(() => expect(texts()).toHaveLength(5));
      startsToFollow();
      await taps("Follow us first", start + 80 * SECOND);
      expect(texts().slice(5)).toEqual(["Here it is!"]);
    });

    it("checks again after “give it a few more seconds”, also from a notice that is in the chat already", async () => {
      const { workspaceId, account, comments, taps, presses, texts, participant } = await shop(store(), [campaign(true)]);
      await comments();
      const start = Date.now();
      await taps("Want the link?", start);
      await taps("Follow us first", start + 4 * SECOND);
      // As it is in people's chats: made when they tapped too early, not at the check before that.
      const { id } = await participant();
      await presses(createInteractionPayload({ participantId: id, action: "recheck" }, SECRET, start + 4 * SECOND), start + 12 * SECOND);
      expect(texts()).toEqual(["Want the link?", "Follow us first", NOTICE, "Follow us first"]);
      expect(await store().getParticipant(workspaceId, account, id)).toMatchObject({ state: "FOLLOW_REQUIRED", recheckCount: 1 });
    });

    it("stays the person's own: a tap by anyone else brings nothing", async () => {
      const { comments, taps, texts } = await shop(store(), [campaign(false)]);
      await comments();
      await taps("Want the link?", Date.now(), "ravi");
      expect(texts()).toEqual(["Want the link?"]);
    });

    it("takes an address for the answer when it comes before the question was written down", async () => {
      const { workspaceId, account, while_, written, handle, texts } = await shop(store(), [form, anyMessage]);
      const answer = written("asha@example.com");
      while_("Your email?", async () => {
        const early = await handle(answer).catch((error: unknown) => error);
        expect(findSendDeferral(early)?.delayMs).toBeLessThanOrEqual(2 * SECOND);
      });
      await handle(written("guide"));
      expect(texts()).toEqual(["Happy to share it", "Your email?"]);

      await handle(answer);
      expect(texts().slice(2)).toEqual(["Saved, thank you!"]);
      expect(await store().getContact(workspaceId, account, "asha")).toMatchObject({ state: "CAPTURED", email: "asha@example.com" });
      // Written again, it's a message like any other.
      await handle(written("asha@example.com"));
      expect(texts().slice(3)).toEqual(["We'll get back to you"]);
    });

    it("takes an address for the answer when the question is written down while Linkar reads it", async () => {
      const { workspaceId, account, while_, written, handle, texts } = await shop(store(), [form, anyMessage]);
      const answer = written("asha@example.com");
      const [reads, noted] = [signal(), signal()];
      let early: Promise<unknown> = Promise.resolve();
      while_("Your email?", () => {
        early = handle(answer, {
          ...store(),
          listOutboundDeliveriesForRecipient: async (...look) => {
            reads.give();
            await noted.given;
            return store().listOutboundDeliveriesForRecipient(...look);
          },
        }).catch((error: unknown) => error);
        return reads.given;
      });
      await handle(written("guide"));
      noted.give();
      expect(findSendDeferral(await early)).not.toBeNull();
      await handle(answer);
      expect(texts()).toEqual(["Happy to share it", "Your email?", "Saved, thank you!"]);
      expect(await store().getContact(workspaceId, account, "asha")).toMatchObject({ email: "asha@example.com" });
    });

    it("lets an address wait for the next worker when the one that asked for it stopped", async () => {
      const { while_, written, handle, texts } = await shop(store(), [form, anyMessage]);
      while_("Your email?", gone);
      void handle(written("guide"));
      await vi.waitFor(() => expect(texts()).toEqual(["Happy to share it", "Your email?"]));
      const late = await handle({ ...written("asha@example.com"), timestamp: Date.now() - 20 * SECOND }).catch((error: unknown) => error);
      expect(findSendDeferral(late)?.delayMs).toBeGreaterThanOrEqual(10 * SECOND);
      expect(findSendDeferral(late)?.delayMs).toBeLessThan(11 * SECOND);
      expect(texts()).toHaveLength(2);
    });

    it("takes nothing for a second answer that comes before the first was written down", async () => {
      const { workspaceId, account, while_, written, handle, texts } = await shop(store(), [longForm]);
      const waits = (message: NormalizedEvent) => async () => {
        const early = await handle(message).catch((error: unknown) => error);
        expect(findSendDeferral(early)?.delayMs).toBeLessThanOrEqual(2 * SECOND);
      };
      const [name, phone, thanks] = [written("Asha Verma"), written("+91 98765 43210"), written("Thanks!")];
      while_("Your name?", waits(name));
      while_("Your phone number?", waits(phone));
      while_("Saved, thank you!", waits(thanks));

      await handle(written("guide"));
      await handle(written("asha@example.com"));
      await handle(name);
      await handle(phone);
      await handle(thanks);
      expect(texts()).toEqual(["Happy to share it", "Your email?", "Your name?", "Your phone number?", "Saved, thank you!"]);
      expect(await store().getContact(workspaceId, account, "asha")).toMatchObject({
        state: "CAPTURED", email: "asha@example.com", fields: { name: "Asha Verma", phone: "+919876543210" },
      });
    });

    it("lets a thank-you pass that comes before the address was written down", async () => {
      const { workspaceId, account, while_, written, handle, texts } = await shop(store(), [form, anyMessage]);
      const thanks = written("Thanks!");
      while_("Saved, thank you!", async () => {
        expect(findSendDeferral(await handle(thanks).catch((error: unknown) => error))).not.toBeNull();
      });
      await handle(written("guide"));
      await handle(written("asha@example.com"));
      await handle(thanks);
      expect(texts()).toEqual(["Happy to share it", "Your email?", "Saved, thank you!", "We'll get back to you"]);
      expect(await store().getContact(workspaceId, account, "asha")).toMatchObject({ state: "CAPTURED", attempts: 0 });
    });

    it("reads the form again when the first answer is written down while Linkar looks at the second", async () => {
      const { workspaceId, account, while_, written, handle, texts } = await shop(store(), [longForm]);
      const phone = written("+91 98765 43210");
      const [reads, noted] = [signal(), signal()];
      let early: Promise<unknown> = Promise.resolve();
      while_("Your phone number?", () => {
        early = handle(phone, {
          ...store(),
          listOutboundDeliveriesForRecipient: async (...look) => {
            reads.give();
            await noted.given;
            return store().listOutboundDeliveriesForRecipient(...look);
          },
        }).catch((error: unknown) => error);
        return reads.given;
      });
      await handle(written("guide"));
      await handle(written("asha@example.com"));
      await handle(written("Asha Verma"));
      noted.give();
      expect(findSendDeferral(await early)).not.toBeNull();
      await handle(phone);
      expect(texts()).toEqual(["Happy to share it", "Your email?", "Your name?", "Your phone number?", "Saved, thank you!"]);
      expect(await store().getContact(workspaceId, account, "asha")).toMatchObject({ fields: { name: "Asha Verma", phone: "+919876543210" } });
    });

    it("still says when an answer is none, also in the second round of a form", async () => {
      const { written, handle, texts } = await shop(store(), [longForm]);
      for (const text of ["guide", "asha@example.com", "Asha", "no idea", "9876543210"]) await handle(written(text));
      await handle({ ...written("guide"), timestamp: Date.now() + SECOND });
      expect(texts().slice(3)).toEqual(["Your phone number?", "Your phone number?", "Saved, thank you!", "Happy to share it"]);
    });
  });
}
