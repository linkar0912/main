// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AutomationSummary } from "./automation-summary";
import type { AutomationRecord } from "@/src/lib/repository";

afterEach(cleanup);

function offer(delayMinutes: number): AutomationRecord {
  return {
    id: "automation_1",
    workspaceId: "workspace_1",
    provider: "INSTAGRAM",
    name: "Offer",
    status: "ACTIVE",
    version: 1,
    priority: 0,
    definition: {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["offer"] },
      conditions: [],
      actions: [{ type: "send_text", text: "20% off" }],
      followUps: [{ delayMinutes, text: "Still interested?" }],
    },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

describe("AutomationSummary reminders", () => {
  it("says when a saved reminder waits too long to reach anyone", () => {
    render(<AutomationSummary automation={offer(1_440)} />);
    expect(screen.getByText(/1 day later\. Nobody gets a reminder set to 24 hours or more/)).toBeTruthy();
  });

  it("only names the wait of a reminder that can arrive", () => {
    render(<AutomationSummary automation={offer(1_200)} />);
    expect(screen.getByText("Then 1 reminder message follows, 20 hours later.")).toBeTruthy();
  });
});
