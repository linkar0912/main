// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinitionV1 } from "@/src/lib/automation/types";

const identity = { email: "" };
vi.mock("../app-shell", () => ({
  useAccountIdentity: () => ({ plan: "growth", role: "OWNER", supportEmail: "", emailReady: true, mode: "configured", onboarding: null, limits: null, ...identity }),
}));

const { AutomationBuilder } = await import("../automation-builder");

const guide = (replyTo?: string): FlowDefinitionV1 => ({
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["guide"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Happy to share it." }],
  emailCapture: {
    promptText: "What is your email?",
    confirmationText: "Check your inbox.",
    delivery: { subject: "Your guide", message: "Here it is.", ...(replyTo ? { replyTo } : {}) },
  },
});

const writes: { definition: FlowDefinitionV1 }[] = [];
const savedAddress = () => writes.at(-1)!.definition.emailCapture!.delivery!.replyTo;
const field = () => screen.getByLabelText(/send their answers to/i) as HTMLInputElement;
const unsaved = () => screen.queryByText("Unsaved changes") !== null;

function goOn() {
  for (let i = 0; i < 6 && screen.queryByRole("button", { name: /^next$/i }); i += 1) {
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
  }
}

function saveDraft() {
  goOn();
  fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
}

beforeEach(() => {
  identity.email = "";
  writes.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH" || init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ data: { id: "automation_1" } });
    }
    if (String(input).includes("/api/meta/connection")) {
      return Response.json({ data: [{ id: "conn_1", igUserId: "1784", username: "brand", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }] });
    }
    return Response.json({ data: [] });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("where the answers to an automation's email go", () => {
  it("suggests the address of whoever makes the automation, which can be changed", async () => {
    const view = render(<AutomationBuilder initialName="Guide" initialDefinition={guide()} />);
    // The address is known a moment after the page opens. That is not an edit.
    identity.email = "owner@acme.test";
    view.rerender(<AutomationBuilder initialName="Guide" initialDefinition={guide()} />);
    expect(field().value).toBe("owner@acme.test");
    expect(unsaved()).toBe(false);

    saveDraft();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(savedAddress()).toBe("owner@acme.test");
    await waitFor(() => expect(screen.getByText("All changes saved")).toBeTruthy());

    fireEvent.change(field(), { target: { value: "hello@acme.test" } });
    expect(unsaved()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(savedAddress()).toBe("hello@acme.test");
  });

  it("can be left empty", async () => {
    identity.email = "owner@acme.test";
    render(<AutomationBuilder initialName="Guide" initialDefinition={guide()} />);
    fireEvent.change(field(), { target: { value: "" } });
    expect(field().value).toBe("");
    saveDraft();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(savedAddress()).toBeUndefined();
  });

  it("shows what a saved automation does, without putting an address in", async () => {
    identity.email = "owner@acme.test";
    render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={guide()} />);
    expect(field().value).toBe("");
    cleanup();

    render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={guide("hello@acme.test")} />);
    expect(field().value).toBe("hello@acme.test");
  });

  it("suggests the address in a saved automation once the email is switched on", () => {
    identity.email = "owner@acme.test";
    const { emailCapture, ...rest } = guide();
    render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={{ ...rest, emailCapture: { ...emailCapture!, delivery: undefined } }} />);
    fireEvent.click(screen.getByLabelText("Send an email as soon as they share their address"));
    expect(field().value).toBe("owner@acme.test");
  });

  it("keeps showing no address when it was saved before the address was known", async () => {
    const view = render(<AutomationBuilder initialName="Guide" initialDefinition={guide()} />);
    saveDraft();
    await waitFor(() => expect(screen.getByText("All changes saved")).toBeTruthy());
    expect(savedAddress()).toBeUndefined();

    identity.email = "owner@acme.test";
    view.rerender(<AutomationBuilder initialName="Guide" initialDefinition={guide()} />);
    expect(field().value).toBe("");
    expect(unsaved()).toBe(false);
  });

  it("asks for a full address before going on", () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={guide("hello@acme")} />);
    goOn();
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Enter a full email address, such as hello@your-site.com.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save draft/i })).toBeNull();

    fireEvent.change(field(), { target: { value: "hello@acme.test" } });
    goOn();
    expect(screen.getByRole("button", { name: /save draft/i })).toBeTruthy();
  });

  it("says whose address the email comes from", () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Guide" initialDefinition={guide()} />);
    expect(screen.queryByText(/support address/i)).toBeNull();
    expect(screen.getByText("It comes from Linkar’s email address.")).toBeTruthy();
  });
});
