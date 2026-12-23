import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recentDays } from "@/src/lib/workspace-day";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  getAutomation: vi.fn(),
  countParticipantsByState: vi.fn(),
  getSavedTimeZone: vi.fn(),
  countReplies: vi.fn(),
  countReplyOutcomes: vi.fn(),
  countParticipantsByMedia: vi.fn(),
  countParticipantFunnel: vi.fn(),
  countCapturedContacts: vi.fn(),
  countEmailCaptureFunnel: vi.fn(),
  countSuppressedContacts: vi.fn(),
  getWorkspaceUsage: vi.fn(),
  getMonthlyDeliveryLimit: vi.fn(),
  paymentFailedUntil: vi.fn(),
}));

vi.mock("@/src/lib/billing/failed-payment", () => ({ paymentFailedUntil: mocks.paymentFailedUntil }));

vi.mock("@/src/lib/entitlements/service", () => ({
  getEntitlementService: () => ({ getMonthlyDeliveryLimit: mocks.getMonthlyDeliveryLimit }),
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => ({
    getAutomation: mocks.getAutomation,
    countParticipantsByState: mocks.countParticipantsByState,
    getSavedTimeZone: mocks.getSavedTimeZone,
    countReplies: mocks.countReplies,
    countReplyOutcomes: mocks.countReplyOutcomes,
    countParticipantsByMedia: mocks.countParticipantsByMedia,
    countParticipantFunnel: mocks.countParticipantFunnel,
    countCapturedContacts: mocks.countCapturedContacts,
    countEmailCaptureFunnel: mocks.countEmailCaptureFunnel,
    countSuppressedContacts: mocks.countSuppressedContacts,
    getWorkspaceUsage: mocks.getWorkspaceUsage,
  }),
}));

let GET: typeof import("./route").GET;

const nobody = { comments: 0, commented: 0, openingSent: 0, optedIn: 0, followed: 0, linkSent: 0, clicked: 0 };
const none = { sent: 0, people: 0 };
const noReplies = async (_workspace: string, dayStarts: string[]) => ({ days: dayStarts.map(() => none), recent: none, before: none });
/** When a window of that many days began for a workspace that has not chosen a time zone. */
const sinceFor = (days: number) => recentDays(days, "Asia/Kolkata")[0].startsAt;

describe("GET /api/insights", () => {
  beforeEach(async () => {
    // A fresh route module per test: the 30-second result cache lives in it.
    vi.resetModules();
    ({ GET } = await import("./route"));
    mocks.getValidatedSession.mockReset().mockResolvedValue({ workspaceId: "workspace_1", userId: "user_1" });
    mocks.getAutomation.mockReset().mockResolvedValue({ id: "automation_1", definition: { version: 2, trigger: { type: "comment" } } });
    mocks.countParticipantsByState.mockReset().mockResolvedValue({});
    mocks.getSavedTimeZone.mockReset().mockResolvedValue(null);
    mocks.countReplies.mockReset().mockImplementation(noReplies);
    mocks.countReplyOutcomes.mockReset().mockResolvedValue([]);
    mocks.countParticipantsByMedia.mockReset().mockResolvedValue([]);
    mocks.countParticipantFunnel.mockReset().mockResolvedValue(nobody);
    mocks.countCapturedContacts.mockReset().mockResolvedValue(0);
    mocks.countEmailCaptureFunnel.mockReset().mockResolvedValue({ asked: 0, captured: 0 });
    mocks.countSuppressedContacts.mockReset().mockResolvedValue(0);
    mocks.getWorkspaceUsage.mockReset().mockResolvedValue({ deliveriesReserved: 0, broadcastsCreated: 0 });
    mocks.getMonthlyDeliveryLimit.mockReset().mockResolvedValue(null);
    mocks.paymentFailedUntil.mockReset().mockResolvedValue(null);
  });

  it("passes the selected automation to every analytics query", async () => {
    const response = await GET(new Request("http://localhost/api/insights?automationId=automation_1"));

    expect(response.status).toBe(200);
    expect(mocks.getAutomation).toHaveBeenCalledWith("workspace_1", "automation_1");
    expect(mocks.countParticipantsByState).toHaveBeenCalledWith("workspace_1", "automation_1");
    // Twice the 14-day window: the older half is the comparison period.
    expect(mocks.countReplies).toHaveBeenCalledWith("workspace_1", recentDays(28, "Asia/Kolkata").map((day) => day.startsAt), "automation_1");
    expect(mocks.countReplyOutcomes).toHaveBeenCalledWith("workspace_1", sinceFor(14), "automation_1");
    expect(mocks.countParticipantsByMedia).toHaveBeenCalledWith("workspace_1", "automation_1");
    expect(mocks.countParticipantFunnel).toHaveBeenCalledWith("workspace_1", "automation_1");
  });

  it("shows the newer half of the days, with each half's totals, link clicks included", async () => {
    mocks.countReplies.mockResolvedValue({
      days: Array.from({ length: 14 }, (_, index) => ({ sent: index < 7 ? 1 : 3, people: index < 7 ? 1 : 2 })),
      recent: { sent: 21, people: 5 },
      before: { sent: 7, people: 4 },
    });
    mocks.countParticipantFunnel.mockImplementation(async (_workspace: string, _automation: string | undefined, since?: string, until?: string) =>
      ({ ...nobody, clicked: !since ? 90 : until ? 6 : 12 }));

    const body = await (await GET(new Request("http://localhost/api/insights?days=7"))).json();

    const days = recentDays(7, "Asia/Kolkata").map((day) => day.day);
    expect(body.timeseries).toEqual({
      days: 7,
      timeZone: "Asia/Kolkata",
      participantsPerDay: days.map((day) => ({ day, count: 2 })),
      sentPerDay: days.map((day) => ({ day, count: 3 })),
    });
    // Five people over the week, although two were reached on each of its days.
    expect(body).toMatchObject({ reached: 5, clicks: 12, previous: { sent: 7, reached: 4, clicks: 6 } });
    expect(mocks.countParticipantFunnel).toHaveBeenCalledWith("workspace_1", undefined, sinceFor(7));
    expect(mocks.countParticipantFunnel).toHaveBeenCalledWith("workspace_1", undefined, sinceFor(14), sinceFor(7));
  });

  it("counts days by the workspace's own clock", async () => {
    mocks.getSavedTimeZone.mockResolvedValue("America/New_York");
    const body = await (await GET(new Request("http://localhost/api/insights?days=7"))).json();
    expect(body.timeseries.timeZone).toBe("America/New_York");
    expect(mocks.countReplies).toHaveBeenCalledWith("workspace_1", recentDays(14, "America/New_York").map((day) => day.startsAt), undefined);
  });

  it("ignores a window the range control doesn't offer", async () => {
    const body = await (await GET(new Request("http://localhost/api/insights?days=365"))).json();
    expect(body.timeseries.sentPerDay).toHaveLength(14);
  });

  it("reports what became of each automation's replies from the start of the window", async () => {
    const outcomes = [
      { automationId: "automation_1", sent: 9, failed: 1, tooLate: 0, notNeeded: 0 },
      { automationId: "automation_2", sent: 4, failed: 0, tooLate: 2, notNeeded: 0 },
    ];
    mocks.countReplyOutcomes.mockResolvedValue(outcomes);
    const body = await (await GET(new Request("http://localhost/api/insights?days=30"))).json();
    expect(body.automations).toEqual(outcomes);
    expect(mocks.countReplyOutcomes).toHaveBeenCalledWith("workspace_1", sinceFor(30), undefined);
  });

  it("returns the workspace-wide cumulative journey when no automation is selected", async () => {
    const everyone = { comments: 14, commented: 10, openingSent: 8, optedIn: 5, followed: 4, linkSent: 4, clicked: 3 };
    mocks.countParticipantFunnel.mockResolvedValue(everyone);
    const body = await (await GET(new Request("http://localhost/api/insights"))).json();
    expect(mocks.countParticipantFunnel).toHaveBeenCalledWith("workspace_1", undefined);
    expect(body.journey).toEqual(everyone);
  });

  it("include=usage says until when the plan stays after a failed payment", async () => {
    mocks.paymentFailedUntil.mockResolvedValue("2026-10-14T06:00:00.000Z");
    const body = await (await GET(new Request("http://localhost/api/insights?include=usage"))).json();
    expect(mocks.paymentFailedUntil).toHaveBeenCalledExactlyOnceWith("workspace_1");
    expect(body.usage).toEqual({ deliveriesThisMonth: 0, monthlyDeliveryLimit: null, paymentFailedUntil: "2026-10-14T06:00:00.000Z" });
  });

  it("include=usage reports this month's deliveries against the plan's delivery limit", async () => {
    mocks.getWorkspaceUsage.mockResolvedValue({ deliveriesReserved: 7, broadcastsCreated: 1 });
    mocks.getMonthlyDeliveryLimit.mockResolvedValue(1_000);
    const response = await GET(new Request("http://localhost/api/insights?automationId=automation_1&include=usage"));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.usage).toEqual({ deliveriesThisMonth: 7, monthlyDeliveryLimit: 1_000 });
    expect(mocks.getWorkspaceUsage).toHaveBeenCalledWith("workspace_1", expect.stringMatching(/^\d{4}-\d{2}-01$/));
    expect(mocks.getMonthlyDeliveryLimit).toHaveBeenCalledWith("workspace_1");
    expect(mocks.countParticipantsByState).not.toHaveBeenCalled();
    expect(mocks.countReplies).not.toHaveBeenCalled();
  });

  it("include=overview returns the dashboard's fields and skips the ones it never renders", async () => {
    mocks.countReplies.mockResolvedValue({
      days: Array.from({ length: 28 }, (_, index) => index === 27 ? { sent: 5, people: 3 } : none),
      recent: { sent: 5, people: 3 },
      before: { sent: 2, people: 1 },
    });
    mocks.countCapturedContacts.mockResolvedValue(11);
    mocks.countSuppressedContacts.mockResolvedValue(2);

    const response = await GET(new Request("http://localhost/api/insights?include=overview"));

    expect(response.status).toBe(200);
    const days = recentDays(14, "Asia/Kolkata").map((day) => day.day);
    expect(await response.json()).toEqual({
      timeseries: {
        days: 14,
        timeZone: "Asia/Kolkata",
        participantsPerDay: days.map((day, index) => ({ day, count: index === 13 ? 3 : 0 })),
        sentPerDay: days.map((day, index) => ({ day, count: index === 13 ? 5 : 0 })),
      },
      reached: 3,
      previous: { sent: 2, reached: 1 },
      capturedEmails: 11,
      optedOut: 2,
      contactTotalsScope: "workspace",
    });
    // Home shows neither the funnel, per-post performance, nor plan usage, so
    // those queries must not run for it.
    expect(mocks.countParticipantsByState).not.toHaveBeenCalled();
    expect(mocks.countParticipantsByMedia).not.toHaveBeenCalled();
    expect(mocks.countParticipantFunnel).not.toHaveBeenCalled();
    expect(mocks.countReplyOutcomes).not.toHaveBeenCalled();
  });

  it.each([7, 30])("include=overview follows a %i-day window for Home's range switch", async (days) => {
    const body = await (await GET(new Request(`http://localhost/api/insights?include=overview&days=${days}`))).json();
    expect(mocks.countReplies).toHaveBeenCalledWith("workspace_1", recentDays(days * 2, "Asia/Kolkata").map((day) => day.startsAt), undefined);
    expect(body.timeseries.days).toBe(days);
    expect(body.timeseries.sentPerDay).toHaveLength(days);
  });

  it("include=overview falls back to 14 days for a window Home doesn't offer", async () => {
    const body = await (await GET(new Request("http://localhost/api/insights?include=overview&days=90"))).json();
    expect(body.timeseries.days).toBe(14);
    expect(body.timeseries.sentPerDay).toHaveLength(14);
  });

  describe("include=automation", () => {
    it("needs an automation", async () => {
      const response = await GET(new Request("http://localhost/api/insights?include=automation&days=7"));
      expect(response.status).toBe(400);
      expect(mocks.countParticipantFunnel).not.toHaveBeenCalled();
    });

    it("404s a foreign automation before any analytics query", async () => {
      mocks.getAutomation.mockResolvedValue(null);
      const response = await GET(new Request("http://localhost/api/insights?include=automation&automationId=foreign&days=7"));
      expect(response.status).toBe(404);
      expect(mocks.getAutomation).toHaveBeenCalledWith("workspace_1", "foreign");
      expect(mocks.countParticipantFunnel).not.toHaveBeenCalled();
      expect(mocks.countReplyOutcomes).not.toHaveBeenCalled();
    });

    it("keeps every measure inside the window, next to the window before it", async () => {
      const journey = { comments: 12, commented: 10, openingSent: 9, optedIn: 6, followed: 5, linkSent: 5, clicked: 4 };
      const journeyBefore = { comments: 6, commented: 6, openingSent: 5, optedIn: 3, followed: 2, linkSent: 2, clicked: 2 };
      mocks.countReplies.mockResolvedValue({ days: Array.from({ length: 14 }, () => ({ sent: 3, people: 2 })), recent: { sent: 21, people: 8 }, before: { sent: 7, people: 5 } });
      mocks.countReplyOutcomes.mockImplementation(async (_workspace: string, since: string) => since === sinceFor(7)
        ? [{ automationId: "automation_1", sent: 21, failed: 2, tooLate: 3, notNeeded: 1 }]
        : [{ automationId: "automation_1", sent: 28, failed: 5, tooLate: 3, notNeeded: 1 }]);
      mocks.countParticipantFunnel.mockImplementation(async (_workspace: string, _automation: string, _since: string, until?: string) => until ? journeyBefore : journey);
      mocks.countParticipantsByMedia.mockResolvedValue([{ mediaId: "small", matched: 2, delivered: 1, clicked: 1 }, { mediaId: "big", matched: 8, delivered: 4, clicked: 3 }]);

      const response = await GET(new Request("http://localhost/api/insights?include=automation&automationId=automation_1&days=7"));
      expect(response.status).toBe(200);
      const body = await response.json();

      expect(mocks.countParticipantFunnel).toHaveBeenCalledWith("workspace_1", "automation_1", sinceFor(7));
      expect(mocks.countParticipantFunnel).toHaveBeenCalledWith("workspace_1", "automation_1", sinceFor(14), sinceFor(7));
      expect(mocks.countParticipantsByMedia).toHaveBeenCalledWith("workspace_1", "automation_1", sinceFor(7));
      expect(mocks.countReplies).toHaveBeenCalledWith("workspace_1", recentDays(14, "Asia/Kolkata").map((day) => day.startsAt), "automation_1");
      expect(body.timeseries.days).toBe(7);
      expect(body.timeseries.sentPerDay).toHaveLength(7);
      expect(body.reached).toBe(8);
      expect(body.outcome).toEqual({ sent: 21, failed: 2, tooLate: 3, notNeeded: 1 });
      expect(body.journey).toEqual(journey);
      expect(body.clicks).toBe(4);
      expect(body.mediaPerformance.map((row: { mediaId: string }) => row.mediaId)).toEqual(["big", "small"]);
      expect(body.previous).toEqual({ sent: 7, reached: 5, failed: 3, clicks: 2, captured: 0, journey: journeyBefore });
      // A campaign never asks for an email, so the capture queries are skipped.
      expect(body.capture).toBeNull();
      expect(mocks.countEmailCaptureFunnel).not.toHaveBeenCalled();
      // Workspace-wide contact totals and plan usage are not this view's business.
      expect(body.capturedEmails).toBeUndefined();
      expect(mocks.countCapturedContacts).not.toHaveBeenCalled();
      expect(mocks.getWorkspaceUsage).not.toHaveBeenCalled();
    });

    it("reads zero outcomes for an automation that sent nothing", async () => {
      const body = await (await GET(new Request("http://localhost/api/insights?include=automation&automationId=automation_1&days=30"))).json();
      expect(body.timeseries.days).toBe(30);
      expect(body.outcome).toEqual({ sent: 0, failed: 0, tooLate: 0, notNeeded: 0 });
      expect(body.previous.failed).toBe(0);
      expect(mocks.countParticipantFunnel).toHaveBeenCalledWith("workspace_1", "automation_1", sinceFor(30));
    });

    it("counts an email-capture automation's people messaged, asked and captured in the window", async () => {
      mocks.getAutomation.mockResolvedValue({
        id: "automation_1",
        definition: { version: 1, trigger: { type: "keyword" }, emailCapture: { promptText: "Email?", confirmationText: "Thanks" } },
      });
      mocks.countEmailCaptureFunnel.mockImplementation(async (_workspace: string, _automation: string, since: string) => since === sinceFor(14)
        ? { asked: 30, captured: 12 }
        : { asked: 52, captured: 20 });
      mocks.countReplies.mockImplementation(async (workspace: string, dayStarts: string[]) => ({ ...await noReplies(workspace, dayStarts), recent: { sent: 90, people: 40 } }));

      const body = await (await GET(new Request("http://localhost/api/insights?include=automation&automationId=automation_1&days=14"))).json();

      expect(mocks.countEmailCaptureFunnel).toHaveBeenCalledWith("workspace_1", "automation_1", sinceFor(14));
      expect(mocks.countEmailCaptureFunnel).toHaveBeenCalledWith("workspace_1", "automation_1", sinceFor(28));
      expect(body.capture).toEqual({ messaged: 40, asked: 30, captured: 12 });
      expect(body.previous.captured).toBe(8);
    });

    it("skips the capture queries for a comment-triggered classic automation", async () => {
      mocks.getAutomation.mockResolvedValue({
        id: "automation_1",
        definition: { version: 1, trigger: { type: "comment" }, emailCapture: { promptText: "Email?", confirmationText: "Thanks" } },
      });
      const body = await (await GET(new Request("http://localhost/api/insights?include=automation&automationId=automation_1&days=7"))).json();
      expect(body.capture).toBeNull();
      expect(mocks.countEmailCaptureFunnel).not.toHaveBeenCalled();
    });
  });

  describe("shared results", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("serves an identical request from the cache for 30 seconds", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-16T10:00:00.000Z"));
      mocks.countCapturedContacts.mockResolvedValueOnce(11).mockResolvedValue(12);

      const first = await (await GET(new Request("http://localhost/api/insights?include=overview&days=7"))).json();
      vi.setSystemTime(new Date("2026-10-16T10:00:29.000Z"));
      const second = await (await GET(new Request("http://localhost/api/insights?include=overview&days=7"))).json();

      expect(second).toEqual(first);
      expect(second.capturedEmails).toBe(11);
      expect(mocks.countCapturedContacts).toHaveBeenCalledTimes(1);
      expect(mocks.countReplies).toHaveBeenCalledTimes(1);

      // Another window, view or workspace is its own entry.
      await GET(new Request("http://localhost/api/insights?include=overview&days=30"));
      expect(mocks.countCapturedContacts).toHaveBeenCalledTimes(2);
      mocks.getValidatedSession.mockResolvedValue({ workspaceId: "workspace_2", userId: "user_2" });
      await GET(new Request("http://localhost/api/insights?include=overview&days=7"));
      expect(mocks.countCapturedContacts).toHaveBeenCalledTimes(3);
      mocks.getValidatedSession.mockResolvedValue({ workspaceId: "workspace_1", userId: "user_1" });

      vi.setSystemTime(new Date("2026-10-16T10:00:31.000Z"));
      const later = await (await GET(new Request("http://localhost/api/insights?include=overview&days=7"))).json();
      expect(later.capturedEmails).toBe(12);
      expect(mocks.countCapturedContacts).toHaveBeenCalledTimes(4);
    });

    it("lets concurrent identical requests share one load", async () => {
      let finish: (value: number) => void = () => undefined;
      mocks.countCapturedContacts.mockReturnValue(new Promise<number>((resolve) => { finish = resolve; }));

      const pending = [
        GET(new Request("http://localhost/api/insights?include=overview")),
        GET(new Request("http://localhost/api/insights?include=overview")),
      ];
      await vi.waitFor(() => expect(mocks.countCapturedContacts).toHaveBeenCalledTimes(1));
      finish(5);
      const bodies = await Promise.all(pending.map(async (response) => (await response).json()));

      expect(bodies.map((body) => body.capturedEmails)).toEqual([5, 5]);
      expect(mocks.countCapturedContacts).toHaveBeenCalledTimes(1);
      expect(mocks.countSuppressedContacts).toHaveBeenCalledTimes(1);
    });

    it("does not keep a failed load", async () => {
      mocks.countSuppressedContacts.mockRejectedValueOnce(new Error("pool timeout"));

      await expect(GET(new Request("http://localhost/api/insights?include=overview"))).rejects.toThrow("pool timeout");
      const retry = await GET(new Request("http://localhost/api/insights?include=overview"));

      expect(retry.status).toBe(200);
      expect(mocks.countSuppressedContacts).toHaveBeenCalledTimes(2);
    });

    it("still checks the automation belongs to the workspace on a cached view", async () => {
      await GET(new Request("http://localhost/api/insights?include=automation&automationId=automation_1&days=7"));
      mocks.getAutomation.mockResolvedValue(null);
      const response = await GET(new Request("http://localhost/api/insights?include=automation&automationId=automation_1&days=7"));
      expect(response.status).toBe(404);
    });
  });

  it("keeps at most 6 queries in flight for the full view", async () => {
    let inFlight = 0;
    let peak = 0;
    const slow = <T,>(value: T) => async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return value;
    };
    mocks.countParticipantsByState.mockImplementation(slow({}));
    mocks.countParticipantFunnel.mockImplementation(slow(nobody));
    mocks.countReplies.mockImplementation(slow({ days: Array.from({ length: 28 }, () => none), recent: none, before: none }));
    mocks.countParticipantsByMedia.mockImplementation(slow([]));
    mocks.countReplyOutcomes.mockImplementation(slow([]));
    mocks.countCapturedContacts.mockImplementation(slow(3));
    mocks.countSuppressedContacts.mockImplementation(slow(1));
    mocks.getWorkspaceUsage.mockImplementation(slow({ deliveriesReserved: 9, broadcastsCreated: 0 }));
    mocks.getMonthlyDeliveryLimit.mockImplementation(slow(100));

    const body = await (await GET(new Request("http://localhost/api/insights"))).json();

    expect(peak).toBe(6);
    expect(body).toMatchObject({ capturedEmails: 3, optedOut: 1, usage: { deliveriesThisMonth: 9, monthlyDeliveryLimit: 100 } });
  });

  it("include=automation counts send outcomes for that automation only", async () => {
    await GET(new Request("http://localhost/api/insights?include=automation&automationId=automation_1&days=7"));
    expect(mocks.countReplyOutcomes).toHaveBeenCalledTimes(2);
    for (const call of mocks.countReplyOutcomes.mock.calls) {
      expect(call[2]).toBe("automation_1");
    }
  });

  it("returns 404 before analytics queries for a foreign automation", async () => {
    mocks.getAutomation.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost/api/insights?automationId=foreign"));
    expect(response.status).toBe(404);
    expect(mocks.countParticipantsByState).not.toHaveBeenCalled();
  });
});
