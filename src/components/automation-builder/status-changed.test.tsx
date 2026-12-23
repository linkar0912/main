// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import type { AutomationStatus } from "@/src/lib/repository";
import type { FlowDefinition, FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import { AutomationBuilder } from "../automation-builder";

// The editor talks to the real routes here: both sides have to mean the same.
let repository: ReturnType<typeof createMemoryRepository>;
vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: async () => ({ userId: "u1", email: "me@example.test", workspaceId: "w1" }) }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/entitlements/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/entitlements/service")>()),
  getEntitlementService: () => ({ assertEntitled: async () => 20 }),
}));
const { POST } = await import("@/app/api/automations/route");
const { PATCH } = await import("@/app/api/automations/[id]/route");

let sent: Record<string, unknown>[];
/** The server does what it is asked, but its answer never arrives. */
let losesAnswer: boolean;

beforeEach(async () => {
  sent = [];
  losesAnswer = false;
  repository = createMemoryRepository();
  await repository.ensureWorkspace("w1", "me@example.test");
  await repository.upsertConnection({ workspaceId: "w1", igUserId: "1784", username: "brand", accessTokenEncrypted: "sealed", status: "CONNECTED" });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST" || init?.method === "PATCH") {
      sent.push(JSON.parse(String(init.body)));
      const request = new Request(`http://localhost${url}`, init);
      const answer = init.method === "POST" ? await POST(request) : await PATCH(request, { params: Promise.resolve({ id: url.split("/").at(-1)! }) });
      if (losesAnswer) throw new TypeError("Failed to fetch");
      return answer;
    }
    if (url.includes("/api/meta/connection")) return Response.json({ data: await repository.listConnections("w1") });
    return Response.json({ data: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const classic: FlowDefinitionV1 = { version: 1, trigger: { type: "message", match: "keyword", keywords: ["menu"] }, conditions: [], actions: [{ type: "send_text", text: "Old menu" }] };
const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: ["menu"] },
  publicReplies: ["Sent!"],
  openingMessage: { text: "Want the menu?", optInButtonLabel: "Get it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "I followed" },
  delivery: { text: "Old menu", url: "https://shop.example.in/menu", buttonLabel: "Open" },
};
const press = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const lastStep = () => fireEvent.click(screen.getAllByRole("button", { name: /^Step \d+:/ }).at(-1)!);
const stored = async (id: string) => (await repository.getAutomation("w1", id))!;

describe.each<{ form: string; definition: FlowDefinition }>([
  { form: "the classic form", definition: classic },
  { form: "the campaign form", definition: campaign },
])("a status that changed while somebody was editing, in $form", ({ definition }) => {
  /** Opens it as it was, writes something, and has a teammate change its status meanwhile. */
  async function edit(shown: AutomationStatus, now: AutomationStatus) {
    const { id } = await repository.createAutomation("w1", { name: "Menu", definition, instagramAccountId: "1784", status: "ACTIVE" });
    if (now !== "ACTIVE") await repository.updateAutomation("w1", id, { status: now });
    const onSaved = vi.fn();
    render(<AutomationBuilder automationId={id} initialName="Menu" initialDefinition={definition} initialInstagramAccountId="1784" initialStatus={shown} onSaved={onSaved} />);
    fireEvent.change(await screen.findByDisplayValue("Old menu"), { target: { value: "New menu" } });
    lastStep();
    return { id, onSaved };
  }

  it("does not switch a live automation off with “Save draft”, and keeps what was typed", async () => {
    const { id, onSaved } = await edit("DRAFT", "ACTIVE");
    press(/save draft/i);

    expect(await screen.findByText(/turned on while you were editing it/)).toBeTruthy();
    expect(await stored(id)).toMatchObject({ status: "ACTIVE", definition });
    expect(screen.getByDisplayValue("New menu")).toBeTruthy();
    // The page around it knows by now, too.
    expect(onSaved.mock.calls).toEqual([[expect.objectContaining({ id, status: "ACTIVE" }), "keep"]]);

    // The buttons are those of a live one, and the next press works.
    expect(screen.getByRole("button", { name: /turn off/i })).toBeTruthy();
    press(/save changes/i);
    expect(await screen.findByText("Saved. It’s still live, with your changes.")).toBeTruthy();
    expect(await stored(id)).toMatchObject({ status: "ACTIVE" });
    expect(JSON.stringify((await stored(id)).definition)).toContain("New menu");
  });

  it("does not put the changes of a paused one live without saying so", async () => {
    const { id } = await edit("PAUSED", "ACTIVE");
    press(/save changes/i);

    expect(await screen.findByText(/turned on while you were editing it/)).toBeTruthy();
    expect(await stored(id)).toMatchObject({ definition });
  });

  it("says that it was paused meanwhile, and keeps it paused with the next press", async () => {
    const { id } = await edit("ACTIVE", "PAUSED");
    press(/save changes/i);

    expect(await screen.findByText(/paused while you were editing it/)).toBeTruthy();
    press(/save changes/i);
    expect(await screen.findByText("Saved. It’s still paused.")).toBeTruthy();
    expect(await stored(id)).toMatchObject({ status: "PAUSED" });
  });

  it("just saves when it is on already and somebody wants it on", async () => {
    const { id } = await edit("DRAFT", "ACTIVE");
    press(/save and turn on/i);

    expect(await screen.findByText("Saved and turned on.")).toBeTruthy();
    expect(JSON.stringify((await stored(id)).definition)).toContain("New menu");
  });

  it("does not take somebody's own first try, whose answer got lost, for a teammate's change", async () => {
    render(<AutomationBuilder initialName="Menu" initialDefinition={definition} initialInstagramAccountId="1784" />);
    await screen.findByDisplayValue("Old menu");
    lastStep();
    losesAnswer = true;
    press(/save and turn on/i);
    await waitFor(() => expect(sent).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: /save draft/i }).hasAttribute("disabled")).toBe(false));
    expect(await repository.listAutomations("w1")).toMatchObject([{ status: "ACTIVE" }]);

    losesAnswer = false;
    press(/save draft/i);
    expect(await screen.findByText("Saved to your workspace as a draft.")).toBeTruthy();
    expect(await repository.listAutomations("w1")).toMatchObject([{ status: "DRAFT" }]);
  });
});
