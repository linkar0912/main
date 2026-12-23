// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinitionV1 } from "@/src/lib/automation/types";
import type { WorkspaceLimits } from "@/src/lib/entitlements/refusal";
import { planRows } from "@/src/test/plan-limits";

const identity: { emailReady: boolean | null; role: "OWNER" | "MEMBER"; limits: WorkspaceLimits | null } = { emailReady: null, role: "OWNER", limits: null };
vi.mock("next/navigation", () => ({ usePathname: () => "/help", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("../app-shell", () => ({
  useAccountIdentity: () => ({ email: "owner@acme.test", plan: "growth", supportEmail: "help@acme.test", mode: "configured", onboarding: null, ...identity }),
}));

const { AutomationBuilder } = await import("../automation-builder");
const { HelpScreen } = await import("../help-screen");

const sendsAGuide: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["guide"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Happy to share it." }],
  emailCapture: {
    promptText: "What is your email?",
    confirmationText: "Check your inbox.",
    delivery: { subject: "Your guide", message: "Here it is." },
  },
};

const notes = () => screen.queryAllByText(/Linkar can’t send emails yet/);
const review = () => screen.getByTestId("review-summary").textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.assign(identity, { emailReady: null, role: "OWNER", limits: null });
});

describe("an email that an automation promises", () => {
  it("says that it cannot go out yet, beside the switch and in the review", () => {
    identity.emailReady = false;
    render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={sendsAGuide} />);

    expect(notes()).toHaveLength(2);
    expect(review()).not.toContain("straight away");

    // Once the email is off there is nothing left to warn about.
    fireEvent.click(screen.getByLabelText("Send an email as soon as they share their address"));
    expect(notes()).toHaveLength(0);
  });

  it.each([true, null])("promises it as before when emails go out, or while that is not known (%s)", (emailReady) => {
    identity.emailReady = emailReady;
    render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={sendsAGuide} />);

    expect(notes()).toHaveLength(0);
    expect(review()).toContain("It emails them “Your guide” straight away.");
  });

  it("mentions the CSV export only to those who have it", () => {
    const hint = () => screen.getByText(/^Emails are saved to Contacts\./).textContent;
    const show = () => render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={sendsAGuide} />);

    identity.limits = planRows.growth;
    show();
    expect(hint()).toContain("export them as a CSV");
    cleanup();

    identity.role = "MEMBER";
    show();
    expect(hint()).toBe("Emails are saved to Contacts.");
    cleanup();

    Object.assign(identity, { role: "OWNER", limits: planRows.free });
    show();
    expect(hint()).toBe("Emails are saved to Contacts.");
  });

  it("is answered the same way in Help", () => {
    for (const emailReady of [false, true]) {
      identity.emailReady = emailReady;
      render(<HelpScreen />);
      fireEvent.click(screen.getByText("Can Linkar email the deliverable itself?"));
      expect(notes()).toHaveLength(emailReady ? 0 : 1);
      cleanup();
    }
  });
});
