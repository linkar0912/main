import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { FlowDefinition } from "@/src/lib/automation/types";
import { replyExportRows } from "@/src/lib/reply-export";
import type { AutomationRepository, CreateParticipantInput, OutboundDeliveryKind } from "@/src/lib/repository";
import { recentDays } from "@/src/lib/workspace-day";

type Store = {
  repository: () => AutomationRepository;
  newWorkspace: () => Promise<string>;
  /** Makes everything the workspace has tried so far look `minutes` older. */
  age: (workspaceId: string, minutes: number) => Promise<void>;
};

type Outcome =
  | { sentAt: string }
  | { failed: string; code?: "PROVIDER_REJECTED" | "RETRYABLE_REJECTION" | "SUPPRESSED" | "WINDOW_CLOSED" }
  | { unknown: string };

const definition: FlowDefinition = {
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: ["media_1"], mediaSnapshots: [], match: "any", keywords: [] },
  publicReplies: [],
  openingMessage: { text: "Hi", optInButtonLabel: "Go" },
  followGate: { required: false, notFollowingMessage: "Follow", recheckButtonLabel: "Recheck" },
  delivery: { text: "Here", url: "https://example.com/guide" },
};

/** How both stores count replies, people and link clicks (reply-counts.ts). */
export function describeReplyCounts(store: Store) {
  async function world() {
    const repository = store.repository();
    const workspaceId = await store.newWorkspace();
    const account = `ig_${randomUUID().slice(0, 8)}`;
    await repository.upsertConnection({ workspaceId, igUserId: account, username: "shop", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    const newAutomation = async () => (await repository.createAutomation(workspaceId, { name: "Guide", definition, instagramAccountId: account })).id;
    const automationId = await newAutomation();
    const message = async (kind: OutboundDeliveryKind, outcome: Outcome, about: { recipientId?: string; participantId?: string; automationId?: string | null } = {}) => {
      const deliveryKey = `test:${randomUUID()}`;
      const owner = "worker";
      const from = about.automationId === null ? {} : { automationId: about.automationId ?? automationId };
      await repository.ensureOutboundDelivery({ deliveryKey, workspaceId, kind, payload: {}, instagramAccountId: account, recipientId: about.recipientId, participantId: about.participantId, ...from });
      await repository.claimOutboundDelivery(deliveryKey, owner, new Date(Date.now() + 60_000).toISOString());
      if ("sentAt" in outcome) await repository.completeOutboundDelivery(deliveryKey, owner, `mid_${randomUUID()}`, outcome.sentAt);
      else if ("unknown" in outcome) await repository.markOutboundDeliveryUnknown(deliveryKey, owner, outcome.unknown);
      else await repository.failOutboundDelivery(deliveryKey, owner, outcome.failed, outcome.code === "RETRYABLE_REJECTION", outcome.code ?? "PROVIDER_REJECTED");
    };
    let comments = 0;
    const comment = async (person: string | undefined, fields: Partial<CreateParticipantInput> = {}) => {
      const { record } = await repository.createParticipant({
        workspaceId, automationId, instagramAccountId: account, sourceCommentId: `comment_${comments += 1}`, sourceMediaId: "media_1",
        sourceMediaSnapshot: { id: "media_1", mediaType: "VIDEO", mediaProductType: "REELS", permalink: "https://example.com/reel", timestamp: "2026-08-21T09:00:00.000Z" },
        igScopedUserId: person,
        ...fields,
      });
      return record.id;
    };
    return { repository, workspaceId, automationId, newAutomation, message, comment };
  }
  const starts = recentDays(4, "Asia/Kolkata").map((day) => day.startsAt);
  const at = (day: number, afterMs = 60_000) => new Date(Date.parse(starts[day]) + afterMs).toISOString();

  it("counts every reply, and a person once a day and once over the days together", async () => {
    const { repository, workspaceId, automationId, newAutomation, message, comment } = await world();
    const other = await newAutomation();
    await message("CLASSIC_ACTION", { sentAt: at(3) }, { recipientId: "asha" });
    await message("FLOW_FOLLOWUP", { sentAt: at(3) }, { recipientId: "asha" });
    await message("EMAIL_CAPTURE", { sentAt: at(2) }, { recipientId: "asha" });
    await message("CLASSIC_ACTION", { sentAt: at(2) }, { recipientId: "ravi", automationId: other });
    // The first messages of a campaign are stored without the person's id.
    const known = await comment("asha");
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: known });
    const nameless = await comment(undefined);
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: nameless });
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: nameless });
    await message("CLASSIC_ACTION", { sentAt: at(1) }, { recipientId: "meera" });
    // Before the first day, and messages that are not replies or never went out.
    await message("CLASSIC_ACTION", { sentAt: at(0, -1) }, { recipientId: "early" });
    for (const kind of ["BROADCAST_RECIPIENT", "SEQUENCE_STEP", "LEAD_EMAIL", "LEAD_WEBHOOK", "MANUAL_INBOX"] as const) {
      await message(kind, { sentAt: at(3) }, { recipientId: kind });
    }
    await message("CLASSIC_ACTION", { failed: "No" }, { recipientId: "failed" });
    await message("CLASSIC_ACTION", { unknown: "Lost" }, { recipientId: "unknown" });

    expect(await repository.countReplies(workspaceId, starts)).toEqual({
      days: [{ sent: 0, people: 0 }, { sent: 1, people: 1 }, { sent: 2, people: 2 }, { sent: 5, people: 2 }],
      recent: { sent: 7, people: 3 },
      before: { sent: 1, people: 1 },
    });
    expect((await repository.countReplies(workspaceId, starts, other)).recent).toEqual({ sent: 1, people: 1 });
    expect((await repository.countReplies(workspaceId, starts, automationId)).recent).toEqual({ sent: 6, people: 2 });
    expect((await repository.countReplies(await store.newWorkspace(), starts)).recent).toEqual({ sent: 0, people: 0 });
  });

  it("leaves out Linkar's own answers to STOP and START, which no automation sent", async () => {
    const { repository, workspaceId, message } = await world();
    await message("CLASSIC_ACTION", { sentAt: at(3) }, { recipientId: "asha" });
    await message("CLASSIC_ACTION", { sentAt: at(3) }, { recipientId: "ravi", automationId: null });

    expect((await repository.countReplies(workspaceId, starts)).recent).toEqual({ sent: 1, people: 1 });
    const exported = [];
    for await (const row of replyExportRows(repository, workspaceId)) exported.push(row.personId);
    expect(exported).toEqual(["asha"]);
  });

  it("still knows who is who after the automation is deleted", async () => {
    const { repository, workspaceId, automationId, message, comment } = await world();
    const participantId = await comment("asha");
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId });
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId, recipientId: "asha" });
    // Never tapped the button, so only the comment was ever theirs.
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: await comment("ravi") });
    // A reply that names nobody at all is not taken for somebody else's.
    await message("CLASSIC_ACTION", { sentAt: at(3) }, { recipientId: "meera" });
    await message("CLASSIC_ACTION", { sentAt: at(3) });
    const before = (await repository.countReplies(workspaceId, starts)).recent;
    expect(before).toEqual({ sent: 5, people: 4 });
    await repository.deleteAutomation(workspaceId, automationId);
    expect(await repository.countParticipantFunnel(workspaceId)).toMatchObject({ commented: 0 });
    expect((await repository.countReplies(workspaceId, starts)).recent).toEqual(before);
  });

  it("lists every comment and reply once for the file, a page at a time, with the same sums", async () => {
    const { repository, workspaceId, automationId, newAutomation, message, comment } = await world();
    const other = await newAutomation();
    const gone = await newAutomation();
    const lines = async (pageSize: number, only?: string) => {
      const rows = [];
      for await (const row of replyExportRows(repository, workspaceId, { automationId: only, pageSize })) rows.push(row);
      return rows;
    };
    const asha = await comment("asha", { matchedKeyword: "guide" });
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: asha });
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: asha, recipientId: "asha" });
    await message("CAMPAIGN_ACTION", { failed: "Refused" }, { participantId: asha, recipientId: "asha" });
    // A comment that was not answered, one by nobody known, and one whose automation is deleted.
    await comment("meera", { state: "FAILED" });
    const nameless = await comment(undefined);
    await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: nameless });
    const ravi = await comment("ravi", { automationId: gone });
    // The first and the last message name only the comment.
    for (const recipientId of [undefined, "ravi", undefined]) {
      await message("CAMPAIGN_ACTION", { sentAt: at(3) }, { participantId: ravi, recipientId, automationId: gone });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await repository.deleteAutomation(workspaceId, gone);
    for (let index = 0; index < 5; index += 1) await message("CLASSIC_ACTION", { sentAt: at(3) }, { recipientId: "asha", automationId: other });
    await message("BROADCAST_RECIPIENT", { sentAt: at(3) }, { recipientId: "asha", automationId: null });

    const rows = await lines(5_000);
    expect(rows.map((row) => row.createdAt)).toEqual(rows.map((row) => row.createdAt).sort().reverse());
    const comments = rows.filter((row) => row.type === "comment");
    expect(comments.map((row) => [row.id === asha, row.personId, row.repliesSent, row.state, row.matchedKeyword, row.mediaId]).sort((a, b) => Number(b[2]) - Number(a[2]))).toEqual([
      [true, "asha", 2, "COMMENT_MATCHED", "guide", "media_1"],
      [false, nameless, 1, "COMMENT_MATCHED", undefined, "media_1"],
      [false, "meera", 0, "FAILED", undefined, "media_1"],
    ]);
    const replies = rows.filter((row) => row.type === "reply");
    expect(replies.map((row) => [row.personId, row.automationId === gone ? "gone" : row.automationId === other, row.repliesSent, row.deliveredAt]).sort()).toEqual([
      ...Array.from({ length: 5 }, () => ["asha", true, 1, at(3)]),
      ...Array.from({ length: 3 }, () => ["ravi", "gone", 1, at(3)]),
    ]);

    const shown = (await repository.countReplies(workspaceId, starts)).recent;
    expect(rows.reduce((sum, row) => sum + row.repliesSent, 0)).toBe(shown.sent);
    expect(new Set(rows.filter((row) => row.repliesSent).map((row) => row.personId)).size).toBe(shown.people);

    for (const pageSize of [1, 2, 3, 7]) expect(await lines(pageSize)).toEqual(rows);
    expect((await lines(2, other)).map((row) => row.personId)).toEqual(Array.from({ length: 5 }, () => "asha"));
    expect((await lines(2, automationId)).map((row) => row.repliesSent).sort()).toEqual([0, 1, 2]);
    expect(await lines(2, "another automation")).toEqual([]);
  });

  it("starts a day at its first millisecond", async () => {
    const { repository, workspaceId, message } = await world();
    await message("CLASSIC_ACTION", { sentAt: at(2, -1) }, { recipientId: "asha" });
    await message("CLASSIC_ACTION", { sentAt: at(2, 0) }, { recipientId: "asha" });
    expect((await repository.countReplies(workspaceId, starts)).days.map((day) => day.sent)).toEqual([0, 1, 1, 0]);
  });

  it("tells a message that went wrong from one left out on purpose", async () => {
    const { repository, workspaceId, automationId, message } = await world();
    await message("CLASSIC_ACTION", { sentAt: at(3) }, { recipientId: "asha" });
    await message("CLASSIC_ACTION", { failed: "Refused" });
    await message("CAMPAIGN_ACTION", { unknown: "Lost" });
    for (const reason of ["Monthly delivery limit reached", "Not sent. Instagram has limited this account.", "Meta delivery is disabled"]) {
      await message("CLASSIC_ACTION", { failed: reason, code: "SUPPRESSED" });
    }
    await message("FLOW_FOLLOWUP", { failed: "The 24-hour messaging window has closed", code: "WINDOW_CLOSED" });
    await message("FLOW_FOLLOWUP", { failed: "They replied, so the reminder was not needed", code: "SUPPRESSED" });
    await message("CLASSIC_ACTION", { failed: "Recipient is suppressed", code: "SUPPRESSED" });
    // Not a reply, so not in these figures; but someone should still see that it failed.
    await message("LEAD_EMAIL", { failed: "Mailbox full" });
    await message("SEQUENCE_STEP", { failed: "The 24-hour messaging window has closed", code: "WINDOW_CLOSED" });
    await message("CLASSIC_ACTION", { failed: "Refused" }, { automationId: null });

    const outcome = { automationId, sent: 1, failed: 5, tooLate: 1, notNeeded: 2 };
    expect(await repository.countReplyOutcomes(workspaceId, starts[0])).toEqual([outcome]);
    expect(await repository.countReplyOutcomes(workspaceId, starts[0], automationId)).toEqual([outcome]);
    expect(await repository.countReplyOutcomes(workspaceId, starts[0], "other")).toEqual([]);
    expect(await repository.countReplyOutcomes(workspaceId, new Date(Date.now() + 60_000).toISOString())).toEqual([]);

    const wrong = ["Lost", "Mailbox full", "Meta delivery is disabled", "Monthly delivery limit reached", "Not sent. Instagram has limited this account.", "Refused", "Refused"];
    expect((await repository.listOutboundDeliveryProblems(workspaceId, 50)).map((row) => row.lastError).sort()).toEqual(wrong);
    expect((await repository.listRecentOutboundFailures(workspaceId, 50)).map((row) => row.lastError).sort()).toEqual(wrong.slice(1));
  });

  it("finds one automation's failures behind a busier one's", async () => {
    const { repository, workspaceId, automationId, newAutomation, message } = await world();
    const busy = await newAutomation();
    const since = new Date(Date.now() - 60 * 60_000).toISOString();
    await message("CLASSIC_ACTION", { failed: "Refused" });
    await message("LEAD_WEBHOOK", { unknown: "Lost" });
    // Neither of these is a failure to look at: one is tried again, the other left out on purpose.
    await message("CLASSIC_ACTION", { failed: "Instagram is busy", code: "RETRYABLE_REJECTION" });
    await message("CLASSIC_ACTION", { failed: "Recipient is suppressed", code: "SUPPRESSED" });
    // Belongs to no automation.
    await message("BROADCAST_RECIPIENT", { failed: "Refused" }, { automationId: null });
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (let index = 0; index < 4; index += 1) await message("CLASSIC_ACTION", { failed: "Refused" }, { automationId: busy });

    expect((await repository.listOutboundDeliveryProblems(workspaceId, 4)).every((row) => row.automationId === busy)).toBe(true);
    expect((await repository.listOutboundDeliveryProblems(workspaceId, 4, automationId)).map((row) => row.lastError).sort()).toEqual(["Instagram is busy", "Lost", "Refused"]);
    expect(await repository.countDeliveryProblemsByAutomation(workspaceId, since)).toEqual({ [automationId]: 2, [busy]: 4 });
    expect(await repository.countDeliveryProblemsByAutomation(await store.newWorkspace(), since)).toEqual({});

    await store.age(workspaceId, 21);
    expect(await repository.countDeliveryProblemsByAutomation(workspaceId, since)).toEqual({ [automationId]: 3, [busy]: 4 });
    // What happened before the window is not counted.
    expect(await repository.countDeliveryProblemsByAutomation(workspaceId, new Date(Date.now() + 1_000).toISOString())).toEqual({});
  });

  it("calls a message failed only when no further try is coming", async () => {
    const { repository, workspaceId, automationId, message } = await world();
    await message("CLASSIC_ACTION", { failed: "Instagram is busy", code: "RETRYABLE_REJECTION" });
    expect(await repository.countReplyOutcomes(workspaceId, starts[0])).toEqual([{ automationId, sent: 0, failed: 0, tooLate: 0, notNeeded: 0 }]);
    await store.age(workspaceId, 21);
    expect(await repository.countReplyOutcomes(workspaceId, starts[0])).toEqual([{ automationId, sent: 0, failed: 1, tooLate: 0, notNeeded: 0 }]);
  });

  it("counts the people of a campaign once at every step, also after their 24 hours", async () => {
    const { repository, workspaceId, automationId, comment } = await world();
    const tapped = new Date(Date.now() - 86_400_000).toISOString();
    await comment("asha", { state: "OPENING_SENT", openingStatus: "SENT" });
    await comment("asha", { state: "LINK_SENT", openingStatus: "SENT", messagingWindowExpiresAt: tapped, finalDeliveryStatus: "SENT", deliveryClickedAt: tapped });
    await comment("asha", { sourceMediaId: "media_2", state: "LINK_SENT", openingStatus: "SENT", messagingWindowExpiresAt: tapped, finalDeliveryStatus: "SENT", deliveryClickedAt: tapped });
    // Tapped, never followed, and their day is over.
    await comment("ravi", { state: "EXPIRED", openingStatus: "SENT", followStatus: false, messagingWindowExpiresAt: tapped });
    // Never tapped.
    await comment("meera", { state: "EXPIRED", openingStatus: "SENT" });
    await comment(undefined, { state: "FAILED", openingStatus: "FAILED" });

    const everyone = { comments: 6, commented: 4, openingSent: 3, optedIn: 2, followed: 1, linkSent: 1, clicked: 1 };
    expect(await repository.countParticipantFunnel(workspaceId, automationId)).toEqual(everyone);
    expect(await repository.countParticipantFunnel(workspaceId)).toEqual(everyone);
    expect((await repository.countParticipantsByMedia(workspaceId, automationId)).sort((a, b) => b.matched - a.matched)).toEqual([
      { mediaId: "media_1", matched: 5, delivered: 1, clicked: 1 },
      { mediaId: "media_2", matched: 1, delivered: 1, clicked: 1 },
    ]);
  });

  it("keeps the people of one window apart from those of another", async () => {
    const { repository, workspaceId, automationId, comment } = await world();
    const nobody = { comments: 0, commented: 0, openingSent: 0, optedIn: 0, followed: 0, linkSent: 0, clicked: 0 };
    await comment("asha");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const between = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await comment("ravi", { sourceMediaId: "media_2" });

    expect(await repository.countParticipantFunnel(workspaceId, automationId, between)).toEqual({ ...nobody, comments: 1, commented: 1 });
    expect(await repository.countParticipantFunnel(workspaceId, automationId, starts[0], between)).toEqual({ ...nobody, comments: 1, commented: 1 });
    expect(await repository.countParticipantFunnel(workspaceId, automationId, starts[0], starts[1])).toEqual(nobody);
    expect(await repository.countParticipantsByMedia(workspaceId, undefined, between)).toEqual([{ mediaId: "media_2", matched: 1, delivered: 0, clicked: 0 }]);
  });
}
