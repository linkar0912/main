// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import { AutomationBuilder } from "../automation-builder";

const classic: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["price"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Here you go" }],
};

const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
  publicReplies: [],
  openingMessage: { text: "Tap below", optInButtonLabel: "Get it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
  delivery: { text: "Here", url: "https://shop.test/list" },
};

let writes: Record<string, unknown>[];

beforeEach(() => {
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method) {
      writes.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ data: { id: "auto_1" } }), { status: 201 });
    }
    if (String(input).includes("/api/meta/connection")) return new Response(JSON.stringify({ data: [{ id: "c", igUserId: "ig_1", username: "shop", status: "CONNECTED", connectedAt: "" }] }));
    return new Response(JSON.stringify({ data: [] }));
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const openStep = (name: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Step \\d: ${name}$`) }));
const onScreen = (element: HTMLElement) => element.closest(".wizard-step")?.classList.contains("is-hidden") === false;

describe.each([["classic", classic], ["campaign", campaign]] as const)("numbers in the %s builder", (_name, definition) => {
  it.each(["5000", "0", "-3", "2.5"])("stops a daily limit of %s on its own step, with a sentence beside the field", (value) => {
    render(<AutomationBuilder initialDefinition={definition} initialName="Price list" />);
    openStep("Limits");
    fireEvent.change(screen.getByLabelText("Daily limit"), { target: { value } });
    openStep("Review");

    const field = screen.getByLabelText("Daily limit");
    expect(onScreen(field)).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("Enter a whole number from 1 to 1,000");
    expect(writes).toEqual([]);

    fireEvent.change(field, { target: { value: "200" } });
    openStep("Review");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save and turn on" })).toBeTruthy();
  });

  it("stops something that isn’t a number instead of saving it as “no limit”", () => {
    render(<AutomationBuilder initialDefinition={definition} initialName="Price list" />);
    openStep("Limits");
    // What a browser reports for "5,000" typed into a number field: empty, but not valid.
    Object.defineProperty(screen.getByLabelText("Daily limit"), "validity", { value: { badInput: true } });
    openStep("Review");

    expect(screen.getByRole("alert").textContent).toContain("without a comma");
  });

  it("opens the folded section again when the priority in it is out of range", () => {
    render(<AutomationBuilder initialDefinition={definition} initialName="Price list" />);
    openStep("Limits");
    const priority = screen.getByLabelText("Priority");
    const section = priority.closest("details")!;
    expect(section.open).toBe(false);
    fireEvent.change(priority, { target: { value: "500" } });
    openStep("Review");

    expect(section.open).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from -100 to 100.");
    expect(document.activeElement).toBe(priority);
  });
});

describe("saving with a number out of range", () => {
  it("stops a reminder delay above 7 days instead of quietly shortening it", async () => {
    render(<AutomationBuilder initialDefinition={{ ...classic, followUps: [{ delayMinutes: 60, text: "Still interested?" }] }} initialName="Price list" />);
    openStep("What it sends");
    fireEvent.change(screen.getByLabelText("Wait before sending (minutes)"), { target: { value: "20000" } });
    openStep("Review");
    expect(screen.getByRole("alert").textContent).toContain("Enter a whole number of minutes from 1 to 10080");

    fireEvent.change(screen.getByLabelText("Wait before sending (minutes)"), { target: { value: "10080" } });
    openStep("Review");
    fireEvent.click(screen.getByRole("button", { name: "Save and turn on" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ definition: { followUps: [{ delayMinutes: 10_080 }] } });
  });

  it("never leaves the browser to block the form without a word", async () => {
    const { container } = render(<AutomationBuilder initialDefinition={classic} initialName="Price list" />);
    openStep("Review");
    expect(container.querySelector("form")?.noValidate).toBe(true);

    // Even if a value changed behind the last step's back, the press says so.
    fireEvent.change(screen.getByLabelText("Daily limit"), { target: { value: "5000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and turn on" }));
    expect(onScreen(screen.getByLabelText("Daily limit"))).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Enter a whole number from 1 to 1,000");
    expect(writes).toEqual([]);
  });
});
