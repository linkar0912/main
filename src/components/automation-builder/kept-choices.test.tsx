// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import { AutomationBuilder } from "../automation-builder";

const writes: { definition: FlowDefinitionV1 | FlowDefinitionV2; provider: string; facebookPageId?: string | null }[] = [];

beforeEach(() => {
  writes.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
    if (init?.method === "PATCH" || init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      return answer({ data: { id: "automation_1" } });
    }
    if (url.includes("/api/meta/media")) return answer({ data: [{ id: "media_1", caption: "Menu", mediaType: "IMAGE", permalink: "https://www.instagram.com/p/media_1/", timestamp: "2026-12-01T08:00:00.000Z" }], paging: {} });
    if (url.includes("/api/meta/connection")) return answer({ data: [{ id: "conn_1", igUserId: "1784", username: "brand", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }] });
    if (url.includes("/api/facebook/connection")) return answer({ data: [{ id: "fb_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }] });
    return answer({ data: [] });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const messageFlow: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["menu"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Here is the menu." }, { type: "send_text", text: "Want to book a table?" }],
  emailCapture: { promptText: "What is your email?", confirmationText: "Thank you!" },
  followUps: [{ delayMinutes: 60, text: "Still hungry?" }],
};

const trigger = () => screen.getByLabelText(/starts when/i) as HTMLSelectElement;

function saveDraft() {
  for (let i = 0; i < 6 && screen.queryByRole("button", { name: /^next$/i }); i += 1) {
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
  }
  fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
}

describe("choices that were tried and changed back", () => {
  it("keeps the messages, the email question and the reminders while another trigger is tried", async () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Menu" initialDefinition={messageFlow} />);

    fireEvent.change(trigger(), { target: { value: "comment" } });
    expect(screen.queryByDisplayValue("Here is the menu.")).toBeNull();
    fireEvent.change(trigger(), { target: { value: "message" } });
    expect(screen.getByDisplayValue("Here is the menu.")).toBeTruthy();
    expect(screen.getByDisplayValue("Want to book a table?")).toBeTruthy();

    saveDraft();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.definition).toMatchObject(messageFlow);
  });

  it("saves only what belongs to the trigger that was chosen", async () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Menu" initialDefinition={messageFlow} />);

    fireEvent.change(trigger(), { target: { value: "comment" } });
    fireEvent.change(screen.getByLabelText(/message text/i), { target: { value: "Sent you the menu!" } });
    saveDraft();

    await waitFor(() => expect(writes).toHaveLength(1));
    const { definition } = writes[0]!;
    expect(definition).toMatchObject({ trigger: { type: "comment", keywords: ["menu"] }, actions: [{ type: "private_reply", text: "Sent you the menu!" }] });
    expect(definition).not.toHaveProperty("emailCapture");
    expect(definition).not.toHaveProperty("followUps");
  });

  it("keeps the chosen posts of a comment reply while “Any post” is tried", async () => {
    render(
      <AutomationBuilder
        automationId="automation_1"
        initialName="Menu"
        initialDefinition={{ version: 1, trigger: { type: "comment", match: "keyword", keywords: ["menu"], mediaIds: ["media_1"] }, conditions: [], actions: [{ type: "private_reply", text: "Here you go." }] }}
      />,
    );

    fireEvent.click(await screen.findByRole("radio", { name: /any post/i }));
    expect(screen.queryByRole("checkbox", { name: /menu/i })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /only posts i choose/i }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /menu/i }).getAttribute("aria-checked")).toBe("true"));

    fireEvent.click(screen.getByRole("radio", { name: /any post/i }));
    saveDraft();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.definition).toMatchObject({ trigger: { mediaIds: [] } });
  });

  it("asks for a post when “Only posts I choose” has none, instead of quietly listening to all of them", async () => {
    render(
      <AutomationBuilder
        automationId="automation_1"
        initialName="Menu"
        initialDefinition={{ version: 1, trigger: { type: "comment", match: "keyword", keywords: ["menu"], mediaIds: [] }, conditions: [], actions: [{ type: "private_reply", text: "Here you go." }] }}
      />,
    );

    fireEvent.click(await screen.findByRole("radio", { name: /only posts i choose/i }));
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect(screen.getByText("Choose at least one post, or pick Any post.")).toBeTruthy();
    expect(writes).toHaveLength(0);
  });

  it("keeps an Instagram message flow while a Facebook Page is tried, and saves the right one", async () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Menu" initialInstagramAccountId="1784" initialDefinition={messageFlow} />);

    fireEvent.click(await screen.findByRole("radio", { name: /facebook page/i }));
    expect(trigger().value).toBe("comment");
    fireEvent.click(screen.getByRole("radio", { name: /instagram/i }));
    expect(trigger().value).toBe("message");
    expect(screen.getByDisplayValue("Want to book a table?")).toBeTruthy();

    saveDraft();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ provider: "INSTAGRAM", facebookPageId: null, definition: messageFlow });
  });

  it("keeps a campaign's chosen posts while “All my posts” is tried, and saves none for that choice", async () => {
    const campaign: FlowDefinitionV2 = {
      version: 2,
      trigger: {
        type: "comment",
        source: "specific_media",
        mediaIds: ["media_1"],
        mediaSnapshots: [{ id: "media_1", caption: "Menu", mediaType: "IMAGE", permalink: "https://www.instagram.com/p/media_1/", timestamp: "2026-12-01T08:00:00.000Z" }],
        match: "keyword",
        keywords: ["menu"],
      },
      publicReplies: ["Sent!"],
      openingMessage: { text: "Tap for the menu.", optInButtonLabel: "Send it" },
      followGate: { required: false, notFollowingMessage: "Please follow first.", recheckButtonLabel: "I followed" },
      delivery: { text: "Here it is.", url: "https://example.com/menu" },
    };
    render(<AutomationBuilder automationId="automation_1" initialName="Menu" initialInstagramAccountId="1784" initialDefinition={campaign} />);

    fireEvent.click(screen.getByRole("radio", { name: /all my posts/i }));
    fireEvent.click(screen.getByRole("radio", { name: /posts i choose/i }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /menu/i }).getAttribute("aria-checked")).toBe("true"));

    fireEvent.click(screen.getByRole("radio", { name: /all my posts/i }));
    saveDraft();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.definition).toMatchObject({ trigger: { source: "all_media", mediaIds: [], mediaSnapshots: [] } });
  });
});
