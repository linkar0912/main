import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { NormalizedEvent } from "@/src/lib/automation/types";
import { createTestAutomation, createTestInstagramAccount, createTestWorkspace, TEST_DEFINITION } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";

vi.mock("server-only", () => ({}));
const url = testDatabaseUrl();

describe.skipIf(!url)("deleting a contact, on Postgres", async () => {
  if (!url) return;
  const { prisma } = await import("@/src/lib/prisma");
  const { getRepository } = await import("@/src/lib/repository-provider");
  const { processNormalizedEvent } = await import("@/src/lib/automation/runner");
  const { processBroadcastSend } = await import("@/src/lib/automation/broadcast-runner");
  const { deliveryKeys } = await import("@/src/lib/automation/outbound-delivery");
  const { sealSecret } = await import("@/src/lib/security/secrets");
  const { MetaApiError } = await import("@/src/lib/meta/client");
  const { executeAdminOperation } = await import("./service");
  const { createAdminOperationsRepository } = await import("./repository");

  const key = "ab".repeat(32);
  const secret = "s".repeat(48);
  const repository = getRepository();
  const workspaceIds: string[] = [];
  let workspaceId = "";
  let account = "";
  let person = "";
  /** Stands for everything personal in this run, so it can be searched for. */
  let mark = "";
  let sent: string[] = [];
  /** Instagram refuses the first message of a campaign. */
  let refused = false;
  const client = {
    sendPrivateReply: async (_connection: unknown, _comment: string, message: unknown) => { if (refused) throw new MetaApiError("Not possible", 400, false); sent.push(JSON.stringify(message)); return { recipient_id: person, message_id: `mid_${randomUUID()}` }; },
    replyToComment: async () => ({ id: `reply_${randomUUID()}` }),
    sendDirectMessage: async (_connection: unknown, _to: string, message: unknown) => { sent.push(JSON.stringify(message)); return { message_id: `mid_${randomUUID()}` }; },
    getUserFollowStatus: async () => ({ isUserFollowingBusiness: true }),
    getMedia: async (_connection: unknown, id: string) => ({ id, mediaType: "IMAGE", permalink: "https://www.instagram.com/p/x/", timestamp: "2026-12-01T00:00:00Z" }),
  } as never;
  const comment = (text = "guide"): NormalizedEvent => { const id = `comment_${randomUUID()}`; return { id, commentId: id, accountId: account, type: "comment.created", text, mediaId: "post_1", recipientId: person, senderUsername: `asha.${mark}`, timestamp: Date.now() }; };
  const message = (text: string): NormalizedEvent => ({ id: `mid_in_${randomUUID()}`, accountId: account, type: "message.received", text, recipientId: person, timestamp: Date.now() });
  const work = async (event: NormalizedEvent) => {
    let stored: Promise<unknown> = Promise.resolve();
    await processNormalizedEvent(event, repository, { client, tokenEncryptionKey: key, interactionSecret: secret, campaignsEnabled: true, finalAttempt: true, onEventStored: (_id, write) => { stored = write; } });
    await stored;
  };
  const contactOf = () => prisma.automationContact.findFirstOrThrow({ where: { workspaceId, igScopedUserId: person } });
  const effect = async () => (await createAdminOperationsRepository(prisma, secret).get("contact", (await contactOf()).id))!;
  const run = async (action: string) => { const { id, version } = await contactOf(); return executeAdminOperation("contact", id, { action, version, input: {} }, "owner"); };
  /** Every place in the database that still holds one of these words. */
  const whereFound = async (...words: string[]) => {
    const tables = await prisma.$queryRaw<Array<{ name: string }>>`SELECT table_name AS "name" FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
    const found: string[] = [];
    for (const { name } of tables) for (const word of words) {
      const [row] = await prisma.$queryRawUnsafe<Array<{ count: number }>>(`SELECT COUNT(*)::int AS "count" FROM "${name}" t WHERE t::text ILIKE '%' || $1 || '%'`, word);
      if (row.count) found.push(`${name}: ${word}`);
    }
    return found;
  };

  beforeEach(async () => {
    sent = [];
    refused = false;
    workspaceId = await createTestWorkspace(prisma);
    workspaceIds.push(workspaceId);
    person = `person_${randomUUID()}`;
    mark = randomUUID();
    account = (await createTestInstagramAccount(prisma, workspaceId, { accessTokenEncrypted: sealSecret("TOKEN", key) })).igUserId;
  });
  afterAll(async () => { await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } }); await prisma.$disconnect(); });

  it("leaves nothing that names the person, and the totals as they were", async () => {
    const guide = await createTestAutomation(prisma, workspaceId, { instagramAccountId: account, definition: { ...TEST_DEFINITION, trigger: { type: "message", match: "keyword", keywords: ["price"] }, actions: [{ type: "send_text", text: "It costs 499" }] } });
    await createTestAutomation(prisma, workspaceId, { name: "Campaign", instagramAccountId: account, definition: {
      version: 2, trigger: { type: "comment", source: "any_media", match: "keyword", keywords: ["guide"], mediaIds: [], mediaSnapshots: [] },
      publicReplies: ["Check your messages, @{username}!"], openingMessage: { text: "Want the guide?", optInButtonLabel: "Yes please" },
      followGate: { required: false, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" }, delivery: { text: "Here it is", url: "https://example.com/guide" },
    } });
    const welcome = await createTestAutomation(prisma, workspaceId, { name: "Welcome", instagramAccountId: account, definition: { ...TEST_DEFINITION, trigger: { type: "first_contact" }, actions: [{ type: "send_text", text: "Nice to meet you" }] } });
    await work(message(`price please, I live at 12 ${mark} Lane`));
    await work(comment(`guide for ${mark}`));
    const { id: contactId } = await contactOf();
    await repository.recordAssignmentNotice({ workspaceId, contactId, userId: "teammate", byUserId: "owner", reason: `Call ${mark} back`, atIso: new Date().toISOString() });
    await prisma.automationContact.update({ where: { id: contactId }, data: { email: `${mark}@example.test`, notes: `Prefers calls, ${mark}` } });
    // A welcome that failed long ago: the message it answered is not stored any more.
    await prisma.automationExecution.create({ data: { id: randomUUID(), workspaceId, automationId: welcome.id, externalEventId: "older", dedupeKey: `${welcome.id}:first-contact:${person}`, status: "FAILED", reason: "Meta refused the message" } });
    // A lead email, a finished broadcast and a sequence, as their runners store them.
    const broadcastId = `broadcast_${randomUUID()}`;
    await prisma.broadcast.create({ data: { id: broadcastId, workspaceId, name: "News", text: "Hello", segment: "all_contacts", status: "COMPLETED", total: 1, sent: 1 } });
    const broadcastKey = deliveryKeys.broadcastRecipient(broadcastId, account, person);
    const leadKey = deliveryKeys.lead(contactId, guide.id, "email", "captured");
    const store = (data: { deliveryKey: string; kind: string; recipientId: string; instagramAccountId?: string; broadcastId?: string; state: string; retryable?: boolean }) =>
      prisma.outboundDelivery.create({ data: { id: `delivery_${randomUUID()}`, workspaceId, payload: { to: `${mark}@example.test` }, ...data } });
    await store({ deliveryKey: broadcastKey, kind: "BROADCAST_RECIPIENT", recipientId: person, instagramAccountId: account, broadcastId, state: "SENT" });
    await store({ deliveryKey: leadKey, kind: "LEAD_EMAIL", recipientId: `${mark}@example.test`, state: "FAILED", retryable: true });
    await prisma.workspaceUsageReservation.upsert({ where: { deliveryKey: broadcastKey }, create: { deliveryKey: broadcastKey, workspaceId, periodStart: new Date("2026-12-01") }, update: {} });
    const sequenceId = `sequence_${randomUUID()}`;
    await prisma.automationSequence.create({ data: { id: sequenceId, workspaceId, name: "Welcome", steps: [] } });
    await prisma.sequenceEnrollment.create({ data: { id: `enrollment_${randomUUID()}`, workspaceId, sequenceId, contactId, nextSendAt: new Date() } });

    const totals = async () => ({
      usage: await prisma.workspaceUsageReservation.count({ where: { workspaceId } }),
      sends: await prisma.outboundDelivery.groupBy({ by: ["kind", "state"], where: { workspaceId }, _count: { _all: true }, orderBy: [{ kind: "asc" }, { state: "asc" }] }),
      replies: await repository.countReplies(workspaceId, [new Date(Date.now() - 86_400_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString()]),
      campaign: await prisma.automationParticipant.count({ where: { workspaceId, openingStatus: "SENT" } }),
      broadcast: await repository.reconcileBroadcastCounters(workspaceId, broadcastId),
      guide: await repository.countReplies(workspaceId, [new Date(Date.now() - 86_400_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString()], guide.id),
    });
    const before = await totals();
    expect(await whereFound(person, mark, contactId)).toEqual(expect.arrayContaining([`WebhookEvent: ${mark}`, `OutboundDelivery: ${mark}`, `AutomationParticipant: ${person}`, `AutomationExecution: ${contactId}`, `AssignmentNotice: ${mark}`]));

    const { effects, allowedActions } = await effect();
    expect(allowedActions).toContain("delete");
    expect(effects!.delete.refused).toBeUndefined();
    expect(effects!.delete.lines[0]).toBe("Goes for good: the contact with its name, email, answers, notes and tags; 2 messages and comments from this person; the text of 6 messages to or about them; their place in 1 sequence.");
    expect(effects!.delete.lines).toContain("They have not opted out. If they comment or write again, automations answer them like a new person.");

    await expect(run("delete")).resolves.toMatchObject({ deleted: true, eventsRemoved: 2, messagesEmptied: 6, optOutKept: false });
    expect(await whereFound(person, mark, contactId)).toEqual([]);
    expect(await totals()).toEqual(before);
    // The Contacts screen adds everybody it finds in events and conversations.
    expect((await repository.listRecentParticipants(workspaceId, 10)).map((row) => row.igScopedUserId)).toEqual([undefined]);
    expect(await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } })).toMatchObject({ state: "EXPIRED" });
  });

  it("finds a comment whose campaign message never went out, too", async () => {
    await createTestAutomation(prisma, workspaceId, { name: "Campaign", instagramAccountId: account, definition: {
      version: 2, trigger: { type: "comment", source: "any_media", match: "keyword", keywords: ["guide"], mediaIds: [], mediaSnapshots: [] },
      publicReplies: ["Check your messages, @{username}!"], openingMessage: { text: "Want the guide, {name}?", optInButtonLabel: "Yes please" },
      followGate: { required: false, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" }, delivery: { text: "Here it is", url: "https://example.com/guide" },
    } });
    await work(message("hello"));
    refused = true;
    await work(comment());
    const { id: contactId } = await contactOf();
    expect(await prisma.automationParticipant.findFirstOrThrow({ where: { workspaceId } })).toMatchObject({ state: "FAILED", igScopedUserId: null, username: `asha.${mark}` });
    expect(await whereFound(person, mark)).toEqual(expect.arrayContaining([`AutomationParticipant: ${person}`, `AutomationParticipant: ${mark}`, `OutboundDelivery: ${mark}`]));

    await run("delete");
    expect(await whereFound(person, mark, contactId)).toEqual([]);
    expect(await prisma.automationParticipant.count({ where: { workspaceId, state: "FAILED" } })).toBe(1);
  });

  it("remembers that the person said STOP", async () => {
    await work(message("STOP"));
    const optedOutAt = (await contactOf()).suppressedAt!;
    expect((await effect()).effects!.delete.lines).toContain("Stays: that they asked not to be messaged. Nothing is sent to them unless they ask for messages again.");
    await run("delete");
    expect(await repository.findMessagingOptOut(workspaceId, account, person)).toMatchObject({ optedOutAt: optedOutAt.toISOString() });
    expect(await prisma.webhookEvent.count({ where: { workspaceId } })).toBe(0);

    // As the dialog promises: nothing is sent until they ask for messages again.
    await createTestAutomation(prisma, workspaceId, { instagramAccountId: account });
    sent = [];
    await work(comment());
    expect(sent).toEqual([]);
    await work(message("START"));
    await work(comment());
    expect(sent.at(-1)).toContain("Here is the guide");
  });

  it("lets a person be messaged again when the owner allows it", async () => {
    await work(message("STOP"));
    await repository.recordMessagingOptOut({ workspaceId, instagramAccountId: account, igScopedUserId: person, source: "stop", optedOutAt: new Date().toISOString() });
    await run("unsuppress");
    expect((await contactOf()).suppressedAt).toBeNull();
    expect(await repository.findMessagingOptOut(workspaceId, account, person)).toBeNull();
  });

  it("waits for a broadcast that is still being sent to the person", async () => {
    await work(message("hello"));
    const broadcastId = `broadcast_${randomUUID()}`;
    await prisma.broadcast.create({ data: { id: broadcastId, workspaceId, name: "Sale", text: "Hello", segment: "all_contacts", status: "RUNNING", total: 1 } });
    const deliveryKey = deliveryKeys.broadcastRecipient(broadcastId, account, person);
    await prisma.outboundDelivery.create({ data: { id: `delivery_${randomUUID()}`, workspaceId, deliveryKey, kind: "BROADCAST_RECIPIENT", recipientId: person, instagramAccountId: account, broadcastId, payload: { type: "text", text: "Hello" } } });
    const words = "The broadcast “Sale” is still being sent to this person. Cancel it, or delete the contact when it has finished.";
    expect((await effect()).effects!.delete).toEqual({ lines: [words], refused: true });
    await expect(run("delete")).rejects.toMatchObject({ status: 409, code: "contact_being_messaged", publicMessage: words });

    await processBroadcastSend({ deliveryKey, broadcastId, workspaceId, igAccountId: account, igScopedUserId: person }, repository, { client, tokenEncryptionKey: key, finalAttempt: true });
    await run("delete");
    expect(await prisma.broadcast.findUniqueOrThrow({ where: { id: broadcastId } })).toMatchObject({ status: "COMPLETED", sent: 1, total: 1 });
    expect(await whereFound(person)).toEqual([]);
  });

  it("changes nothing when the contact was edited in the meantime", async () => {
    await work(message("price"));
    const { id, version } = await contactOf();
    await expect(executeAdminOperation("contact", id, { action: "delete", version: version + 1, input: {} }, "owner")).rejects.toMatchObject({ code: "stale_version" });
    expect(await prisma.webhookEvent.count({ where: { workspaceId } })).toBe(1);
  });
});
