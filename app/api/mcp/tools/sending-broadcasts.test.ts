import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RouteCall, RouteResult } from "@/src/lib/mcp/call-route";
import type { BroadcastRecord } from "@/src/lib/repository";

import type { ToolContext } from "../tool";
import { BROADCAST_TOOLS } from "./sending-broadcasts";

vi.mock("server-only", () => ({}));

const HOUR = 60 * 60_000;
const NOW = new Date("2026-12-23T06:00:00.000Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR).toISOString();
const STOP = "Reply STOP to stop these messages.";
const LINE = "Need automation like this? Visit https://linkar.in";

const row = (change: Partial<BroadcastRecord> = {}): BroadcastRecord => ({
  id: "broadcast_1", workspaceId: "workspace_1", name: "Sale", text: "20% off today", segment: "all_contacts", status: "COMPLETED",
  total: 2, sent: 2, failed: 0, skipped: 0, createdAt: at(-1), startsAt: at(-1), queuedAt: at(-1), completedAt: at(-0.9), ...change,
});
const audience = (change = {}) => ({
  startsLater: false, startsAt: at(0), people: 3, maximum: 500, willMessage: 3, accounts: [{ instagramAccountId: "1789", people: 3 }], outOfTime: 0,
  endsAt: at(0), heldByQuietHours: false, messagesLeft: 900, messagesLimit: 1_000, broadcastsLeft: 9, broadcastsLimit: 10, ...change,
});
const limits = { broadcastsEnabled: true, monthlyBroadcastLimit: 10 };
const good = (data: unknown, more = {}): RouteResult => ({ ok: true, status: 200, body: { data, ...more } });

let answers: Record<string, RouteResult>;
let calls: Array<RouteCall & { name: string }>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  calls = [];
  answers = {
    "GET /api/broadcasts": good([], { hasMore: false }),
    "GET /api/broadcasts/audience": good(audience()),
    "GET /api/workspace/bootstrap": good({ limits }),
    "GET /api/meta/connection": good([{ igUserId: "1789", username: "acme.shop", status: "CONNECTED" }, { igUserId: "1790", username: "acme.two", status: "CONNECTED" }]),
    "GET /api/workspace/messaging": good(null, { timezone: "Asia/Kolkata" }),
    "POST /api/broadcasts": { ok: true, status: 201, body: { data: row({ status: "RUNNING", total: 3, sent: 0, completedAt: undefined }), audience: { eligible: 3, queued: 3, truncated: false, outOfMessages: false } } },
  };
});
afterEach(() => { vi.useRealTimers(); });

const context = {
  key: { role: "OWNER" },
  call: async (_handler: unknown, call: RouteCall) => {
    const name = `${call.method} ${call.route}`;
    calls.push({ ...call, name });
    return answers[name];
  },
} as unknown as ToolContext;

async function run(name: string, input: Record<string, unknown>) {
  const tool = BROADCAST_TOOLS.find((one) => one.name === name)!;
  const result = await tool.run(tool.schema.parse(input), context);
  return { isError: result.isError === true, value: JSON.parse(result.content[0].text) as Record<string, any>, text: result.content[0].text };
}
const input = { name: "Sale", text: "20% off today", sendTo: "all_contacts" };
const create = (change = {}) => run("create_broadcast", { ...input, ...change });
const posts = () => calls.filter((call) => call.name === "POST /api/broadcasts");
const keyOf = (index: number) => posts()[index].headers!["idempotency-key"];

describe("create_broadcast, before it is confirmed", () => {
  it("sends nothing and names the people, the account, the exact text and the start", async () => {
    const { isError, value } = await create();
    expect(isError).toBe(false);
    expect(value).toMatchObject({
      done: false, textAsSent: `20% off today\n\n${STOP}\n\n${LINE}`, sendTo: "all_contacts", startsLater: false, startsAt: at(0), timeZone: "Asia/Kolkata", people: 3,
      accounts: [{ instagramAccountId: "1789", username: "acme.shop", people: 3 }], broadcastsLeft: 9, messagesLeft: 900, warnings: [],
    });
    expect(value.message).toContain("to 3 people right now, from “@acme.shop”.");
    expect(value.lines).toContain("It uses 3 of the 900 messages you have left this month.");
    expect(value.untrustedText.fields).toEqual(expect.arrayContaining(["textAsSent", "accounts[].username", "message"]));
    expect(posts()).toEqual([]);
    expect(calls.find((call) => call.name === "GET /api/broadcasts/audience")!.query).toEqual({ segment: "all_contacts", startAt: undefined });
  });

  it("leaves Linkar's line out only when the plan says so", async () => {
    answers["GET /api/workspace/bootstrap"] = good({ limits: { ...limits, linkarLineEnabled: false } });
    expect((await create()).value.textAsSent).toBe(`20% off today\n\n${STOP}`);
    answers["GET /api/workspace/bootstrap"] = good({ limits: { ...limits, linkarLineEnabled: true } });
    expect((await create()).value.textAsSent).toContain(LINE);
    // Without the plan the exact text is not known, so nothing is asked.
    answers["GET /api/workspace/bootstrap"] = { ok: false, status: 500, body: {} };
    expect(await create()).toMatchObject({ isError: true, value: { status: 500 } });
  });

  it("says what becomes of placeholders", async () => {
    const { value } = await create({ text: "Hi {username}, or {first_name}? Send STOP to unsubscribe" });
    expect(value.textAsSent).toBe(`Hi {username}, or {first_name}? Send STOP to unsubscribe\n\n${LINE}`);
    expect(value.lines.at(-1)).toContain("{username} becomes each person's Instagram name");
    expect(value.warnings).toEqual(["People would read “{first_name}” exactly like that: a broadcast only fills in {username}."]);
    // A long name can push the last line out.
    const long = await create({ text: `Hi {username} ${"x".repeat(885)}` });
    const onlyWhereItFits = `“${LINE}” stands under it only where the person's name leaves room for it.`;
    expect(long.value.lines.at(-1)).toBe(onlyWhereItFits);
    // Twice in the text: a short name leaves room, one of 15 letters does not, and for one of 30 there is no room, so it reads "there".
    expect((await create({ text: `Hi {username}, {username} ${"x".repeat(885)}` })).value.lines.at(-1)).toBe(onlyWhereItFits);
    expect((await create({ text: "Hi {username}, {username}" })).value.lines).not.toContain(onlyWhereItFits);
  });

  it("names several accounts with their people, and every connected one for a later start", async () => {
    const accounts = [{ instagramAccountId: "1790", people: 2 }, { instagramAccountId: "1789", people: 1 }];
    answers["GET /api/broadcasts/audience"] = good(audience({ accounts }));
    expect((await create()).value.message).toContain("from “@acme.two” (2 people) and “@acme.shop” (1 person).");

    answers["GET /api/broadcasts/audience"] = good(audience({ startsLater: true, startsAt: "2026-12-24T04:30:00.000Z" }));
    const { value } = await create({ startAt: "2026-12-24T10:00:00+05:30" });
    expect(value.message).toContain("for Thursday, 24 December 2026 at 10:00 am (India Standard Time). Its people are chosen then, from “@acme.shop” (3 people) and “@acme.two” (0 people): right now that would be 3 people.");
    expect(value).toMatchObject({ startsLater: true, startsAt: "2026-12-24T04:30:00.000Z" });
    // On the workspace's clock, not on this computer's.
    expect(value.lines[0]).toBe("It starts on Thursday, 24 December 2026 at 10:00 am (India Standard Time).");
    expect(calls.at(-1)!.name).not.toBe("POST /api/broadcasts");
  });

  it("does not ask when nobody would get it, and says why", async () => {
    answers["GET /api/broadcasts/audience"] = good(audience({ people: 0, willMessage: 0, accounts: [] }));
    expect(await create()).toMatchObject({ isError: true, value: { error: "not_possible_now", message: expect.stringContaining("Nobody in this group messaged you in the last 24 hours") } });
    answers["GET /api/broadcasts/audience"] = good(audience({ broadcastsLeft: 0 }));
    expect((await create()).value.message).toContain("You have used all 10 broadcasts of this month.");
    answers["GET /api/meta/connection"] = good([{ igUserId: "1789", username: "acme.shop", status: "EXPIRED" }]);
    expect((await create()).value.message).toContain("No connected Instagram account can send right now");
    answers["GET /api/workspace/bootstrap"] = good({ limits: { broadcastsEnabled: false, monthlyBroadcastLimit: 0 } });
    expect((await create()).value).toMatchObject({ error: "entitlement_required", message: expect.stringContaining("Broadcasts come with the Growth plan") });
    answers["GET /api/broadcasts/audience"] = { ok: false, status: 403, body: { error: "forbidden" } };
    expect((await create()).value).toMatchObject({ status: 403, message: expect.stringContaining("Only an owner or admin") });
  });

  it("refuses a start that has passed and a text that is too long, confirmed or not", async () => {
    for (const confirm of [undefined, true]) {
      expect((await create({ startAt: at(-0.01), confirm })).value.error).toBe("start_has_passed");
      // It fits by itself, but not with the line about STOP.
      expect((await create({ text: "x".repeat(990), confirm })).value).toMatchObject({ error: "too_long", message: expect.stringContaining("Remove 26 characters.") });
    }
    expect((await run("check_broadcast_audience", { sendTo: "all_contacts", startAt: at(0) })).value.error).toBe("start_has_passed");
    expect(calls).toEqual([]);
    await expect(create({ startAt: "2026-12-24T10:00:00" })).rejects.toThrow("its offset");
  });
});

describe("create_broadcast, confirmed", () => {
  it("sends it with a key that the same call always has", async () => {
    const { isError, value, text } = await create({ confirm: true, startAt: "2026-12-24T10:00:00+05:30" });
    expect(isError).toBe(false);
    expect(value).toMatchObject({ done: true, message: "The broadcast started for 3 people.", broadcast: { broadcastId: "broadcast_1", status: "Sending", people: 3, sent: 0 } });
    expect(text).not.toContain("workspace_1");
    expect(posts()).toEqual([expect.objectContaining({ body: { name: "Sale", text: "20% off today", segment: "all_contacts", scheduleStart: "2026-12-24T10:00:00+05:30" } })]);
    expect(keyOf(0)).toMatch(/^[a-f0-9]{64}$/);

    // Another name, group or start is still the same message, also with Linkar's lines typed under it.
    await create({ confirm: true, name: "Sale again", sendTo: "captured_email", text: `20% off today\n\n${STOP}\n\n${LINE}` });
    expect(keyOf(1)).toBe(keyOf(0));
    await create({ confirm: true, text: "30% off today" });
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it("does not send a message again that is out, on its way or scheduled", async () => {
    const waiting = { status: "PENDING", total: 0, sent: 0, createdAt: at(-90), startsAt: at(24), completedAt: undefined } as const;
    const cases: Array<[Partial<BroadcastRecord>, string]> = [
      [{}, "The broadcast “Sale” already sent this message to 2 people on Wednesday, 23 December 2026 at 10:30 am (India Standard Time), so nothing was sent now."],
      [waiting, "is already scheduled to send this message on Thursday, 24 December 2026 at 11:30 am (India Standard Time), so nothing was sent now. To change when it starts or who gets it, cancel that one first with cancel_broadcast."],
      [{ status: "RUNNING", createdAt: at(-30), sent: 0, completedAt: undefined }, "is sending this message to 2 people right now"],
      // Saved days ago, and it started this morning.
      [{ createdAt: at(-90), startsAt: at(-2) }, "already sent this message to 2 people"],
      [{ status: "CANCELLED", sent: 0, failed: 1, skipped: 1 }, "people may have got it"],
      // One of the two was being sent when it was stopped.
      [{ status: "CANCELLED", sent: 0, skipped: 1 }, "people may have got it"],
    ];
    for (const [change, words] of cases) {
      answers["GET /api/broadcasts"] = good([row({ id: "other", text: "Something else" }), row(change)]);
      for (const confirm of [undefined, true]) {
        const { isError, value } = await create({ confirm });
        expect(isError).toBe(true);
        expect(value).toMatchObject({ error: "already_sent", broadcast: { broadcastId: "broadcast_1", name: "Sale" } });
        expect(value.message).toContain(words);
        expect(value.message).toContain("repeatOf: broadcast_1");
        expect(value.untrustedText.fields).toEqual(expect.arrayContaining(["message", "broadcast.name", "broadcast.text"]));
      }
      expect((await create({ confirm: true, repeatOf: "other" })).value.error).toBe("already_sent");
    }
    expect(posts()).toEqual([]);
  });

  it("sends it once more when the user wants exactly that", async () => {
    answers["GET /api/broadcasts"] = good([row()]);
    const asked = await create({ repeatOf: "broadcast_1" });
    expect(asked.value).toMatchObject({ done: false, warnings: ["The broadcast “Sale” (sent) has the same message, so people can get it twice."] });
    expect((await create({ repeatOf: "broadcast_1", confirm: true })).value.done).toBe(true);
    // The second one is on the list now, so the same call stops there.
    answers["GET /api/broadcasts"] = good([row({ id: "broadcast_2", status: "RUNNING" }), row()]);
    expect((await create({ repeatOf: "broadcast_1", confirm: true })).value).toMatchObject({ error: "already_sent", broadcast: { broadcastId: "broadcast_2" } });
    expect(posts()).toHaveLength(1);
  });

  it("goes out again after a day, or when the earlier one reached nobody", async () => {
    await create({ confirm: true });
    const earlier: Array<Partial<BroadcastRecord>> = [
      { createdAt: at(-26), startsAt: at(-26), completedAt: at(-25) },
      { status: "CANCELLED", sent: 0, skipped: 2 },
      { status: "CANCELLED", total: 0, sent: 0, startsAt: at(5) },
      { total: 0, sent: 0 },
    ];
    for (const change of earlier) {
      answers["GET /api/broadcasts"] = good([row(change)]);
      expect((await create()).value.done).toBe(false);
      expect((await create({ confirm: true })).value.done).toBe(true);
    }
    expect(posts()).toHaveLength(5);
    // The first key belongs to the earlier broadcast, so the next one needs another.
    expect(new Set([1, 2, 3, 4].map(keyOf)).size).toBe(1);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("sends nothing when it cannot see the earlier broadcasts", async () => {
    answers["GET /api/broadcasts"] = { ok: false, status: 500, body: {} };
    expect((await create()).isError).toBe(true);
    expect((await create({ confirm: true })).isError).toBe(true);
    expect(posts()).toEqual([]);
  });

  it("says what became of it", async () => {
    const answered = async (status: number, body: Record<string, unknown>) => {
      answers["POST /api/broadcasts"] = { ok: status < 300, status, body };
      return create({ confirm: true });
    };
    const counts = { eligible: 612, queued: 500, truncated: true, outOfMessages: false };
    const running = row({ status: "RUNNING", total: 500, sent: 0, completedAt: undefined });
    expect((await answered(201, { data: running, audience: counts })).value.message).toBe("The broadcast started for the 500 who wrote most recently, of 612 people. The others do not get it.");
    expect((await answered(201, { data: running, audience: { ...counts, queued: 40, outOfMessages: true } })).value.message).toBe("The broadcast started for 40 of 612 people, as many as the messages left this month allow.");
    const scheduled = await answered(201, { data: row({ status: "PENDING", total: 0, sent: 0, startsAt: "2026-12-24T04:30:00.000Z", completedAt: undefined }) });
    expect(scheduled.value).toMatchObject({ done: true, message: "Scheduled for Thursday, 24 December 2026 at 10:00 am (India Standard Time). Its people are chosen then.", broadcast: { status: "Scheduled" } });
    expect(scheduled.value.broadcast).not.toHaveProperty("people");
    expect((await answered(200, { data: running, replayed: true })).value).toMatchObject({ done: true, message: "An earlier call already started this broadcast, so it was not sent a second time." });

    const nobody = row({ total: 0, sent: 0, usageReleasedAt: at(0) });
    expect(await answered(201, { data: nobody, audience: { ...counts, eligible: 0, queued: 0 } })).toMatchObject({ isError: true, value: { error: "nobody_to_send_to" } });
    expect(await answered(200, { data: row({ status: "CANCELLED", sent: 0, skipped: 2 }), replayed: true })).toMatchObject({ isError: true, value: { error: "reached_nobody", message: expect.stringContaining("Send the same call again") } });
    const partly = await answered(502, { error: "Some people could not be queued. Delivery is partial - check the queue.", data: running, audience: counts });
    expect(partly).toMatchObject({ isError: true, value: { error: "partly_sent", message: expect.stringContaining("Do not send it again"), broadcast: { status: "Sending" } } });
    const closed = await answered(503, { error: "The send queue did not answer, so nobody was messaged. Try again in a minute.", data: running, queued: 0 });
    expect(closed.value).toMatchObject({ status: 503, message: expect.stringContaining("nobody was messaged") });
    expect(closed.value).not.toHaveProperty("data");
    expect((await answered(409, { error: "limit_reached", capability: "broadcasts", used: 10, limit: 10 })).value.message).toContain("You have used all 10 broadcasts your plan includes this month.");
  });
});

describe("the other broadcast tools", () => {
  it("checks who a broadcast reaches", async () => {
    answers["GET /api/broadcasts/audience"] = good(audience({ people: 4, outOfTime: 1 }));
    const { value } = await run("check_broadcast_audience", { sendTo: "captured_email", startAt: at(5) });
    expect(value).toMatchObject({ possible: true, people: 3, accounts: [{ username: "acme.shop", people: 3 }], timeZone: "Asia/Kolkata", broadcastsLeft: 9 });
    expect(value.warnings[0]).toContain("1 person would miss it");
    expect(calls[0].query).toEqual({ segment: "captured_email", startAt: at(5) });
    answers["GET /api/broadcasts/audience"] = good(audience({ people: 0, willMessage: 0, accounts: [] }));
    expect((await run("check_broadcast_audience", { sendTo: "all_contacts" })).value).toMatchObject({ possible: false, people: 0, lines: [expect.stringContaining("Nobody in this group")] });
  });

  it("lists as many as asked for, in the words of the screen", async () => {
    const rows = [
      row({ id: "a", status: "PENDING", total: 0, sent: 0, startsAt: at(5), completedAt: undefined }),
      row({ id: "b", status: "CANCELLED", total: 0, sent: 0, closedReason: "missed_start", usageReleasedAt: at(0) }),
      row({ id: "c", status: "CANCELLED", total: 9, sent: 4, skipped: 5, closedReason: "missed_start" }),
      row({ id: "d", total: 0, sent: 0, usageReleasedAt: at(0) }),
      row({ id: "e", status: "CANCELLED", total: 0, sent: 0, closedReason: "no_messages_left" }),
      row({ id: "f", startsAt: undefined }),
    ];
    answers["GET /api/broadcasts"] = good(rows, { hasMore: false });
    const { value } = await run("list_broadcasts", { limit: 6 });
    expect(value).toMatchObject({ hasMore: false });
    expect(value.broadcasts.map((one: Record<string, unknown>) => [one.broadcastId, one.status, one.lines])).toEqual([
      ["a", "Scheduled", ["Its people are chosen when it starts."]],
      ["b", "Cancelled", ["Linkar could not send it in time, so it did not go out.", "No broadcast of the month was used."]],
      ["c", "Cancelled", ["Linkar could not send the rest in time."]],
      ["d", "Sent", ["Nobody had messaged the business in the 24 hours before, so there was no one to send it to.", "No broadcast of the month was used."]],
      ["e", "Cancelled", ["There were no messages left that month when it was due, so it did not go out."]],
      ["f", "Sent", undefined],
    ]);
    expect(value.broadcasts[5]).toEqual({ broadcastId: "f", name: "Sale", status: "Sent", text: "20% off today", sendTo: "all_contacts", startsAt: at(-1), people: 2, sent: 2, failed: 0, skipped: 0, endedAt: at(-0.9) });
    // The route gives at least twenty.
    expect((await run("list_broadcasts", { limit: 2 })).value).toMatchObject({ broadcasts: [{ broadcastId: "a" }, { broadcastId: "b" }], hasMore: true });
    expect(calls.map((call) => call.query)).toEqual([{ limit: 6 }, { limit: 2 }]);
  });

  it("stops a broadcast and says who got it", async () => {
    const stop = async (change: Partial<BroadcastRecord>, status = 200) => {
      answers["PATCH /api/broadcasts/[id]"] = { ok: status === 200, status, body: { ...(status === 409 ? { error: "This broadcast has already finished." } : {}), data: row({ status: "CANCELLED", ...change }) } };
      return run("cancel_broadcast", { broadcastId: "broadcast_1" });
    };
    expect((await stop({ sent: 0, skipped: 2, usageReleasedAt: at(0) })).value).toMatchObject({ done: true, message: "Stopped before anybody got it.", broadcast: { status: "Cancelled", lines: ["No broadcast of the month was used."] } });
    expect((await stop({ total: 9, sent: 1, failed: 2, skipped: 5 })).value.message).toBe("Stopped. Nobody else gets it. 1 person already got it. For 1 person it was being sent at that moment, so it can still arrive. For 2 people sending failed or was never confirmed, so some of them may have got it.");
    expect(await stop({ status: "COMPLETED" }, 409)).toMatchObject({ isError: true, value: { error: "already_ended", broadcast: { status: "Sent" } } });
    expect(calls[0]).toMatchObject({ params: { id: "broadcast_1" }, body: { status: "CANCELLED" } });
    answers["PATCH /api/broadcasts/[id]"] = { ok: false, status: 404, body: { error: "Broadcast not found" } };
    expect((await run("cancel_broadcast", { broadcastId: "no" })).value).toMatchObject({ status: 404, message: "Broadcast not found" });
  });
});
