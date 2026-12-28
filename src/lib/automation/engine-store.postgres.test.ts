import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { createMemoryRepository } from "../memory-repository";
import type { AutomationRepository, CreateParticipantInput, OutboundDeliveryKind } from "../repository";
import type { FlowDefinitionV2 } from "./types";

vi.mock("server-only", () => ({}));

/**
 * What the automation engine expects of its store, in memory and, when a test
 * database is given (src/test/postgres.ts), on Postgres.
 */
const ACCOUNT = "ig_1";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 60 * 60_000;

function describeEngineStore(name: string, store: () => AutomationRepository) {
  describe(name, () => {
    async function workspace(): Promise<string> {
      const workspaceId = `workspace_${randomUUID()}`;
      await store().ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
      return workspaceId;
    }

    async function deliver(workspaceId: string, deliveryKey: string, kind: OutboundDeliveryKind, automationId: string, recipientId: string) {
      await store().ensureOutboundDelivery({ deliveryKey, workspaceId, automationId, instagramAccountId: ACCOUNT, recipientId, kind, payload: { text: "hi" } });
      const owner = randomUUID();
      await store().claimOutboundDelivery(deliveryKey, owner, new Date(Date.now() + 60_000).toISOString());
      await store().completeOutboundDelivery(deliveryKey, owner, `mid_${owner}`, new Date().toISOString());
    }

    describe("lead forms", () => {
      it("counts an address as captured while the other questions are open", async () => {
        const workspaceId = await workspace();
        for (const person of ["asked", "open", "done"]) await store().touchContact(workspaceId, ACCOUNT, person, ago(HOUR));
        await store().setContactAwaitingEmail(workspaceId, ACCOUNT, "asked", "automation_1", ago(HOUR));
        await store().captureContactEmail(workspaceId, ACCOUNT, "open", "open@example.test", ago(HOUR), "automation_1");
        await store().beginContactFieldCollection(workspaceId, ACCOUNT, "open", [{ id: "name", question: "Name?" }], "automation_1", ago(HOUR));
        await store().captureContactEmail(workspaceId, ACCOUNT, "done", "done@example.test", ago(HOUR), "automation_1");

        expect(await store().countCapturedContacts(workspaceId)).toBe(2);
        expect((await store().listCapturedContacts(workspaceId, 10)).map((lead) => lead.email).sort())
          .toEqual(["done@example.test", "open@example.test"]);
      });

      it("counts the wait from the last time the question was sent", async () => {
        const workspaceId = await workspace();
        const questions = [{ id: "name", question: "Name?" }, { id: "phone", question: "Phone?" }];
        await store().touchContact(workspaceId, ACCOUNT, "person", ago(30 * HOUR));
        await store().beginContactFieldCollection(workspaceId, ACCOUNT, "person", questions, "automation_1", ago(20 * HOUR));

        const again = ago(10 * HOUR);
        expect(await store().bumpContactEmailAttempt(workspaceId, ACCOUNT, "person", again)).toBe(1);
        expect((await store().getContact(workspaceId, ACCOUNT, "person"))?.awaitingSince).toBe(again);

        const next = ago(HOUR);
        const answered = await store().recordContactFieldAnswer(workspaceId, ACCOUNT, "person", "name", "Asha", questions.slice(1), next);
        expect(answered).toMatchObject({ state: "AWAITING_FIELD", awaitingSince: next, fields: { name: "Asha" } });

        const finished = await store().recordContactFieldAnswer(workspaceId, ACCOUNT, "person", "phone", "9876543210", [], ago(0));
        expect(finished).toMatchObject({ state: "CAPTURED" });
        expect(finished?.awaitingSince).toBeUndefined();
      });

      it("knows who finished a form, and only that form, that person and before that moment", async () => {
        const workspaceId = await workspace();
        const asked = { workspaceId, automationId: "automation_1", instagramAccountId: ACCOUNT, igScopedUserId: "person", leadKeys: [], beforeIso: new Date(Date.now() + 60_000).toISOString() };
        await deliver(workspaceId, `automation:automation_1:event:${workspaceId}:capture:retry:1`, "EMAIL_CAPTURE", "automation_1", "person");
        await deliver(workspaceId, `automation:automation_1:event:${workspaceId}:capture:field:name:question:phone`, "EMAIL_CAPTURE", "automation_1", "person");
        expect(await store().hasFinishedLeadForm(asked)).toBe(false);

        await deliver(workspaceId, `automation:automation_1:event:${workspaceId}:capture:field:phone:confirmation`, "EMAIL_CAPTURE", "automation_1", "person");
        expect(await store().hasFinishedLeadForm(asked)).toBe(true);
        expect(await store().hasFinishedLeadForm({ ...asked, igScopedUserId: "somebody else" })).toBe(false);
        expect(await store().hasFinishedLeadForm({ ...asked, automationId: "automation_2" })).toBe(false);
        expect(await store().hasFinishedLeadForm({ ...asked, beforeIso: ago(HOUR) })).toBe(false);

        const leadKey = `lead:${workspaceId}:automation:automation_2:webhook:captured`;
        await deliver(workspaceId, leadKey, "LEAD_WEBHOOK", "automation_2", "person@example.test");
        expect(await store().hasFinishedLeadForm({ ...asked, automationId: "automation_2", leadKeys: [leadKey] })).toBe(true);
        expect(await store().hasFinishedLeadForm({ ...asked, automationId: "automation_2", leadKeys: [leadKey], beforeIso: ago(HOUR) })).toBe(false);
      });
    });

    describe("campaigns", () => {
      const definition: FlowDefinitionV2 = {
        version: 2,
        trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
        publicReplies: [],
        openingMessage: { text: "Want it?", optInButtonLabel: "Send it" },
        followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
        delivery: { text: "Here", url: "https://example.com" },
      };
      async function campaign() {
        const workspaceId = await workspace();
        const { id: automationId } = await store().createAutomation(workspaceId, { name: "Launch", definition });
        const input = (person: string, extra: Partial<CreateParticipantInput> = {}): CreateParticipantInput => ({
          workspaceId,
          automationId,
          instagramAccountId: ACCOUNT,
          sourceCommentId: `comment_${randomUUID()}`,
          sourceMediaId: "media_1",
          sourceMediaSnapshot: { id: "media_1", mediaType: "IMAGE", permalink: "https://www.instagram.com/p/1/", timestamp: ago(HOUR) },
          oncePerPersonKey: `${automationId}:${person}`,
          ...extra,
        });
        return { workspaceId, automationId, input };
      }

      it("gives a person one turn, however many comments arrive together", async () => {
        const { input } = await campaign();
        const results = await Promise.all(Array.from({ length: 12 }, () => store().createParticipant(input("asha"))));
        const [winner] = results.filter(({ created }) => created);
        expect(results.filter(({ created }) => created)).toHaveLength(1);
        expect(new Set(results.map(({ record }) => record.id))).toEqual(new Set([winner.record.id]));
        // Somebody else, and campaigns that reply every time, are not held up.
        expect((await store().createParticipant(input("ravi"))).created).toBe(true);
        expect((await store().createParticipant(input("asha", { oncePerPersonKey: undefined }))).created).toBe(true);
        expect((await store().createParticipant(input("asha", { oncePerPersonKey: undefined }))).created).toBe(true);
      });

      it("returns the comment's own row first when the comment comes in again", async () => {
        const { input } = await campaign();
        const held = await store().createParticipant(input("asha"));
        const every = input("asha", { oncePerPersonKey: undefined });
        const second = await store().createParticipant(every);
        const again = await store().createParticipant({ ...every, oncePerPersonKey: held.record.oncePerPersonKey });
        expect(again).toMatchObject({ created: false, record: { id: second.record.id } });
      });

      it("takes the turn back, and leaves it alone in every other change", async () => {
        const { input } = await campaign();
        const first = await store().createParticipant(input("asha", { username: "asha.crafts" }));
        expect(first.record).toMatchObject({ username: "asha.crafts", oncePerPersonKey: input("asha").oncePerPersonKey });
        const failed = await store().transitionParticipant(first.record.id, ["COMMENT_MATCHED"], { state: "FAILED", deliveryVariantLabel: "B" });
        expect(failed).toMatchObject({ state: "FAILED", deliveryVariantLabel: "B", oncePerPersonKey: first.record.oncePerPersonKey });
        const freed = await store().transitionParticipant(first.record.id, ["FAILED"], { oncePerPersonKey: null });
        expect(freed?.oncePerPersonKey).toBeUndefined();
        expect((await store().createParticipant(input("asha"))).created).toBe(true);
      });

      it("takes the turn together with another change, unless somebody else holds it", async () => {
        const { input } = await campaign();
        const key = input("asha").oncePerPersonKey!;
        const first = await store().createParticipant(input("asha"));
        const failed = () => store().transitionParticipant(first.record.id, ["COMMENT_MATCHED"], { state: "FAILED" });
        const again = () => store().transitionParticipant(first.record.id, ["FAILED"], { state: "COMMENT_MATCHED", oncePerPersonKey: key });
        await failed();
        // Its own turn is no obstacle.
        expect(await again()).toMatchObject({ state: "COMMENT_MATCHED", oncePerPersonKey: key });

        await failed();
        await store().transitionParticipant(first.record.id, ["FAILED"], { oncePerPersonKey: null });
        const second = await store().createParticipant(input("asha"));
        expect(second.created).toBe(true);
        expect(await again()).toBeNull();
        expect(await store().getParticipantById(first.record.id)).toMatchObject({ state: "FAILED" });

        expect(await store().findTurnHolder(key)).toMatchObject({ id: second.record.id });
        await store().transitionParticipant(second.record.id, ["COMMENT_MATCHED"], { oncePerPersonKey: null });
        expect(await store().findTurnHolder(key)).toBeNull();
        const [retried, commented] = await Promise.all([again(), store().createParticipant(input("asha"))]);
        expect([retried !== null, commented.created].filter(Boolean)).toHaveLength(1);
      });

      it("finds the comment's own row and the campaigns that reached the person", async () => {
        const { workspaceId, input } = await campaign();
        const reached = async (person: string, sentAt: string) => {
          const { record } = await store().createParticipant(input(person, { oncePerPersonKey: undefined }));
          await store().transitionParticipant(record.id, ["COMMENT_MATCHED"], {
            state: "OPENING_SENT", openingStatus: "SENT", openingSentAt: sentAt, igScopedUserId: person,
          });
          return record;
        };
        const old = await reached("asha", ago(48 * HOUR));
        const recent = await reached("asha", ago(HOUR));
        await reached("ravi", ago(HOUR));
        const waiting = await store().createParticipant(input("asha", { igScopedUserId: "asha" }));

        const find = async (comment: string, person?: string) =>
          (await store().listCommenterParticipants(workspaceId, ACCOUNT, comment, person)).map(({ id }) => id);
        expect(await find("comment_new", "asha")).toEqual([recent.id, old.id]);
        expect(await find(waiting.record.sourceCommentId, "asha")).toEqual([waiting.record.id, recent.id, old.id]);
        expect(await find(old.sourceCommentId)).toEqual([old.id]);
        expect(await find("comment_new")).toEqual([]);
        expect(await store().listCommenterParticipants(await workspace(), ACCOUNT, old.sourceCommentId, "asha")).toEqual([]);
      });

      it("counts each message's versions among the people who got it", async () => {
        const { workspaceId, automationId, input } = await campaign();
        const add = (extra: Partial<CreateParticipantInput>) =>
          store().createParticipant(input("asha", { oncePerPersonKey: undefined, ...extra }));
        const got = { openingStatus: "SENT", finalDeliveryStatus: "SENT" };
        await add({ ...got, variantLabel: "A", deliveryVariantLabel: "B", deliveryClickedAt: ago(HOUR) });
        await add({ ...got, variantLabel: "B", deliveryVariantLabel: "B" });
        await add({ ...got, variantLabel: "B", deliveryVariantLabel: "A" });
        // From before versions were stored, still waiting, and never reached.
        await add({ ...got, deliveryClickedAt: ago(HOUR) });
        await add({ openingStatus: "SENT", variantLabel: "B" });
        await add({ state: "FAILED", openingStatus: "FAILED" });

        expect(await store().countParticipantsByVariant(workspaceId, automationId, "opening")).toEqual([
          { variant: "A", participants: 2, delivered: 2, clicked: 2 },
          { variant: "B", participants: 3, delivered: 2, clicked: 0 },
        ]);
        expect(await store().countParticipantsByVariant(workspaceId, automationId, "delivery")).toEqual([
          { variant: "A", participants: 1, delivered: 1, clicked: 0 },
          { variant: "B", participants: 2, delivered: 2, clicked: 1 },
        ]);
      });

      it("forgets a step only when it certainly never arrived", async () => {
        const { workspaceId, automationId } = await campaign();
        const step = async (state: "none" | "failed" | "sent" | "unknown" | "claimed", evenIfUnsure?: boolean) => {
          const key = `campaign:${randomUUID()}`;
          await store().claimExecution({ workspaceId, automationId, externalEventId: key, dedupeKey: key });
          await store().completeExecution(workspaceId, key, { status: "FAILED", reason: "refused" });
          if (state !== "none") {
            const owner = randomUUID();
            await store().ensureOutboundDelivery({ deliveryKey: key, workspaceId, automationId, kind: "CAMPAIGN_ACTION", payload: { text: "hi" } });
            await store().claimOutboundDelivery(key, owner, new Date(Date.now() + 60_000).toISOString());
            if (state === "failed") await store().failOutboundDelivery(key, owner, "refused", false, "PROVIDER_REJECTED");
            if (state === "sent") await store().completeOutboundDelivery(key, owner, "mid_1", ago(0));
            if (state === "unknown") await store().markOutboundDeliveryUnknown(key, owner, "no answer");
          }
          const cleared = await store().clearUndeliveredStep(workspaceId, key, key, evenIfUnsure);
          return {
            cleared,
            delivery: (await store().getOutboundDelivery(key))?.state,
            execution: (await store().getExecution(workspaceId, key))?.status,
          };
        };
        expect(await step("none")).toEqual({ cleared: true, delivery: undefined, execution: undefined });
        expect(await step("failed")).toEqual({ cleared: true, delivery: undefined, execution: undefined });
        expect(await step("sent")).toEqual({ cleared: false, delivery: "SENT", execution: "FAILED" });
        expect(await step("unknown")).toEqual({ cleared: false, delivery: "UNKNOWN", execution: "FAILED" });
        expect(await step("claimed")).toEqual({ cleared: false, delivery: "CLAIMED", execution: "FAILED" });
        // Somebody asks for it again, so one that may have arrived goes too.
        expect(await step("unknown", true)).toEqual({ cleared: true, delivery: undefined, execution: undefined });
        expect(await step("sent", true)).toEqual({ cleared: false, delivery: "SENT", execution: "FAILED" });
        expect(await step("claimed", true)).toEqual({ cleared: false, delivery: "CLAIMED", execution: "FAILED" });
      });
    });

    it("finds one stored event, in its own workspace only", async () => {
      const workspaceId = await workspace();
      const event = { providerEventId: `comment_${randomUUID()}`, eventType: "comment.created", receivedAt: ago(HOUR), payload: { recipientId: "asha" } };
      await store().recordWebhookEvent(workspaceId, event);
      expect(await store().findWebhookEvent(workspaceId, event.providerEventId)).toMatchObject(event);
      expect(await store().findWebhookEvent(workspaceId, `comment_${randomUUID()}`)).toBeNull();
      expect(await store().findWebhookEvent(await workspace(), event.providerEventId)).toBeNull();
    });

    it("changes the text of a message only while it has not gone out", async () => {
      const workspaceId = await workspace();
      const reworded = async (state: "waiting" | "refused" | "refused for good" | "sent") => {
        const key = `broadcast:${randomUUID()}`;
        await store().ensureOutboundDelivery({ deliveryKey: key, workspaceId, kind: "BROADCAST_RECIPIENT", payload: { type: "text", text: "Hi {username}" } });
        if (state !== "waiting") {
          const owner = randomUUID();
          await store().claimOutboundDelivery(key, owner, new Date(Date.now() + 60_000).toISOString());
          if (state === "sent") await store().completeOutboundDelivery(key, owner, "mid_1", ago(0));
          else await store().failOutboundDelivery(key, owner, "refused", state === "refused", "PROVIDER_REJECTED");
        }
        await store().setUnsentDeliveryPayload(key, { type: "text", text: "Hi asha" });
        return (await store().getOutboundDelivery(key))?.payload.text;
      };
      expect(await reworded("waiting")).toBe("Hi asha");
      expect(await reworded("refused")).toBe("Hi asha");
      expect(await reworded("refused for good")).toBe("Hi {username}");
      expect(await reworded("sent")).toBe("Hi {username}");
    });

    it("clears away old rows about events that were not for an automation, and no others", async () => {
      const workspaceId = await workspace();
      const { id: automationId } = await store().createAutomation(workspaceId, {
        name: "Prices",
        definition: { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: "Rs 499" }] },
      });
      const row = (event: string, status: "SENT" | "SKIPPED" | "FAILED", reason?: string) => ({
        workspaceId, automationId, externalEventId: event, dedupeKey: `${automationId}:${event}`, status, ...(reason ? { reason } : {}),
      });
      await store().recordExecutions([
        ...["a", "b", "c", "d", "e"].map((event) => row(event, "SKIPPED", "trigger did not match")),
        row("sent", "SENT"),
        row("failed", "FAILED", "trigger did not match"),
        row("skipped", "SKIPPED", "daily_send_limit_reached"),
      ]);
      const inAMinute = new Date(Date.now() + 60_000).toISOString();
      const left = async () => (await store().listAutomationExecutions(workspaceId, automationId, 20)).map((execution) => execution.externalEventId).sort();
      // A test database is shared, so other workspaces may have some as well, older ones too.
      while (await store().deleteUnmatchedExecutions(ago(HOUR), 100) > 0);
      expect(await left()).toHaveLength(8);
      expect(await store().deleteUnmatchedExecutions(inAMinute, 2)).toBe(2);
      while (await store().deleteUnmatchedExecutions(inAMinute, 100) > 0);
      expect(await left()).toEqual(["failed", "sent", "skipped"]);
    });

    it("keeps an answer that is cut at an emoji", async () => {
      const workspaceId = await workspace();
      await store().touchContact(workspaceId, ACCOUNT, "person", ago(HOUR));
      await store().beginContactFieldCollection(workspaceId, ACCOUNT, "person", [{ id: "name", question: "Name?" }], "automation_1", ago(HOUR));
      const answered = await store().recordContactFieldAnswer(workspaceId, ACCOUNT, "person", "name", `${"x".repeat(199)}\u{1F389}`, [], ago(0));
      expect(answered?.fields).toEqual({ name: "x".repeat(199) });
    });

    it("lets a Facebook comment go on with its own once-per-person claim, and no other", async () => {
      const workspaceId = await workspace();
      const { id: automationId } = await store().createAutomation(workspaceId, {
        name: "Guide",
        definition: { version: 1, trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Hi" }] },
      });
      const claim = (eventId: string) => store().claimFacebookReplyRecipient({
        automationId, pageId: "page_1", senderId: "person", eventId, claimedAt: ago(0), claimExpiresAt: new Date(Date.now() + HOUR).toISOString(),
      });
      expect(await claim("comment_1")).toBe(true);
      expect(await claim("comment_2")).toBe(false);
      await store().completeFacebookReplyRecipient(automationId, "page_1", "person", "comment_1", ago(0));
      expect(await claim("comment_2")).toBe(false);
      expect(await claim("comment_1")).toBe(true);
      // Giving it back does nothing any more: they have their reply.
      await store().releaseFacebookReplyRecipient(automationId, "page_1", "person", "comment_1");
      expect(await claim("comment_2")).toBe(false);
    });

    it("remembers when an automation last replied to a person", async () => {
      const workspaceId = await workspace();
      const last = (automationId: string, account: string | null, person: string) =>
        store().lastClassicReplyAt(workspaceId, automationId, account, person);
      expect(await last("automation_1", ACCOUNT, "asha")).toBeNull();
      await deliver(workspaceId, `automation:automation_1:event:${workspaceId}:action:0`, "CLASSIC_ACTION", "automation_1", "asha");
      expect(Date.now() - Date.parse((await last("automation_1", ACCOUNT, "asha"))!)).toBeLessThan(60_000);
      expect(await last("automation_1", ACCOUNT, "ravi")).toBeNull();
      expect(await last("automation_2", ACCOUNT, "asha")).toBeNull();
      expect(await last("automation_1", null, "asha")).toBeNull();
    });
  });
}

const memory = createMemoryRepository();
describeEngineStore("the engine's store in memory", () => memory);

const url = testDatabaseUrl();
describe.skipIf(!url)("on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });
  describeEngineStore("the engine's store", () => repository);

  it("refuses an owner token that is taken, also when another attempt took it a moment ago", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    const { id: automationId } = await repository.createAutomation(workspaceId, {
      name: "Prices",
      definition: { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: "Rs 499" }] },
    });
    const claim = (dedupeKey: string, dispatchOwner: string) => ({
      workspaceId, automationId, externalEventId: "comment", dedupeKey, dispatchOwner,
      dispatchStartedAt: ago(0), dispatchLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const [taken, contested] = [randomUUID(), randomUUID()];
    expect(await repository.claimExecutionDispatch(claim("first", taken))).toBe(true);
    expect(await repository.claimExecutionDispatch(claim("second", taken))).toBe(false);

    await repository.recordExecution({ workspaceId, automationId, externalEventId: "comment", dedupeKey: "waiting", status: "PROCESSING" });
    const slower = createPrismaRepository(prisma.$extends({ query: { automationExecution: {
      async findFirst({ args, query }) {
        const nobody = await query(args);
        expect(await repository.claimExecutionDispatch(claim("third", contested))).toBe(true);
        return nobody;
      },
    } } }) as unknown as typeof prisma);
    expect(await slower.claimExecutionDispatch(claim("waiting", contested))).toBe(false);
    expect(await repository.claimExecutionDispatch(claim("waiting", randomUUID()))).toBe(true);
  });

  it("takes an archived automation out of the archive when the customer switches it on", async () => {
    const workspaceId = `workspace_${randomUUID()}`;
    await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
    const { id } = await repository.createAutomation(workspaceId, {
      name: "Prices",
      definition: { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: "Rs 499" }] },
    });
    const archived = () => prisma.automation.findUniqueOrThrow({ where: { id }, select: { status: true, archivedAt: true } });
    await prisma.automation.update({ where: { id }, data: { status: "PAUSED", archivedAt: new Date() } });
    await repository.updateAutomation(workspaceId, id, { name: "Price list" });
    expect((await archived()).archivedAt).not.toBeNull();
    await repository.updateAutomation(workspaceId, id, { status: "ACTIVE" });
    expect(await archived()).toEqual({ status: "ACTIVE", archivedAt: null });
  });
});
