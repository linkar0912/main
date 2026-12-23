// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payloadWithLinkarLine } from "@/src/lib/automation/linkar-line";
import type { FlowAction, FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import type { WorkspaceLimits } from "@/src/lib/entitlements/refusal";
import { planRows } from "@/src/test/plan-limits";
import type { DmBubble } from "./instagram-preview";

const identity: { limits: WorkspaceLimits | null } = { limits: null };
vi.mock("next/navigation", () => ({ usePathname: () => "/", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("./app-shell", () => ({
  useAccountIdentity: () => ({ email: "owner@acme.test", plan: "growth", role: "OWNER", supportEmail: "", emailReady: null, mode: "configured", onboarding: null, facebookPages: null, ...identity }),
}));

const { AutomationBuilder } = await import("./automation-builder");
const { BroadcastsScreen } = await import("./broadcasts-screen");
const { InstagramPreview } = await import("./instagram-preview");
const { SequencesScreen } = await import("./sequences-screen");

const LINE = "Need automation like this? Visit https://linkar.in";
const plan = (linkarLineEnabled?: boolean) => ({ ...planRows.growth, linkarLineEnabled }) as WorkspaceLimits;

beforeEach(() => {
  identity.limits = null;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The phone's messages, each with whether the line stands under it, as text or with its link as the last button. */
function messages(phone: HTMLElement): [text: string, line: boolean | "button"][] {
  return [...phone.querySelectorAll(".ig-dm-thread .is-bot, .ig-dm-thread .is-tap, .ig-dm-template-copy")].map((bubble) => {
    const line = bubble.querySelector(".ig-dm-line")?.textContent ?? "";
    const text = (bubble.textContent ?? "").slice(0, line ? -line.length : undefined);
    if (!line || line === LINE) return [text, line === LINE];
    expect(line).toBe("Need automation like this?");
    expect(bubble.parentElement!.querySelector(".ig-dm-template-action:last-child")?.textContent).toBe("Visit linkar.in");
    return [text, "button"];
  });
}

describe("Linkar's line in the phone preview", () => {
  const phone = (bubbles: DmBubble[]) => messages(render(<InstagramPreview view="dm" onViewChange={vi.fn()} username="acme" messages={bubbles} />).container);
  const hello: DmBubble[] = [{ id: "1", from: "bot", text: "Hello" }];

  it("stands under every text Linkar sends, and under nothing else", () => {
    expect(phone([
      { id: "1", from: "bot", text: "Want the link?", limit: "withButton", actions: ["Send it"] },
      { id: "2", from: "tap", button: "Send it" },
      { id: "3", from: "bot", imageUrl: "https://shop.test/menu.jpg" },
      { id: "4", from: "bot", text: "Here it is" },
      { id: "5", from: "tap", text: "Thanks" },
    ])).toEqual([["Want the link?", "button"], ["Send it", false], ["Your photo from shop.test/menu.jpg", false], ["Here it is", true], ["Thanks", false]]);
  });

  it("is not there twice when somebody wrote it themselves", () => {
    render(<InstagramPreview view="dm" onViewChange={vi.fn()} username="acme" messages={[{ id: "1", from: "bot", text: `Hello\n\n${LINE}` }]} />);
    expect(document.querySelector(".ig-dm-line")).toBeNull();
    expect(screen.getByText(/^Hello.*Visit https:\/\/linkar\.in$/)).toBeTruthy();
  });

  it("goes only when the plan plainly says so, not while the plan is loading or unknown", () => {
    for (const [limits, shown] of [[null, true], [plan(undefined), true], [plan(true), true], [plan(false), false]] as const) {
      identity.limits = limits;
      expect(phone(hello)).toEqual([["Hello", shown]]);
      cleanup();
    }
  });
});

describe("the builder's preview", () => {
  const preview = () => screen.getByLabelText(/message preview/i);
  const classic = (actions: FlowAction[]): FlowDefinitionV1 => ({ version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions });

  it("shows the line where the message that goes out has it: with room for it, which is less above a button", () => {
    for (const text of ["From 499", "b".repeat(620), "b".repeat(990)]) {
      const actions = [
        { type: "send_text", text },
        { type: "send_link", text, url: "https://shop.example.com" },
        { type: "send_button", text, buttonLabel: "Open", url: "https://shop.example.com" },
        { type: "quick_replies", text, replies: ["Small", "Large"] },
      ] satisfies FlowAction[];
      render(<AutomationBuilder automationId="automation_1" initialName="Price" initialDefinition={classic(actions)} />);
      const sent = actions.map((action) => payloadWithLinkarLine(action).text !== text);
      expect(messages(preview())).toEqual(sent.map((line, index) => [text, line && actions[index].type.match(/link|button/) ? "button" : line]));
      expect(sent).toEqual({ 8: [true, true, true, true], 620: [true, false, false, true], 990: [false, false, false, false] }[text.length]);
      // The buttons people get, the customer's own first.
      const buttons = [...preview().querySelectorAll(".ig-dm-template-action")].map((button) => button.textContent);
      const linkars = text.length === 8 ? ["Visit linkar.in"] : [];
      expect(buttons).toEqual(["Open link", ...linkars, "Open", ...linkars, "Small", "Large"]);
      cleanup();
    }
  });

  it("does the same for a campaign, and leaves its public reply alone", () => {
    const definition: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
      publicReplies: ["Check your messages"],
      openingMessage: { text: "b".repeat(620), optInButtonLabel: "Send it" },
      followGate: { required: true, notFollowingMessage: "Follow us first", recheckButtonLabel: "I follow you" },
      delivery: { text: "Here it is!", url: "https://shop.example.com/launch" },
    };
    render(<AutomationBuilder automationId="automation_1" initialName="Launch" initialDefinition={definition} />);
    const show = (tab: string) => fireEvent.click(within(preview()).getByRole("tab", { name: tab }));
    show("DM");
    expect(messages(preview())).toEqual([["b".repeat(620), false], ["Send it", false], ["Follow us first", "button"], ["Here it is!", "button"]]);
    expect([...preview().querySelectorAll(".ig-dm-template-action")].map((button) => button.textContent)).toEqual([
      "Send it", "Visit Profile", "I follow you", "Visit linkar.in", "Open link", "Visit linkar.in",
    ]);
    show("Comments");
    expect(within(preview()).getByText("Check your messages")).toBeTruthy();
    expect(within(preview()).queryByText(/Need automation like this/)).toBeNull();
  });

  it("shows none on a plan without it", () => {
    identity.limits = plan(false);
    render(<AutomationBuilder automationId="automation_1" initialName="Price" initialDefinition={classic([{ type: "send_text", text: "From 499" }])} />);
    expect(messages(preview())).toEqual([["From 499", false]]);
  });
});

describe("where no phone shows the message", () => {
  const NOTE = `Every message ends with “${LINE}”, if there is room for it.`;

  it.each([
    ["Broadcasts", BroadcastsScreen, "Write the message everyone will get"],
    ["Sequences", SequencesScreen, "Write the exact DM to send"],
  ])("%s says it once, unless the plan is without the line", async (_name, Screen, placeholder) => {
    for (const [limits, times] of [[null, 1], [plan(undefined), 1], [plan(true), 1], [plan(false), 0]] as const) {
      identity.limits = limits;
      render(<Screen />);
      expect(await screen.findByPlaceholderText(placeholder)).toBeTruthy();
      expect(screen.queryAllByText(NOTE)).toHaveLength(times);
      cleanup();
    }
  });
});
