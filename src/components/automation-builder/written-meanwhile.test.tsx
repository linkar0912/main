// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinition, FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import { AutomationBuilder } from "../automation-builder";

let sent: { status?: string; definition: FlowDefinition }[];
let answer: () => void;

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method) {
      sent.push(JSON.parse(String(init.body)));
      await new Promise<void>((resolve) => { answer = resolve; });
      return Response.json({ data: { id: "automation_1", status: "ACTIVE" } });
    }
    if (String(input).includes("/api/meta/connection")) {
      return Response.json({ data: [{ id: "conn_1", igUserId: "1784", username: "brand", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }] });
    }
    return Response.json({ data: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const classic: FlowDefinitionV1 = { version: 1, trigger: { type: "message", match: "keyword", keywords: ["menu"] }, conditions: [], actions: [{ type: "send_text", text: "The menue" }] };
const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: ["menu"] },
  publicReplies: ["Sent!"],
  openingMessage: { text: "Want the menu?", optInButtonLabel: "Get it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "I followed" },
  delivery: { text: "The menue", url: "https://shop.example.in/menu", buttonLabel: "Open" },
};

describe.each<{ form: string; definition: FlowDefinition }>([
  { form: "the classic form", definition: classic },
  { form: "the campaign form", definition: campaign },
])("while “Save and turn on” is running, in $form", ({ definition }) => {
  const steps = () => screen.getAllByRole("button", { name: /^Step \d+:/ });
  async function turnOn() {
    const onSaved = vi.fn();
    render(<AutomationBuilder automationId="automation_1" initialName="Menu" initialDefinition={definition} initialInstagramAccountId="1784" onSaved={onSaved} />);
    await screen.findByDisplayValue("The menue");
    fireEvent.click(steps().at(-1)!);
    fireEvent.click(screen.getByRole("button", { name: /save and turn on/i }));
    await waitFor(() => expect(sent).toHaveLength(1));
    return onSaved;
  }

  it("keeps a correction made meanwhile, and says that it isn't saved yet", async () => {
    const onSaved = await turnOn();
    fireEvent.change(screen.getByDisplayValue("The menue"), { target: { value: "The menu" } });
    await act(async () => { answer(); });

    expect(await screen.findByText("Saved and turned on. What you changed since then isn’t saved yet.")).toBeTruthy();
    expect(screen.getByDisplayValue("The menu")).toBeTruthy();
    // "activate" is what makes the page around it leave the editor.
    expect(onSaved.mock.calls).toEqual([[{ id: "automation_1", status: "ACTIVE" }, "keep"]]);

    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).not.toHaveProperty("status");
    expect(JSON.stringify(sent[1]!.definition)).toContain("The menu\"");
  });

  it("goes on to the automation's page when nothing was changed meanwhile", async () => {
    const onSaved = await turnOn();
    // Looked at a step, and tried a word that was taken back.
    fireEvent.click(steps()[1]!);
    fireEvent.change(screen.getByDisplayValue("The menue"), { target: { value: "The menu" } });
    fireEvent.change(screen.getByDisplayValue("The menu"), { target: { value: "The menue" } });
    await act(async () => { answer(); });

    await waitFor(() => expect(onSaved.mock.calls).toEqual([[{ id: "automation_1", status: "ACTIVE" }, "activate"]]));
  });
});
