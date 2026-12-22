// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationRecord } from "@/src/lib/repository";

const nav = vi.hoisted(() => ({ pathname: "/automations/auto_1", push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push, refresh: nav.refresh }),
}));

const { AutomationDetailFrame } = await import("./automation-detail-frame");
const { AutomationEditorScreen } = await import("./automation-editor-screen");
const { AutomationOverviewScreen } = await import("./automation-overview");
const { announceTurnedOn } = await import("./automation-record");

type Patch = { name?: string; status?: string; definition?: { actions?: { text?: string }[] } };

const oldText = "The text that was fine";
const badText = "The text that went wrong";

function record(over: Partial<AutomationRecord> = {}): AutomationRecord {
  return {
    id: "auto_1", workspaceId: "w", provider: "INSTAGRAM", instagramAccountId: "ig_1", name: "Price list", status: "ACTIVE", version: 3, priority: 0,
    definition: { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: badText }] },
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", ...over,
  } as AutomationRecord;
}

let server: AutomationRecord;
let patches: Patch[];
const withText = (text: string) => ({ ...server.definition, actions: [{ type: "send_text", text }] }) as AutomationRecord["definition"];

beforeEach(() => {
  server = record();
  patches = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const ok = (body: unknown) => new Response(JSON.stringify(body));
    if (url.endsWith("/restore")) {
      server = { ...server, name: "Old price list", definition: withText(oldText) };
      return ok({ data: server });
    }
    if (url.endsWith("/versions")) return ok({ data: [{ id: "v2", version: 2, name: "Old price list", status: "ACTIVE", definition: withText(oldText), snapshotAt: "2026-12-19T00:00:00.000Z" }] });
    if (url === "/api/automations/auto_1" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Patch;
      patches.push(body);
      server = { ...server, ...(body as Partial<AutomationRecord>) };
      return ok({ data: server });
    }
    if (url === "/api/automations/auto_1") return ok({ data: server });
    if (url.includes("/api/meta/connection")) return ok({ data: [{ igUserId: "ig_1", username: "shop", status: "CONNECTED" }] });
    if (url.includes("/api/insights")) return ok({ timeseries: { days: 14, sentPerDay: [], participantsPerDay: [] }, outcome: { sent: 0, failed: 0, skipped: 0 }, previous: {} });
    return ok({ data: [] });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  nav.pathname = "/automations/auto_1";
  nav.push.mockReset();
  nav.refresh.mockReset();
});

const title = () => screen.getByRole("heading", { level: 1 }).textContent;
const messages = () => [...document.querySelectorAll("textarea")].map((field) => field.value);

async function openEditor() {
  nav.pathname = "/automations/auto_1/edit";
  render(<AutomationDetailFrame automationId="auto_1" initialAutomation={server}><AutomationEditorScreen automationId="auto_1" embedded /></AutomationDetailFrame>);
  await screen.findByRole("navigation", { name: "Builder steps" });
}

const openReview = () => fireEvent.click(screen.getByRole("button", { name: /^Step \d: Review$/ }));

describe("one automation, read by its header, Overview and editor", () => {
  it("puts a restored version into the open editor and the header, and the next save keeps it", async () => {
    await openEditor();
    expect(messages()).toContain(badText);

    fireEvent.click(screen.getByRole("button", { name: /More actions for/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Version history" }));
    const history = await screen.findByRole("dialog", { name: "Automation history" });
    fireEvent.click(await within(history).findByRole("button", { name: "Restore this version" }));
    fireEvent.click(within(history).getByRole("button", { name: "Restore" }));

    await waitFor(() => expect(messages()).toContain(oldText));
    expect(messages()).not.toContain(badText);
    expect(title()).toBe("Old price list");
    openReview();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].name).toBe("Old price list");
    expect(patches[0].definition?.actions?.[0].text).toBe(oldText);
  });

  it("opens the editor on what the server holds, not on a version restored some time before", async () => {
    const view = render(<AutomationDetailFrame automationId="auto_1" initialAutomation={server}><p>Overview</p></AutomationDetailFrame>);
    fireEvent.click(screen.getByRole("button", { name: /More actions for/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Version history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore this version" }));
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(title()).toBe("Old price list"));

    server = { ...server, definition: withText("Changed since") };
    nav.pathname = "/automations/auto_1/edit";
    view.rerender(<AutomationDetailFrame automationId="auto_1"><AutomationEditorScreen automationId="auto_1" embedded /></AutomationDetailFrame>);

    await waitFor(() => expect(messages()).toContain("Changed since"));
  });

  it("turns the Overview over together with the header's switch", async () => {
    server = record({ status: "PAUSED" });
    render(<AutomationDetailFrame automationId="auto_1" initialAutomation={server}><AutomationOverviewScreen automationId="auto_1" initialAutomation={server} /></AutomationDetailFrame>);
    await screen.findByText(/It’s paused, so nothing new comes in/);

    fireEvent.click(screen.getByRole("button", { name: "Turn on Price list" }));

    await screen.findByRole("button", { name: "Pause Price list" });
    expect(screen.queryByText(/It’s paused/)).toBeNull();
  });

  it("saves a correction to a live automation without switching it off, and shows the new name at the top", async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Automation name"), { target: { value: "Prices 2027" } });
    openReview();

    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save and turn on" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await screen.findByText("Saved. It’s still live, with your changes.");
    expect(patches).toHaveLength(1);
    expect(patches[0]).not.toHaveProperty("status");
    expect(title()).toBe("Prices 2027");
    expect(screen.getByText("Live")).toBeTruthy();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("turns a live automation off only through a button that says so, and keeps the edits on screen", async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Automation name"), { target: { value: "Half-written" } });
    openReview();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));

    await screen.findByText(/^Turned off\. It won’t reply until you turn it on again\. Your changes here aren’t saved yet\.$/);
    expect(patches).toEqual([{ status: "PAUSED" }]);
    expect(document.querySelector(".auto-detail-meta")?.textContent).toContain("Paused");
    expect((screen.getByLabelText("Automation name") as HTMLInputElement).value).toBe("Half-written");
    // Now that it is off, it can be saved as it is or switched back on.
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save and turn on" })).toBeTruthy();
  });

  it("goes to the Overview after “Save and turn on”, which says what happened", async () => {
    server = record({ status: "DRAFT" });
    await openEditor();
    openReview();
    fireEvent.click(screen.getByRole("button", { name: "Save and turn on" }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/automations/auto_1"));
    expect(patches[0].status).toBe("ACTIVE");
    const notice = screen.getByText("“Price list” is saved and turned on.");
    expect(notice.closest("[role=status]")).toBeTruthy();
  });

  it("carries that news over from the page a new automation is made on, once", async () => {
    announceTurnedOn("auto_1");
    const first = render(<AutomationDetailFrame automationId="auto_1" initialAutomation={server}><p>Overview</p></AutomationDetailFrame>);
    expect(screen.getByText("“Price list” is saved and turned on.")).toBeTruthy();
    first.unmount();

    render(<AutomationDetailFrame automationId="auto_1" initialAutomation={server}><p>Overview</p></AutomationDetailFrame>);
    expect(screen.queryByText("“Price list” is saved and turned on.")).toBeNull();
  });

  it("keeps an answer that arrives late from putting an older name back", async () => {
    let answerLate: (response: Response) => void = () => undefined;
    const real = fetch as unknown as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === "/api/automations/auto_1" && !init?.method
        ? new Promise<Response>((resolve) => { answerLate = resolve; })
        : real(input, init)
    )));
    const view = render(<AutomationDetailFrame automationId="auto_1" initialAutomation={record({ status: "PAUSED" })}><p>Overview</p></AutomationDetailFrame>);
    nav.pathname = "/automations/auto_1/activity";
    view.rerender(<AutomationDetailFrame automationId="auto_1"><p>Activity</p></AutomationDetailFrame>);
    fireEvent.click(screen.getByRole("button", { name: "Turn on Price list" }));
    await screen.findByRole("button", { name: "Pause Price list" });
    await act(async () => { answerLate(new Response(JSON.stringify({ data: record({ name: "Older name" }) }))); });

    expect(title()).toBe("Price list");
  });

  it("shows which post a “My next post” campaign is on, and says in the editor that saving keeps it", async () => {
    server = record({
      boundMediaId: "reel_1",
      definition: {
        version: 2,
        trigger: { type: "comment", source: "next_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
        publicReplies: [],
        openingMessage: { text: "Tap below", optInButtonLabel: "Get it" },
        followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
        delivery: { text: "Here", url: "https://shop.test/list" },
      },
    } as Partial<AutomationRecord>);
    const overview = render(<AutomationDetailFrame automationId="auto_1" initialAutomation={server}><AutomationOverviewScreen automationId="auto_1" initialAutomation={server} /></AutomationDetailFrame>);
    expect(await screen.findByText(/^Linkar watches the post you published after turning it on/)).toBeTruthy();
    overview.unmount();

    await openEditor();
    expect(screen.getByText(/It’s already on the post you published after turning it on/)).toBeTruthy();
  });

  it("has one main heading on the edit page", async () => {
    await openEditor();
    expect(document.querySelectorAll("h1")).toHaveLength(1);
  });
});
