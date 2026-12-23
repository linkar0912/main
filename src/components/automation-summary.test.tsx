// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutomationSummary } from "./automation-summary";
import type { AutomationRecord } from "@/src/lib/repository";
import type { FlowDefinitionV1 } from "@/src/lib/automation/types";

const mocks = vi.hoisted(() => ({ emailReady: null as boolean | null }));
vi.mock("./app-shell", () => ({ useAccountIdentity: () => ({ emailReady: mocks.emailReady }) }));

afterEach(() => {
  cleanup();
  mocks.emailReady = null;
});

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

describe("AutomationSummary and the email with the link", () => {
  const guide = (): AutomationRecord => {
    const automation = offer(60);
    const definition = automation.definition as FlowDefinitionV1;
    return { ...automation, definition: { ...definition, emailCapture: {
      promptText: "Your email?", confirmationText: "Thanks!", retryText: "Try again", delivery: { subject: "Your guide", message: "Here it is" },
    } } };
  };

  it.each([[true, true], [false, false]])("says that it goes out only when the server can send emails: %s", (emailReady, promised) => {
    mocks.emailReady = emailReady;
    const { container } = render(<AutomationSummary automation={guide()} />);
    expect(container.textContent).toContain("Then it asks for their email and saves it to Contacts.");
    expect(container.textContent?.includes("It emails them “Your guide” straight away.")).toBe(promised);
    expect(screen.queryByRole("note") === null).toBe(promised);
  });
});
