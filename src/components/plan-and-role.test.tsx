// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWorkspaceDataCache } from "@/src/lib/client/workspace-data";
import type { WorkspaceLimits } from "@/src/lib/entitlements/refusal";
import { planRows } from "@/src/test/plan-limits";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/automations/automation_1/activity",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
}));

const identity: { role: "OWNER" | "ADMIN" | "MEMBER" | ""; limits: WorkspaceLimits | null } = { role: "OWNER", limits: null };
vi.mock("./app-shell", () => ({ useAccountIdentity: () => ({ email: "me@acme.test", plan: "free", supportEmail: "", mode: "configured", onboarding: null, ...identity }) }));

const { AutomationDetailFrame } = await import("./automation-detail-frame");
const { clearAutomationsCache } = await import("./automation-list");
const { AutomationsScreen } = await import("./automations-screen");
const { BroadcastsScreen } = await import("./broadcasts-screen");
const { ContactsScreen } = await import("./contacts-screen");
const { ExportCsvButton } = await import("./export-csv-button");
const { NewAutomationBuilder } = await import("./new-automation-builder");
const { QuickAutomationScreen } = await import("./quick-automation-screen");
const { SequencesScreen } = await import("./sequences-screen");
const { SettingsScreen } = await import("./settings-screen");
const { TrackedLinksPanel } = await import("./tracked-links-panel");

const automation = (id: string) => ({
  id, workspaceId: "w", version: 1, name: `Reply ${id}`, status: "DRAFT" as const, provider: "INSTAGRAM" as const, priority: 0,
  createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-20T10:00:00.000Z",
  definition: { version: 1 as const, trigger: { type: "message" as const, match: "any" as const, keywords: [] }, conditions: [], actions: [{ type: "send_text" as const, text: "Hi" }] },
});
const sequence = { id: "sequence_1", name: "Welcome", status: "ACTIVE", enrolledCount: 0, steps: [{ id: "step_1", delayHours: 0, text: "Hello" }] };
const broadcast = { id: "broadcast_1", name: "Offer", status: "RUNNING", text: "Hi", segment: "all_contacts", total: 3, sent: 1, failed: 0, skipped: 0, createdAt: "2026-12-20T10:00:00.000Z" };
const link = { id: "link_1", slug: "sale", destination: "https://acme.test/sale", createdAt: "2026-12-20T10:00:00.000Z" };

let data: Record<string, unknown>;
let answers: Record<string, () => Response>;
let calls: string[];

beforeEach(() => {
  identity.role = "OWNER";
  identity.limits = planRows.free;
  calls = [];
  answers = {};
  data = { "/api/team/members": [{ userId: "u1", email: "owner@acme.test", role: "OWNER" }] };
  push.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const answer = answers[`${init?.method ?? "GET"} ${url}`];
    if (answer) return answer();
    return Response.json({ data: data[url.split("?")[0]] ?? [] });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearWorkspaceDataCache();
  clearAutomationsCache();
});

describe("a plan without a feature", () => {
  it("says so in place of the sequence form, and still lets the ones it has be edited", async () => {
    data["/api/sequences"] = [sequence];
    render(<SequencesScreen />);

    const notice = await screen.findByRole("region", { name: "New sequence" });
    expect(within(notice).getByRole("heading").textContent).toBe("Sequences come with the Creator plan and above");
    expect(within(notice).getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/settings?section=billing");
    expect(screen.queryByLabelText("Sequence name")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: "Edit Welcome" }));
    expect((screen.getByLabelText("Sequence name") as HTMLInputElement).value).toBe("Welcome");
    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }));
    expect(screen.queryByLabelText("Sequence name")).toBeNull();
  });

  it("says so in place of the broadcast form and of the button for a new link", async () => {
    identity.limits = planRows.creator;
    const { unmount } = render(<BroadcastsScreen />);
    expect((await screen.findByRole("region", { name: "New broadcast" })).textContent).toContain("Broadcasts come with the Growth plan and above");
    expect(screen.queryByRole("form", { name: "New broadcast" })).toBeNull();
    unmount();

    identity.limits = planRows.free;
    data["/api/links"] = [link];
    render(<TrackedLinksPanel />);
    await screen.findByText("/r/sale");
    expect(screen.getByText("Tracked links come with the Creator plan and above")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New link" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete /r/sale" })).toBeTruthy();
  });

  it("names the plan on Export CSV and opens Billing", () => {
    identity.limits = planRows.creator;
    render(<ExportCsvButton href="/api/contacts/export" />);
    const button = screen.getByRole("link", { name: "Export CSV (Growth plan)" });
    expect(button.getAttribute("href")).toBe("/settings?section=billing");
    expect(button.hasAttribute("download")).toBe(false);
  });

  it("shows every form while the plan is not known yet", async () => {
    identity.limits = null;
    render(<SequencesScreen />);
    expect(await screen.findByLabelText("Sequence name")).toBeTruthy();
  });

  it("names the owner, who can change the plan, to everyone else", async () => {
    identity.role = "ADMIN";
    render(<SequencesScreen />);
    const notice = await screen.findByRole("region", { name: "New sequence" });
    expect(await within(notice).findByRole("link", { name: "owner@acme.test" })).toBeTruthy();
    expect(notice.textContent).toContain("Ask the workspace owner, owner@acme.test, to change the plan.");
    expect(within(notice).queryByRole("link", { name: "See plans" })).toBeNull();
  });
});

describe("a full plan", () => {
  const five = ["1", "2", "3", "4", "5"].map(automation);

  it("says so before a new automation is written", async () => {
    data["/api/automations"] = five;
    const { unmount } = render(<NewAutomationBuilder />);
    expect((await screen.findByText("Your plan allows 5 automations, and you have 5")).closest(".blocked-notice")!.textContent)
      .toContain("The Creator plan allows 20. You can also delete one you no longer need.");
    expect(screen.queryByLabelText("Automation name")).toBeNull();
    unmount();

    render(<QuickAutomationScreen />);
    expect(await screen.findByText("Your plan allows 5 automations, and you have 5")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Choose a Reel" })).toBeNull();
  });

  it("never takes away what is already being written", async () => {
    let arrive: (() => void) | undefined;
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input) !== "/api/automations") return Response.json({ data: [] });
      await new Promise<void>((resolve) => { arrive = resolve; });
      return Response.json({ data: five });
    });
    render(<NewAutomationBuilder />);
    fireEvent.change(await screen.findByLabelText("Automation name"), { target: { value: "Diwali offer" } });
    await waitFor(() => expect(arrive).toBeTruthy());
    await act(async () => { arrive!(); });
    expect((screen.getByLabelText("Automation name") as HTMLInputElement).value).toBe("Diwali offer");
  });

  it("says why no further account can be connected once no plan has room for one, and what helps", async () => {
    const accounts = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `c${index}`, igUserId: `ig_${index}`, username: `shop_${index}`, status: "CONNECTED", connectedAt: "2026-12-01T10:00:00.000Z" }));
    identity.limits = planRows.agency;
    data["/api/meta/connection"] = accounts(10);
    const { unmount } = render(<SettingsScreen />);
    expect(await screen.findByText("10 accounts replying to comments and direct messages. Your plan allows 10 Instagram accounts, and you have 10. To connect another, disconnect one first.")).toBeTruthy();
    expect(screen.queryByText(/Connect another account/)).toBeNull();
    unmount();

    // With a bigger plan on sale the button says so itself.
    clearWorkspaceDataCache();
    identity.limits = planRows.growth;
    data["/api/meta/connection"] = accounts(5);
    render(<SettingsScreen />);
    expect(await screen.findByRole("link", { name: "Connect another account (Agency plan)" })).toBeTruthy();
    expect(screen.getByText("5 accounts replying to comments and direct messages")).toBeTruthy();
  });

  it("explains a refused copy in a sentence with a link", async () => {
    data["/api/automations"] = five;
    answers["POST /api/automations/1/duplicate"] = () => Response.json({ error: "limit_reached", capability: "automations", used: 5, limit: 5 }, { status: 409 });
    render(<AutomationsScreen />);
    fireEvent.click(await screen.findByRole("button", { name: "More actions for Reply 1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Duplicate Reply 1" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your plan allows 5 automations, and you have 5. The Creator plan allows 20: see Billing, or delete one you no longer need.");
    expect(within(alert).getByRole("link", { name: "Billing" }).getAttribute("href")).toBe("/settings?section=billing");
  });
});

describe("a member", () => {
  beforeEach(() => {
    identity.role = "MEMBER";
    identity.limits = planRows.agency;
  });

  it("sees who can send broadcasts instead of a form, and no Cancel", async () => {
    data["/api/broadcasts"] = [broadcast];
    render(<BroadcastsScreen />);
    await screen.findByText("Offer");
    const notice = screen.getByRole("region", { name: "New broadcast" });
    expect(notice.textContent).toContain("Only workspace owners and admins can send broadcasts");
    expect(await within(notice).findByRole("link", { name: "owner@acme.test" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
  });

  it("gets no buttons for exporting and deleting, which the server refuses", async () => {
    data["/api/sequences"] = [sequence];
    data["/api/links"] = [link];
    data["/api/automations"] = [automation("1")];
    data["/api/contacts"] = { contacts: [], counts: {} };
    const contacts = render(<ContactsScreen />);
    expect(screen.queryByRole("link", { name: /export csv/i })).toBeNull();
    contacts.unmount();

    const sequences = render(<SequencesScreen />);
    await screen.findByRole("button", { name: "Edit Welcome" });
    expect(screen.queryByRole("button", { name: "Delete Welcome" })).toBeNull();
    expect(screen.getByLabelText("Sequence name")).toBeTruthy();
    sequences.unmount();

    const links = render(<TrackedLinksPanel />);
    await screen.findByText("/r/sale");
    expect(screen.getByRole("button", { name: "New link" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete /r/sale" })).toBeNull();
    links.unmount();

    const list = render(<AutomationsScreen />);
    fireEvent.click(await screen.findByRole("button", { name: "More actions for Reply 1" }));
    expect(await screen.findByRole("menuitem", { name: "Duplicate Reply 1" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Delete Reply 1" })).toBeNull();
    list.unmount();

    render(<AutomationDetailFrame automationId="1" initialAutomation={automation("1")}>{null}</AutomationDetailFrame>);
    expect(screen.queryByRole("link", { name: /export csv/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More actions for Reply 1" }));
    expect(await screen.findByRole("menuitem", { name: "Duplicate" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Delete Reply 1" })).toBeNull();
  });
});

describe("Export CSV", () => {
  const press = () => fireEvent.click(screen.getByRole("link", { name: "Export CSV" }));

  beforeEach(() => {
    identity.limits = planRows.growth;
    render(<ExportCsvButton href="/api/contacts/export" />);
  });

  it("saves the file under the server's name", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const saved: string[] = [];
    const revoked = vi.fn();
    Object.assign(URL, { createObjectURL: () => "blob:file", revokeObjectURL: revoked });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(`${this.href} ${this.download}`); });
    answers["GET /api/contacts/export"] = () => new Response("a,b", { headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="linkar-contacts.csv"' } });
    press();
    await waitFor(() => expect(saved).toEqual(["blob:file linkar-contacts.csv"]));
    // A phone may first ask whether to download.
    expect(revoked).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(revoked).toHaveBeenCalledWith("blob:file");
    click.mockRestore();
  });

  it("says why the server refused", async () => {
    answers["GET /api/contacts/export"] = () => new Response("Too many exports. Try again in a few minutes.", { status: 429 });
    press();
    expect((await screen.findByRole("alert")).textContent).toContain("Too many exports. Try again in a few minutes.");

    answers["GET /api/contacts/export"] = () => Response.json({ error: "entitlement_required", capability: "exports" }, { status: 403 });
    press();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("CSV exports come with the Growth plan and above. See Billing."));
  });

  it("never shows a page of code from a broken answer", async () => {
    answers["GET /api/contacts/export"] = () => new Response("<html>Bad gateway</html>", { status: 502 });
    press();
    expect((await screen.findByRole("alert")).textContent).toContain("Could not export this. Try again in a moment.");
  });

  it("leaves opening it in a new tab to the browser", () => {
    const link = screen.getByRole("link", { name: "Export CSV" });
    expect(link.getAttribute("href")).toBe("/api/contacts/export");
    document.addEventListener("click", (event) => event.preventDefault(), { once: true });
    fireEvent.click(link, { metaKey: true });
    expect(calls).toEqual([]);
  });
});

describe("Settings", () => {
  const account = { id: "ig_1", igUserId: "17", username: "acme", status: "CONNECTED", connectedAt: "2026-12-01T10:00:00.000Z" };
  const open = async (role: string, connections: unknown[]) => {
    data["/api/meta/connection"] = connections;
    data["/api/workspace/bootstrap"] = { email: "me@acme.test", role, plan: "free", mode: "configured" };
    await act(async () => { render(<SettingsScreen />); });
    return screen.findByRole("region", { name: "Instagram" });
  };

  it("offers a member no Connect, Reconnect or Disconnect", async () => {
    identity.role = "MEMBER";
    const card = await open("MEMBER", [account]);
    await within(card).findByText("@acme");
    expect(within(card).queryByRole("link", { name: /connect/i })).toBeNull();
    expect(within(card).queryByRole("button", { name: /disconnect/i })).toBeNull();
    cleanup();
    clearWorkspaceDataCache();

    const empty = await open("MEMBER", []);
    await within(empty).findByText("No account connected");
    expect(empty.textContent).toContain("Only workspace owners and admins can connect Instagram.");
    expect(within(empty).queryByRole("link", { name: /connect instagram/i })).toBeNull();
  });

  it("names the plan with room for another account, and keeps Reconnect", async () => {
    const card = await open("OWNER", [account]);
    expect((await within(card).findByRole("link", { name: "Connect another account (Creator plan)" })).getAttribute("href")).toBe("/settings?section=billing");
    expect(within(card).getByRole("link", { name: "Reconnect" }).getAttribute("href")).toBe("/api/meta/oauth/start?reconnect=ig_1");
    expect(within(card).getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("says before an address is typed that the plan has no teammates", async () => {
    vi.mocked(fetch).mockImplementation(async (input) => Response.json(String(input).startsWith("/api/team/invitations")
      ? { members: [{ email: "me@acme.test", role: "OWNER" }], invitations: [] }
      : { data: [] }));
    await act(async () => { render(<SettingsScreen />); });
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    expect((await screen.findByRole("region", { name: "Invite a teammate" })).textContent).toContain("Teammates come with the Creator plan and above");
    expect(screen.queryByLabelText("Email address")).toBeNull();
  });
});
