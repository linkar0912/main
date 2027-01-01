// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutomationActivity } from "./automation-activity";
import type { ParticipantActivitySummary, ParticipantFunnelSummary } from "./automation-activity";

function stubFetch(data: ParticipantActivitySummary[], summary?: ParticipantFunnelSummary) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ data, summary }) }) as unknown as Response),
  );
}

function participant(overrides: Partial<ParticipantActivitySummary> = {}): ParticipantActivitySummary {
  return {
    id: "participant_1",
    instagramUsername: "maya.creates",
    sourceMediaSnapshot: {
      id: "media_1",
      caption: "Giveaway Reel",
      mediaType: "VIDEO",
      mediaProductType: "REELS",
      permalink: "https://www.instagram.com/reel/media_1/",
      timestamp: "2026-08-20T08:00:00.000Z",
    },
    matchedKeyword: "drop",
    state: "FOLLOW_REQUIRED",
    followStatus: undefined,
    followCheckedAt: undefined,
    publicReplyStatus: "SENT",
    publicReplyError: undefined,
    openingStatus: "SENT",
    openingError: undefined,
    finalDeliveryStatus: "SKIPPED",
    finalDeliveryError: undefined,
    finalDeliveredAt: undefined,
    variantLabel: undefined,
    createdAt: "2026-08-20T08:00:00.000Z",
    ...overrides,
  };
}

describe("AutomationActivity", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows an empty state when nobody has matched the trigger yet", async () => {
    stubFetch([]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText(/no activity yet/i)).toBeTruthy();
  });

  it("renders the funnel summary with counts and conversion rates", async () => {
    stubFetch(
      [participant({ state: "LINK_SENT", followStatus: true, finalDeliveryStatus: "SENT" })],
      { comments: 15, commented: 12, openingSent: 9, optedIn: 6, followed: 4, linkSent: 3, clicked: 2 },
    );
    render(<AutomationActivity automationId="automation_1" />);

    const funnel = await screen.findByLabelText("Campaign funnel");
    expect(funnel.textContent).toContain("12");
    expect(funnel.textContent).toContain("Commented");
    expect(funnel.textContent).toContain("Got the DM");
    expect(funnel.textContent).toContain("75%");
    expect(funnel.textContent).toContain("Got the link");
    expect(funnel.textContent).toContain("3");
  });

  it("shows the campaign's numbers, in people, in the same figure style as Home", async () => {
    stubFetch(
      [participant({ state: "LINK_SENT", followStatus: true, finalDeliveryStatus: "SENT", deliveryClickedAt: "2026-08-20T09:00:00.000Z" })],
      { comments: 15, commented: 12, openingSent: 9, optedIn: 6, followed: 4, linkSent: 3, clicked: 2 },
    );
    render(<AutomationActivity automationId="automation_1" />);

    const summary = await screen.findByRole("list", { name: "Campaign summary" });
    // People's records are kept for 90 days, so that is what these cover.
    expect(screen.getByRole("heading", { name: "Last 90 days" })).toBeTruthy();
    expect(screen.queryByText(/all time/i)).toBeNull();
    const labels = Array.from(summary.querySelectorAll(".perf-figure-label")).map((label) => label.textContent);
    expect(labels).toEqual(["Commented", "Links delivered", "Link clicks", "Needs attention"]);
    const clicks = Array.from(summary.querySelectorAll("[role=listitem]")).find((item) => item.textContent?.includes("Link clicks"))!;
    await waitFor(() => expect(clicks.textContent).toContain("67%"));
    expect(clicks.textContent).toContain("2 of 3 people opened their link");
    expect(summary.textContent).toContain("25% of commenters");
    expect(screen.getByText("Latest 1 of 15 comments. Export CSV for the full history.")).toBeTruthy();
  });

  it("still shows that someone tapped the button once their 24 hours are over", async () => {
    stubFetch([participant({ state: "EXPIRED", followStatus: false, optedIn: true })]);
    render(<AutomationActivity automationId="automation_1" />);

    const journey = await screen.findByLabelText("Participant journey");
    expect(Array.from(journey.querySelectorAll("li")).map((step) => step.className)).toEqual(["is-done", "is-done", "is-done", "is-expired", "is-upcoming"]);
    expect(journey.parentElement?.textContent).toContain("Stopped at Follow");
  });

  it("does not render a funnel summary when the server does not return one", async () => {
    stubFetch([participant({ state: "FOLLOW_REQUIRED" })]);
    render(<AutomationActivity automationId="automation_1" />);

    await screen.findByText(/needs to follow/i);
    expect(screen.queryByLabelText("Campaign funnel")).toBeNull();
  });

  it("renders journey steps and diagnostics for a participant who still needs to follow", async () => {
    stubFetch([
      participant({ state: "FOLLOW_REQUIRED", followStatus: false, followCheckedAt: "2026-08-21T09:00:00.000Z" }),
    ]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText(/needs to follow/i)).toBeTruthy();
    expect(screen.getByText(/not following yet/i)).toBeTruthy();
    const journey = screen.getByLabelText("Participant journey");
    expect(journey.textContent).toContain("Opt-in");
    expect(journey.textContent).toContain("Link");
    const link = screen.getByRole("link", { name: /view on instagram/i }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://www.instagram.com/reel/media_1/");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
  });

  it("identifies campaign participants by their Instagram handle instead of a numbered placeholder", async () => {
    stubFetch([participant({ instagramUsername: "maya.creates" })]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("@maya.creates")).toBeTruthy();
    expect(screen.queryByText(/person 1/i)).toBeNull();
  });

  it("uses a neutral Instagram label when an older activity has no recorded handle", async () => {
    stubFetch([participant({ instagramUsername: undefined })]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Instagram user")).toBeTruthy();
    expect(screen.queryByText(/person 1/i)).toBeNull();
  });

  it("renders a delivered participant with a completed journey", async () => {
    stubFetch([
      participant({
        state: "LINK_SENT",
        followStatus: true,
        followCheckedAt: "2026-08-21T09:05:00.000Z",
        finalDeliveryStatus: "SENT",
        finalDeliveredAt: "2026-08-21T09:06:00.000Z",
      }),
    ]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText(/got the link/i)).toBeTruthy();
    expect(screen.getByText(/following · checked/i)).toBeTruthy();
    const deliveredRow = screen.getByText(/view on instagram/i).closest("article");
    expect(deliveredRow?.textContent).toContain("Delivered");
  });

  it("renders an expired participant with the expiry diagnostic", async () => {
    stubFetch([
      participant({
        state: "EXPIRED",
        finalDeliveryStatus: "SKIPPED",
        finalDeliveryError: "Messaging window expired",
      }),
    ]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Expired")).toBeTruthy();
    expect(screen.getByText(/messaging window expired/i)).toBeTruthy();
  });

  it("renders a failed participant with the failure diagnostic", async () => {
    stubFetch([
      participant({
        state: "FAILED",
        publicReplyStatus: "FAILED",
        publicReplyError: "Meta rate limit",
      }),
    ]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Failed")).toBeTruthy();
    expect(screen.getByText(/meta rate limit/i)).toBeTruthy();
  });

  it.each([
    ["sent", "Sent. They have the link now.", "form-success"],
    ["failed", "It didn't go out: Monthly delivery limit reached.", "form-error"],
    ["refused", "Instagram may have delivered this message already, so Linkar won't send it twice.", "form-error"],
  ])("says in the person's row what became of a retry (%s)", async (outcome, message, className) => {
    const failed = participant({ id: "failed", state: "FAILED", finalDeliveryStatus: "FAILED" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
      ok: true,
      json: async () => ({ data: url.endsWith("/retry") ? { outcome, message } : [failed, participant({ id: "other" })] }),
    }) as unknown as Response));
    render(<AutomationActivity automationId="automation_1" />);

    fireEvent.click(await screen.findByRole("button", { name: "Retry delivery" }));
    const note = await screen.findByRole("status");
    expect(note.textContent).toBe(message);
    expect(note.className).toContain(className);
    expect(note.closest("article")).toBe(screen.getByRole("button", { name: "Retry delivery" }).closest("article"));
  });

  it("shows a follow check that failed as the reason", async () => {
    stubFetch([participant({ state: "FAILED", followCheckFailed: true })]);
    render(<AutomationActivity automationId="automation_1" />);
    expect(await screen.findByText("Instagram didn't say whether they follow you")).toBeTruthy();
  });

  it("filters the feed with status chips, search, and refresh", async () => {
    stubFetch([
      participant({ state: "LINK_SENT", followStatus: true, finalDeliveryStatus: "SENT" }),
      participant({
        id: "participant_2",
        state: "FAILED",
        publicReplyStatus: "FAILED",
        publicReplyError: "Meta rate limit",
        sourceMediaSnapshot: {
          id: "media_2",
          caption: "Broken launch teaser",
          mediaType: "VIDEO",
          mediaProductType: "REELS",
          permalink: "https://www.instagram.com/reel/media_2/",
          timestamp: "2026-08-20T10:00:00.000Z",
        },
      }),
    ]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Giveaway Reel")).toBeTruthy();
    expect(screen.getByText("Broken launch teaser")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /needs attention/i }));
    expect(screen.queryByText("Giveaway Reel")).toBeNull();
    expect(screen.getByText("Broken launch teaser")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^all\s?\d/i }));
    fireEvent.change(screen.getByLabelText("Search participants"), { target: { value: "giveaway" } });
    expect(screen.getByText("Giveaway Reel")).toBeTruthy();
    expect(screen.queryByText("Broken launch teaser")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /refresh activity/i }));
    expect(await screen.findByText("Giveaway Reel")).toBeTruthy();
    expect(screen.getByText(/showing 1 of 2 participants/i)).toBeTruthy();
  });

  it("never renders the media CDN url or thumbnail url, only the permalink", async () => {
    stubFetch([participant({ state: "FOLLOW_REQUIRED" })]);
    const { container } = render(<AutomationActivity automationId="automation_1" />);

    await screen.findByText(/needs to follow/i);
    expect(container.innerHTML).not.toContain("cdn.example");
    expect(container.querySelectorAll("img").length).toBe(0);
  });

  it("renders compact, useful Facebook Page reply activity", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/activity")) {
        return {
          ok: true,
          json: async () => ({
            channel: { provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page" },
            data: [{
              id: "execution_1",
              provider: "FACEBOOK",
              surface: "COMMENT",
              connectionName: "Acme Page",
              eventType: "comment.created",
              result: "SENT",
              authorName: "Taylor Morgan",
              commentPreview: "Please send me the details",
              replyPreview: "Thanks for commenting!",
              createdAt: "2026-09-01T01:00:00.000Z",
            }],
          }),
        } as Response;
      }
      return { ok: true, json: async () => ({ data: { id: "automation_1", name: "Page replies", status: "ACTIVE" } }) } as Response;
    }));

    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Taylor Morgan")).toBeTruthy();
    expect(screen.getByText("Please send me the details")).toBeTruthy();
    expect(screen.getByText("Thanks for commenting!")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Replies on Acme Page" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^all\s?1$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^sent\s?1$/i })).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText(/do not open a Messenger conversation/i)).toBeTruthy();
    expect(document.body.textContent).not.toContain("token");
  });

  it("labels states and media in plain words, never raw enums", async () => {
    stubFetch([participant({ state: "OPENING_SENT" })]);
    const { container } = render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Got the DM")).toBeTruthy();
    expect(screen.getByText("Reel", { selector: ".media-type-label" })).toBeTruthy();
    expect(container.textContent).not.toMatch(/REELS|OPENING_SENT|opening sent/);
  });

  it("explains why a Facebook reply was skipped or failed in plain words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        channel: { provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page" },
        data: [
          { id: "e1", provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page", eventType: "comment.created", result: "SKIPPED", safeErrorCode: "replyOncePerUser is set and this sender already received a reply", createdAt: "2026-09-01T01:00:00.000Z" },
          { id: "e2", provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page", eventType: "comment.created", result: "FAILED", safeErrorCode: "facebook_api_error", createdAt: "2026-09-01T01:00:00.000Z" },
        ],
      }),
    }) as unknown as Response));
    const { container } = render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Already replied to this person once.")).toBeTruthy();
    expect(screen.getByText("Facebook didn't accept the reply.")).toBeTruthy();
    expect(container.textContent).not.toMatch(/replyOncePerUser|facebook_api_error|facebook api error/i);
  });

  it("explains public replies skipped on a busy Page as deliberate skips, not failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        channel: { provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page" },
        data: [
          { id: "e1", provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page", eventType: "comment.created", result: "SKIPPED", safeErrorCode: "public_reply_hourly_limit", createdAt: "2026-09-01T01:00:00.000Z" },
          { id: "e2", provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page", eventType: "comment.created", result: "SKIPPED", safeErrorCode: "public_reply_tapered", createdAt: "2026-09-01T01:00:00.000Z" },
        ],
      }),
    }) as unknown as Response));
    const { container } = render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText(
      "Hourly limit for public replies reached. No more are posted this hour, to keep the account safe.",
    )).toBeTruthy();
    expect(screen.getByText("Busy hour. Fewer comments get a public reply as volume rises, to keep the account safe.")).toBeTruthy();
    expect(container.textContent).not.toContain("The reply couldn't be posted.");
    expect(container.textContent).not.toMatch(/public_reply_|\u2014/);
  });

  it("says plainly when Facebook has limited the Page, instead of a generic failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        channel: { provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page" },
        data: [
          { id: "e1", provider: "FACEBOOK", surface: "COMMENT", connectionName: "Acme Page", eventType: "comment.created", result: "SKIPPED", safeErrorCode: "page_limited", createdAt: "2026-09-01T01:00:00.000Z" },
        ],
      }),
    }) as unknown as Response));
    const { container } = render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Facebook has limited this Page, so Linkar paused its replies for a while.")).toBeTruthy();
    expect(container.textContent).not.toContain("The reply couldn't be posted.");
    expect(container.textContent).not.toMatch(/page_limited|\u2014/);
  });

  it("names the stage a participant is currently sitting at", async () => {
    // Five bare dots gave no clue which stage stalled; the caption says it.
    stubFetch([participant({ state: "FOLLOW_REQUIRED", followStatus: false })]);
    render(<AutomationActivity automationId="automation_1" />);

    const journey = await screen.findByLabelText("Participant journey");
    expect(journey.textContent).toContain("Follow");
    expect(screen.getByText("Follow", { selector: ".journey-caption" })).toBeTruthy();
  });

  it("says a completed journey is complete rather than naming a stage", async () => {
    stubFetch([participant({
      state: "LINK_SENT",
      followStatus: true,
      finalDeliveryStatus: "SENT",
      finalDeliveredAt: "2026-08-20T09:00:00.000Z",
    })]);
    render(<AutomationActivity automationId="automation_1" />);

    expect(await screen.findByText("Complete", { selector: ".journey-caption" })).toBeTruthy();
  });

  it("keeps the state badge and its delivery line in one status cell", async () => {
    // These were two adjacent grid columns saying overlapping things, which is
    // what left the wide dead gap between them.
    stubFetch([participant({
      state: "LINK_SENT",
      followStatus: true,
      finalDeliveryStatus: "SENT",
      finalDeliveredAt: "2026-08-20T09:00:00.000Z",
    })]);
    const { container } = render(<AutomationActivity automationId="automation_1" />);

    await screen.findByText(/got the link/i);
    const status = container.querySelector(".row-status");
    expect(status).toBeTruthy();
    // participantStateLabel lowercases; the capitals are CSS text-transform.
    expect(status?.textContent).toMatch(/got the link/i);
    expect(status?.textContent).toMatch(/delivered/i);
  });

  it("offers delivery details as a labelled disclosure, not a bare heading", async () => {
    stubFetch([participant()]);
    const { container } = render(<AutomationActivity automationId="automation_1" />);

    await screen.findByText(/needs to follow/i);
    const summary = container.querySelector("details.row-detail > summary");
    expect(summary).toBeTruthy();
    expect(summary?.textContent).toContain("Delivery details");
    // A chevron the reader can see, so the strip reads as expandable.
    expect(summary?.querySelector(".row-detail-chevron")).toBeTruthy();
  });
});
