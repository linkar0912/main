// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinition, FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import { answerConfirm } from "@/src/test/answer-confirm";
import { AutomationBuilder } from "../automation-builder";

/** Stands in for Next's own listener, which would swap the page. */
const next = vi.fn();

const definition: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["menu"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Here is the menu." }],
};

const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: ["menu"] },
  publicReplies: ["Sent!"],
  openingMessage: { text: "Want the menu?", optInButtonLabel: "Get it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "I followed" },
  delivery: { text: "Here is the menu.", url: "https://shop.example.in/menu", buttonLabel: "Open" },
};

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState({ __NA: true, tree: "list" }, "", "/automations");
  window.history.pushState({ __NA: true, tree: "builder" }, "", "/automations/new?type=classic");
  window.addEventListener("popstate", next);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
    if (init?.method) return answer({ data: { id: "automation_1", status: "DRAFT" } });
    if (url.includes("/api/meta/connection")) return answer({ data: [{ id: "conn_1", igUserId: "1784", username: "brand", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }] });
    return answer({ data: [] });
  }));
});

afterEach(() => {
  cleanup();
  window.removeEventListener("popstate", next);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  next.mockReset();
});

/** “Step 2 of 6: Extra check”. */
const heading = () => document.querySelector(".builder-stepper-current")?.textContent;
const pressNext = () => fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

/** Presses Back (or Forward) and lets every move it leads to finish. */
async function press(direction: "back" | "forward" = "back") {
  window.history[direction]();
  await new Promise((resolve) => window.setTimeout(resolve, 80));
}

describe("Back inside the builder", () => {
  it("goes one step back at a time, and leaves only from the first step", async () => {
    render(<AutomationBuilder variant="classic" initialName="Menu" initialDefinition={definition} />);
    await screen.findByTestId("instagram-account-used");
    const first = heading();
    pressNext();
    const second = heading();
    pressNext();
    expect(new Set([first, second, heading()]).size).toBe(3);

    await press();
    await waitFor(() => expect(heading()).toBe(second));
    await press();
    await waitFor(() => expect(heading()).toBe(first));
    expect(next).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/automations/new");

    await press();
    expect(next).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/automations");
  });

  it("goes forward again, through the same checks as Next", async () => {
    render(<AutomationBuilder variant="classic" initialName="Menu" initialDefinition={definition} />);
    await screen.findByTestId("instagram-account-used");
    const first = heading();
    pressNext();
    const second = heading();
    await press();
    await waitFor(() => expect(heading()).toBe(first));
    await press("forward");
    await waitFor(() => expect(heading()).toBe(second));

    await press();
    fireEvent.click(screen.getByRole("button", { name: /remove menu/i }));
    await press("forward");
    expect(heading()).toBe(first);
    expect(screen.getByText("Add at least one keyword.")).toBeTruthy();
    // And Back still leads out.
    answerConfirm(true);
    await press();
    expect(window.location.pathname).toBe("/automations");
  });

  it("never repeats a step after the builder's own Back button", async () => {
    render(<AutomationBuilder variant="classic" initialName="Menu" initialDefinition={definition} />);
    await screen.findByTestId("instagram-account-used");
    const first = heading();
    pressNext();
    const second = heading();
    pressNext();
    fireEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(heading()).toBe(second);

    await press();
    await waitFor(() => expect(heading()).toBe(first));
    await press();
    expect(window.location.pathname).toBe("/automations");
  });

  it("asks before the first step's Back throws edits away, and stays when told to", async () => {
    const confirm = answerConfirm(false);
    render(<AutomationBuilder variant="classic" initialName="Menu" initialDefinition={definition} />);
    await screen.findByTestId("instagram-account-used");
    const first = heading();
    fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Lunch menu" } });
    pressNext();

    await press();
    await waitFor(() => expect(heading()).toBe(first));
    expect(confirm).not.toHaveBeenCalled();

    await press();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/automations/new");
    expect(next).not.toHaveBeenCalled();
    expect((screen.getByLabelText(/automation name/i) as HTMLInputElement).value).toBe("Lunch menu");

    // The steps still work afterwards.
    pressNext();
    expect(heading()).not.toBe(first);
    await press();
    await waitFor(() => expect(heading()).toBe(first));
  });

  it("keeps the saved automation's address on every step, which Next then loads in full", async () => {
    render(<AutomationBuilder variant="classic" initialName="Menu" initialDefinition={definition} />);
    await screen.findByTestId("instagram-account-used");
    while (screen.queryByRole("button", { name: /^next$/i })) pressNext();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(window.location.pathname).toBe("/automations/automation_1/edit"));
    // Next reloads an entry without its own mark instead of showing the blank form it knew.
    expect((window.history.state as { __NA?: boolean }).__NA).toBeUndefined();

    await press();
    expect(window.location.pathname).toBe("/automations/automation_1/edit");
    expect(next).not.toHaveBeenCalled();
  });

  it("passes over the blank form that a saved automation left behind", async () => {
    const { unmount } = render(<AutomationBuilder variant="classic" initialName="Menu" initialDefinition={definition} />);
    await screen.findByTestId("instagram-account-used");
    while (screen.queryByRole("button", { name: /^next$/i })) pressNext();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(window.location.pathname).toBe("/automations/automation_1/edit"));
    unmount();
    await press();
    expect(window.location.pathname).toBe("/automations/new");

    // Next shows the page of that entry again: a blank form nobody asked for.
    render(<AutomationBuilder variant="classic" />);
    await waitFor(() => expect(window.location.pathname).toBe("/automations"));
  });

  it("takes one press to leave after coming back to the page", async () => {
    window.history.replaceState({ __NA: true, tree: "builder" }, "", "/automations/automation_1/edit");
    const page = <AutomationBuilder automationId="automation_1" initialName="Menu" initialDefinition={definition} />;
    const { unmount } = render(page);
    await screen.findByTestId("instagram-account-used");
    pressNext();
    pressNext();
    unmount();

    render(page);
    await screen.findByTestId("instagram-account-used");
    await press();
    await waitFor(() => expect(window.location.pathname).toBe("/automations"));
  });
});

/** On a phone the preview covers the whole editor; its button is only there then. */
describe.each<{ form: string; flow: FlowDefinition }>([
  { form: "the classic form", flow: definition },
  { form: "the campaign form", flow: campaign },
])("Back while the preview is open, in $form", ({ flow }) => {
  const isOpen = () => screen.getByLabelText(/message preview/i).classList.contains("is-open");
  async function openPreview() {
    const button = screen.getByRole("button", { name: /^preview$/i });
    button.focus();
    fireEvent.click(button);
    expect(isOpen()).toBe(true);
    await settle();
  }
  const settle = () => new Promise((resolve) => window.setTimeout(resolve, 80));

  beforeEach(async () => {
    render(<AutomationBuilder initialName="Menu" initialDefinition={flow} initialInstagramAccountId="1784" />);
    await settle();
  });

  it("closes the preview and leaves the step and what was typed as they are", async () => {
    const confirm = answerConfirm(false);
    const first = heading();
    fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Lunch menu" } });
    pressNext();
    const second = heading();
    expect(second).not.toBe(first);

    await openPreview();
    await press();
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(heading()).toBe(second);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^preview$/i }));

    // Forward has nothing to show there, and the next Back goes one step back as ever.
    await press("forward");
    expect([isOpen(), heading()]).toEqual([false, second]);
    await press();
    await waitFor(() => expect(heading()).toBe(first));
    expect((screen.getByLabelText(/automation name/i) as HTMLInputElement).value).toBe("Lunch menu");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("stays in the editor on the first step", async () => {
    await openPreview();
    await press();
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(window.location.pathname).toBe("/automations/new");
    await press();
    expect(window.location.pathname).toBe("/automations");
  });

  // The answer to the first save changes the address of the step on screen.
  it("opens once a running save has its answer, and leaves the saved automation's address alone", async () => {
    const answered = vi.mocked(fetch).getMockImplementation()!;
    let answer: (() => void) | undefined;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method) await new Promise<void>((resolve) => { answer = resolve; });
      return answered(input, init);
    });
    while (screen.queryByRole("button", { name: /^next$/i })) pressNext();
    const last = heading();
    const preview = screen.getByRole("button", { name: /^preview$/i }) as HTMLButtonElement;
    expect(preview.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    expect(preview.disabled).toBe(true);
    await waitFor(() => expect(answer).toBeTruthy());
    expect(preview.disabled).toBe(true);
    answer!();
    await waitFor(() => expect(window.location.pathname).toBe("/automations/automation_1/edit"));
    await waitFor(() => expect(preview.disabled).toBe(false));

    await openPreview();
    await press();
    await waitFor(() => expect(isOpen()).toBe(false));
    expect([window.location.pathname, heading()]).toEqual(["/automations/automation_1/edit", last]);
  });

  it("needs no extra press after the preview was closed with its own button", async () => {
    const first = heading();
    pressNext();
    await openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Close phone mockup" }));
    await settle();
    expect(isOpen()).toBe(false);
    await press();
    await waitFor(() => expect(heading()).toBe(first));
    await press();
    expect(window.location.pathname).toBe("/automations");
  });
});
