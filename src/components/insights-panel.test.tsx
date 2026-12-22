// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InsightsPanel } from "./insights-panel";

describe("InsightsPanel", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("scopes insights and CSV export to the selected automation", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      usage: { deliveriesThisMonth: 3, monthlyDeliveryLimit: 100 },
      mediaPerformance: [],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    render(<InsightsPanel automationId="automation_1" />);

    await screen.findByLabelText("Campaign export");
    expect(screen.getByText("3 of 100 messages used this month.")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Messages sent this month" }).getAttribute("aria-valuemax")).toBe("100");
    expect(fetchMock).toHaveBeenCalledWith("/api/insights?automationId=automation_1&include=usage", expect.anything());
    expect(screen.getByRole("link", { name: /export csv/i }).getAttribute("href"))
      .toBe("/api/insights/export?automationId=automation_1");
  });

  it("compares the versions of both messages, each by what it is for", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("ab-tests") ? {
      data: [
        { variant: "A", participants: 200, delivered: 50, clicked: 20 },
        { variant: "B", participants: 200, delivered: 80, clicked: 30 },
      ],
      delivery: [
        { variant: "A", participants: 60, delivered: 60, clicked: 30 },
        { variant: "B", participants: 70, delivered: 70, clicked: 20 },
      ],
    } : { mediaPerformance: [] }), { status: 200 })));

    render(<InsightsPanel automationId="automation_1" />);

    const opening = await screen.findByLabelText("A/B test results");
    expect(opening.textContent).toContain("200 reached · 80 delivered (40%) · 30 clicks");
    expect(within(opening).getByText("Best so far").closest("li")?.textContent).toContain("Variant B");
    const link = screen.getByLabelText("A/B test: link message results");
    expect(link.textContent).toContain("60 got it · 30 clicks (50%)");
    expect(within(link).getByText("Best so far").closest("li")?.textContent).toContain("Variant A");
  });

  it("shows no comparison for a message with one version, and no winner before there is one", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("ab-tests") ? {
      data: [{ variant: "A", participants: 9, delivered: 9, clicked: 1 }],
      delivery: [
        { variant: "A", participants: 4, delivered: 4, clicked: 0 },
        { variant: "B", participants: 5, delivered: 5, clicked: 0 },
      ],
    } : { mediaPerformance: [] }), { status: 200 })));

    render(<InsightsPanel automationId="automation_1" />);

    expect((await screen.findByLabelText("A/B test: link message results")).textContent).not.toContain("Best so far");
    expect(screen.queryByLabelText("A/B test results")).toBeNull();
  });

  it("does not render the dashboard-style chart or per-post table", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      timeseries: { days: 14, participantsPerDay: [], sentPerDay: [] },
      mediaPerformance: [{ mediaId: "media_1", matched: 2, delivered: 2, clicked: 1 }],
    }), { status: 200 })));

    render(<InsightsPanel automationId="automation_1" />);

    await screen.findByLabelText("Campaign export");
    expect(screen.queryByText(/Participants & deliveries/i)).toBeNull();
    expect(screen.queryByLabelText("Last 14 days")).toBeNull();
    expect(screen.queryByLabelText("Top posts")).toBeNull();
    expect(screen.queryByText("media_1")).toBeNull();
  });
});
