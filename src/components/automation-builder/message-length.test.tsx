// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import { AutomationBuilder } from "../automation-builder";

const calls: Array<{ url: string; method: string }> = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    const data = String(input).includes("/api/meta/connection")
      ? [{ id: "conn_1", igUserId: "ig_1", username: "shop", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }]
      : init?.method ? { id: "automation_1" } : [];
    return { ok: true, status: 200, json: async () => ({ data }) } as Response;
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const next = () => fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
const openStep = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const describedBy = (field: HTMLElement) =>
  (field.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent).join(" ");

const classic = (actions: FlowDefinitionV1["actions"], rest: Partial<FlowDefinitionV1> = {}): FlowDefinitionV1 => ({
  version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions, ...rest,
});

const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: ["price"] },
  publicReplies: [],
  openingMessage: { text: "Tap below", optInButtonLabel: "Get it" },
  followGate: { required: true, notFollowingMessage: "Follow first", recheckButtonLabel: "Done" },
  delivery: { text: "Here it is", url: "https://example.com/a" },
};

describe("a text that gets too long while it is written", () => {
  it("counts down near the limit, then says how much has to go, and stops the step", () => {
    render(<AutomationBuilder initialDefinition={classic([{ type: "send_text", text: "Hi" }])} initialName="Prices" />);
    next();
    next();
    const message = screen.getByLabelText(/message text/i);
    expect(message.getAttribute("aria-invalid")).toBeNull();

    type(/message text/i, "a".repeat(950));
    expect(describedBy(message)).toContain("50 more characters fit.");
    expect(message.getAttribute("aria-invalid")).toBeNull();

    // Three bytes each: 340 of them are over, although 950 English letters fit.
    type(/message text/i, "न".repeat(340));
    expect(describedBy(message)).toContain("This message is too long for Instagram. Remove about 7 characters.");
    expect(message.getAttribute("aria-invalid")).toBe("true");

    next();
    expect(document.activeElement).toBe(message);
    // Said once, next to the message it is about.
    expect(screen.getAllByText(/too long for Instagram/)).toHaveLength(1);

    fireEvent.input(message, { target: { value: "न".repeat(330) } });
    expect(screen.queryByText(/too long for Instagram/)).toBeNull();
    next();
    expect(message.closest(".wizard-step")?.className).toContain("is-hidden");
  });

  it("allows less above a button, and 20 characters on it", () => {
    render(<AutomationBuilder initialName="Prices" initialDefinition={classic(
      [{ type: "send_button", text: "a".repeat(700), buttonLabel: "Download the complete guide", url: "https://example.com" }],
      { followUps: [{ delayMinutes: 60, text: "a".repeat(700) }] },
    )} />);
    openStep(/step 3/i);
    expect(describedBy(screen.getByLabelText(/message text/i))).toContain("Remove 60 characters.");
    expect(describedBy(screen.getByLabelText(/^button text/i))).toContain("Button text must be 20 characters or fewer.");
    // A reminder without a button has the longer limit, until it gets one.
    expect(describedBy(screen.getByLabelText(/reminder message/i))).not.toContain("too long");
    type(/reminder button text/i, "Open");
    type(/reminder button link/i, "https://example.com");
    expect(describedBy(screen.getByLabelText(/reminder message/i))).toContain("Remove 60 characters.");
  });

  it("does not count the public replies of a Facebook Page", () => {
    render(<AutomationBuilder initialName="Page" initialFacebookPageId="page_1" initialDefinition={{
      version: 1, trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "न".repeat(900) }],
    }} />);
    expect(screen.queryByText(/too long for Instagram/)).toBeNull();
  });

  it("says it on the field of a campaign, also for a saved one and for its other versions", () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Drop" initialDefinition={{
      ...campaign,
      openingMessage: { text: "a".repeat(650), textVariants: ["Short", "b".repeat(660)], optInButtonLabel: "Get it" },
      delivery: { text: "a".repeat(680), url: "https://example.com/a", buttonLabel: "Download the complete guide" },
    }} />);
    openStep(/step 3/i);
    const opening = screen.getByLabelText(/^first message$/i);
    expect(describedBy(opening)).toContain("Remove 10 characters.");
    next();
    expect(document.activeElement).toBe(opening);

    fireEvent.input(opening, { target: { value: "Tap below" } });
    next();
    expect(describedBy(screen.getByLabelText(/other versions of the first message/i))).toContain("Version 2 is too long for Instagram. Remove 20 characters.");
    fireEvent.input(screen.getByLabelText(/other versions of the first message/i), { target: { value: "Short" } });
    type(/message for people who don.t follow you yet/i, "a".repeat(641));
    expect(describedBy(screen.getByLabelText(/message for people who don.t follow you yet/i))).toContain("Remove 1 character.");
    type(/message for people who don.t follow you yet/i, "Follow first");
    next();
    expect(describedBy(screen.getByLabelText(/message to send with the link/i))).toContain("Remove 40 characters.");
    expect(describedBy(screen.getByLabelText(/link button text/i))).toContain("Button text must be 20 characters or fewer.");
  });
});

describe("the message when they stop", () => {
  const long = "न".repeat(400);
  const form = (exitKeywords?: string[]) => classic([{ type: "send_text", text: "Hi" }], {
    emailCapture: { promptText: "Your email?", confirmationText: "Thanks", fields: [{ id: "name", question: "Your name?", ...(exitKeywords ? { exitKeywords } : {}) }], exitText: long },
  });
  const lastStep = () => fireEvent.click(screen.getAllByRole("button", { name: /^Step \d+:/ }).at(-1)!);

  it("holds up no save while it is not used, and is still there when a word stops the questions again", async () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Prices" initialStatus="ACTIVE" initialDefinition={form()} />);
    lastStep();
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByText("Saved. It’s still live, with your changes.")).toBeTruthy();
    const saved = JSON.parse(String(vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "PATCH")![1]!.body));
    expect(saved.definition.emailCapture.exitText).toBe(long);

    type(/words that end the questions/i, "no");
    expect(describedBy(screen.getByLabelText(/message when they stop/i))).toContain("This message is too long for Instagram.");
  });

  it("is unfolded when it is too long, so nobody has to look for what stops the save", () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Prices" initialStatus="ACTIVE" initialDefinition={form(["no"])} />);
    const message = screen.getByLabelText(/message when they stop/i);
    const section = message.closest("details")!;
    section.open = false;
    fireEvent(section, new Event("toggle"));
    expect(section.open).toBe(false);

    lastStep();
    expect(section.open).toBe(true);
    expect(document.activeElement).toBe(message);
  });
});
