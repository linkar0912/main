// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerConfirm } from "@/src/test/answer-confirm";
import { useUnsavedChangesGuard } from "./unsaved-changes";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/automations/automation_1/edit",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
}));

const { AutomationDetailFrame } = await import("./automation-detail-frame");
const { AutomationVersionsPanel } = await import("./automation-versions-modal");
const { BroadcastsScreen } = await import("./broadcasts-screen");
const { CommandPalette } = await import("./command-palette");
const { SequencesScreen } = await import("./sequences-screen");
const { TemplatePickerModal } = await import("./template-picker-modal");

function UnsavedForm() {
  useUnsavedChangesGuard(true, "Leave the form?");
  return null;
}

const automation = {
  id: "automation_1",
  name: "Price list",
  status: "DRAFT" as const,
  provider: "INSTAGRAM" as const,
  updatedAt: "2026-12-20T10:00:00.000Z",
  definition: { version: 1 as const, trigger: { type: "message" as const, match: "any" as const, keywords: [] }, conditions: [], actions: [{ type: "send_text" as const, text: "Hi" }] },
};
const sequence = (id: string, name: string) => ({ id, name, status: "DRAFT", enrolledCount: 0, steps: [{ id: `${id}_step`, delayHours: 0, text: `Hello from ${name}` }] });

const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  push.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const answer = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
    if (url.endsWith("/duplicate")) return answer({ ...automation, id: "automation_copy" });
    if (url.endsWith("/versions")) return answer([{ id: "version_1", automationId: "automation_1", workspaceId: "w", version: 1, name: "Price list", definition: automation.definition, status: "DRAFT", snapshotAt: "2026-12-19T10:00:00.000Z" }]);
    if (url.startsWith("/api/automations/")) return answer(automation);
    if (url === "/api/sequences") return answer([sequence("sequence_1", "Nurture"), sequence("sequence_2", "Welcome")]);
    if (url === "/api/automations") return answer([]);
    if (url === "/api/team/members") return answer([]);
    return answer([]);
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("leaving the builder with something unsaved", () => {
  const palette = (onClose = vi.fn()) => (
    <CommandPalette
      label="Search"
      placeholder="Search"
      recentKey="test.recent"
      recentOwner="maya@acme.test"
      actions={[]}
      sources={[]}
      onClose={onClose}
      pages={[{ id: "page:contacts", section: "Pages", kind: "page", label: "Contacts", href: "/contacts" }]}
    />
  );

  it("asks before a page picked in the palette opens", () => {
    const confirm = answerConfirm(false);
    const onClose = vi.fn();
    render(<><UnsavedForm />{palette(onClose)}</>);
    fireEvent.click(screen.getByRole("option", { name: /contacts/i }));
    expect(confirm).toHaveBeenCalledWith("Leave the form?");
    expect(push).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();

    answerConfirm(true);
    fireEvent.click(screen.getByRole("option", { name: /contacts/i }));
    expect(push).toHaveBeenCalledWith("/contacts");
  });

  it("asks before a template replaces the open form", async () => {
    answerConfirm(false);
    render(<><UnsavedForm /><TemplatePickerModal onClose={vi.fn()} /></>);
    fireEvent.click(screen.getByRole("button", { name: /start from scratch/i }));
    expect(push).not.toHaveBeenCalled();
  });

  it("asks before Duplicate opens the copy, and makes no copy when the answer is no", async () => {
    answerConfirm(false);
    render(<AutomationDetailFrame automationId="automation_1" initialAutomation={automation as never}><UnsavedForm /></AutomationDetailFrame>);
    fireEvent.click(screen.getByRole("button", { name: /more actions/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /duplicate/i }));
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);

    answerConfirm(true);
    fireEvent.click(screen.getByRole("button", { name: /more actions/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /duplicate/i }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/automations/automation_copy/edit"));
  });

  it("says that restoring a version takes the unsaved changes with it", async () => {
    const { rerender } = render(<AutomationVersionsPanel automationId="automation_1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
    expect(screen.queryByText(/your unsaved changes will be lost/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));

    rerender(<><AutomationVersionsPanel automationId="automation_1" /><UnsavedForm /></>);
    fireEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
    expect(screen.getByText(/your unsaved changes will be lost/i)).toBeTruthy();
  });
});

describe("a half-written sequence", () => {
  it("is not replaced by another one, or cancelled, without asking", async () => {
    const confirm = answerConfirm(false);
    render(<SequencesScreen />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Nurture" }));
    expect(confirm).not.toHaveBeenCalled();
    const name = screen.getByLabelText("Sequence name") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Nurture, new" } });

    fireEvent.click(screen.getByRole("button", { name: "Edit Welcome" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    // Edit on the one already open only brings it into view.
    fireEvent.click(screen.getByRole("button", { name: "Edit Nurture" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(name.value).toBe("Nurture, new");

    answerConfirm(true);
    fireEvent.click(screen.getByRole("button", { name: "Edit Welcome" }));
    expect(name.value).toBe("Welcome");
  });

  it("asks before a link leaves a new one, and not when the form is empty", async () => {
    const confirm = answerConfirm(false);
    render(<><SequencesScreen /><a href="/contacts">Contacts</a></>);
    await screen.findByRole("button", { name: "Edit Nurture" });
    const link = screen.getByRole("link", { name: "Contacts" });
    link.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(link);
    expect(confirm).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hi there" } });
    fireEvent.click(link);
    expect(confirm).toHaveBeenCalledWith("You have unsaved changes to this sequence. Discard them?");
  });
});

describe("a half-written broadcast", () => {
  it("is asked about before a link leaves it, and not when the form is empty", async () => {
    const confirm = answerConfirm(false);
    render(<><BroadcastsScreen /><a href="/contacts">Contacts</a></>);
    await screen.findByText("No broadcasts yet");
    const link = screen.getByRole("link", { name: "Contacts" });
    link.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(link);
    expect(confirm).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText("Write the message everyone will get"), { target: { value: "New stock" } });
    fireEvent.click(link);
    expect(confirm).toHaveBeenCalledWith("You have an unfinished broadcast. Discard it?");
  });
});
