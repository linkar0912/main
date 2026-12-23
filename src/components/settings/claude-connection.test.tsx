// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerConfirm } from "@/src/test/answer-confirm";
import { noAnswer } from "@/src/test/no-answer";
import type { WorkspaceKeySummary } from "@/src/lib/workspace-mcp/keys";
import { ClaudeSettings } from "./claude-connection";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const at = (days: number) => new Date(NOW + days * DAY).toISOString();
const ADDRESS = "https://app.example.com/api/mcp";
const TOKEN = "lkapp_this-is-not-a-real-key";
const COMMAND = `claude mcp add --transport http --scope user linkar ${ADDRESS} --header "Authorization: Bearer ${TOKEN}"`;
const FORGET = "claude mcp remove linkar --scope user";

const you = { email: "sam@example.com", you: true };
const priya = { email: "priya@example.com", you: false };
const key = (over: Partial<WorkspaceKeySummary> = {}): WorkspaceKeySummary => ({
  id: "key_1", label: "Claude on my computer", canWrite: true, tokenPrefix: "lkapp_this-i", createdAt: at(-3), expiresAt: at(87), lastUsedAt: null, status: "ACTIVE", owner: you, ...over,
});

type Reply = { status?: number; body?: unknown } | "none";
type Request = { method: string; url: string; body?: unknown };

/** The key routes. `keys` is what a list request answers with, and can change on the way. */
function server({ keys = [], seesAll = false, list, post, remove }: {
  keys?: WorkspaceKeySummary[];
  seesAll?: boolean;
  list?: () => Reply | undefined;
  post?: () => Reply;
  remove?: (id: string) => Reply;
} = {}) {
  const requests: Request[] = [];
  const state = { keys, requests };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const [url, method] = [String(input), init?.method ?? "GET"];
    requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const id = url.replace("/api/workspace/mcp-keys", "").slice(1);
    const reply = method === "POST"
      ? post?.() ?? { status: 201, body: { data: { key: key({ id: "key_new", createdAt: at(0), expiresAt: at(90) }), token: TOKEN } } }
      : method === "DELETE"
        ? remove?.(id) ?? { body: { data: { ...state.keys.find((row) => row.id === id), status: "REVOKED" } } }
        : list?.() ?? { body: { data: { address: ADDRESS, days: [30, 90, 365], seesAll, keys: state.keys } } };
    if (reply === "none") return noAnswer(init);
    const { status = 200, body } = reply;
    // An answer without a body is cut off half way, or is not JSON at all.
    return { ok: status < 400, status, json: async () => { if (body === undefined) throw new SyntaxError("Unexpected end of JSON input"); return body; } } as Response;
  }));
  return state;
}

const open = () => act(async () => { render(<ClaudeSettings back={null} />); });
const press = (name: string | RegExp, within_ = screen as Pick<typeof screen, "getByRole">) => act(async () => { fireEvent.click(within_.getByRole("button", { name })); });
const makeKey = () => act(async () => { fireEvent.submit(screen.getByRole("button", { name: "Make a key" }).closest("form")!); });
const panel = () => screen.queryByRole("group", { name: "Your key is ready" });
const row = (text: string | RegExp) => screen.getByText(text).closest("li")!;

let written: string[];
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  written = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async (text: string) => { written.push(text); }) } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("Settings > Claude: what it is for", () => {
  it("shows three things to ask while the keys are still loading, and copies one", async () => {
    server({ list: () => "none" });
    await open();

    expect(screen.getByRole("heading", { name: "Claude" })).toBeTruthy();
    expect(screen.getByLabelText("Loading your keys").getAttribute("aria-busy")).toBe("true");
    expect(within(screen.getByRole("region", { name: "What you can ask" })).getAllByRole("button")).toHaveLength(3);

    await press("Copy “The same automation for your other reels”");
    expect(written).toEqual(["Take the automation of my latest reel and make the same one for each of my other reels, each with its own link."]);
    const button = screen.getByRole("button", { name: "Copied “The same automation for your other reels”" });
    // The others were not copied, and after a moment this one can be copied again.
    expect(screen.getAllByRole("button", { name: /^Copy “/ })).toHaveLength(2);
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(button.textContent).toBe("Copy “The same automation for your other reels”");
  });

  it("says when the keys cannot be read, and reads them again", async () => {
    let failing: Reply | undefined = "none";
    server({ list: () => failing });
    await open();
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(screen.getByRole("alert").textContent).toContain("Could not load your keys. Check your connection and try again.");
    expect(screen.queryByRole("button", { name: "Make a key" })).toBeNull();

    failing = { status: 500, body: { error: "internal_error" } };
    await press("Retry");
    expect(screen.getByRole("alert").textContent).toContain("Could not load your keys. Try again in a moment.");

    failing = undefined;
    await press("Retry");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Make a key" })).toBeTruthy();
    expect(screen.getByText("No keys yet")).toBeTruthy();
  });

  it.each([
    [401, "Unauthorized", "You’ve been signed out. Sign in again to carry on."],
    [403, "forbidden", "You no longer have access to this workspace."],
  ])("explains a %i in words", async (status, error, sentence) => {
    server({ list: () => ({ status, body: { error } }) });
    await open();
    expect(screen.getByRole("alert").textContent).toContain(sentence);
  });

  it("says what is needed first, and where to get it", async () => {
    server();
    await open();
    for (const [name, href] of [["Get Claude Code", "https://claude.com/claude-code"], ["Their guide starts from zero", "https://code.claude.com/docs/en/terminal-guide"]]) {
      const link = screen.getByRole("link", { name });
      expect([link.getAttribute("href"), link.getAttribute("target")]).toEqual([href, "_blank"]);
    }
    expect(screen.getByRole("link", { name: "Step by step in Help" }).getAttribute("href")).toBe("/help?topic=claude");
  });
});

describe("Settings > Claude: making a key", () => {
  it("fills in a name that no working key of theirs has, 90 days, and the date that is", async () => {
    server({
      seesAll: true,
      keys: [
        key(),
        key({ id: "key_2", label: "claude on my computer 2", status: "REVOKED" }),
        key({ id: "key_3", label: "Claude on my computer 3", owner: priya }),
      ],
    });
    await open();
    expect((screen.getByLabelText("Name of the key") as HTMLInputElement).value).toBe("Claude on my computer 2");
    expect((screen.getByRole("radio", { name: /^Look and make changes/ }) as HTMLInputElement).checked).toBe(true);
    const days = screen.getByLabelText("How long the key works") as HTMLSelectElement;
    expect([days.value, [...days.options].map((option) => option.text)]).toEqual(["90", ["30 days", "90 days", "365 days"]]);
    expect(screen.getByText("Until 23 Mar 2027. After that you make a new one.")).toBeTruthy();
    fireEvent.change(days, { target: { value: "365" } });
    expect(screen.getByText("Until 23 Dec 2027. After that you make a new one.")).toBeTruthy();
  });

  it("shows the key once, inside the command to paste, and keeps it nowhere", async () => {
    const { requests } = server();
    await open();
    fireEvent.change(screen.getByLabelText("Name of the key"), { target: { value: "  My laptop " } });
    fireEvent.click(screen.getByRole("radio", { name: /^Look only/ }));
    fireEvent.change(screen.getByLabelText("How long the key works"), { target: { value: "30" } });
    await makeKey();
    expect(requests.at(-1)).toEqual({ method: "POST", url: "/api/workspace/mcp-keys", body: { label: "My laptop", canWrite: false, days: 30 } });

    // It takes the place of the form, so that no second key is made over it.
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Your key is ready" }));
    expect(screen.queryByRole("button", { name: "Make a key" })).toBeNull();
    expect(panel()!.textContent).toContain("it is not shown again");
    expect(within(screen.getByRole("region", { name: "Your keys" })).getByText("Claude on my computer")).toBeTruthy();

    await press("Copy command");
    expect(written).toEqual([COMMAND]);
    expect(within(panel()!).getByText(COMMAND)).toBeTruthy();

    await press("Done");
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Your keys" }));
    expect(screen.getByRole("button", { name: "Make a key" })).toBeTruthy();
    const kept = [document.documentElement.outerHTML, window.location.href, JSON.stringify(window.history.state), JSON.stringify({ ...window.localStorage, ...window.sessionStorage }), document.cookie];
    expect(kept.join("\n")).not.toContain(TOKEN);
  });

  it("says what a key can do when somebody else has it", async () => {
    server({ post: () => ({ status: 201, body: { data: { key: key({ canWrite: false, expiresAt: at(30) }), token: TOKEN } } }) });
    await open();
    await makeKey();
    expect(panel()!.textContent).toContain("Treat it like a password: until 22 Jan 2027, anybody who has it can look around in this workspace as you.");
  });

  it("asks before Done closes a key that was not copied, and not once it was", async () => {
    server();
    await open();
    await makeKey();
    // The address alone is not the key.
    await press("Copy address");
    await press("Done");
    const question = screen.getByRole("group", { name: "Confirm closing without the key" });
    await press("Keep it open", within(question));
    expect(panel()).toBeTruthy();

    await press("Done");
    await press("Close without copying");
    expect(panel()).toBeNull();

    await makeKey();
    await press("Copy key");
    expect(written.at(-1)).toBe(TOKEN);
    await press("Done");
    expect(panel()).toBeNull();
  });

  it("selects the command where the browser does not let it copy, and notices when they copy it by hand", async () => {
    server();
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error("blocked"));
    await open();
    await makeKey();
    await press("Copy command");
    expect(window.getSelection()!.toString()).toBe(COMMAND);
    expect(within(panel()!).getByText("Your browser did not let us copy it. Copy the selected text yourself.")).toBeTruthy();
    await press("Done");
    expect(screen.getByRole("group", { name: "Confirm closing without the key" })).toBeTruthy();

    window.getSelection()!.selectAllChildren(screen.getByText(COMMAND));
    fireEvent.copy(screen.getByText(COMMAND));
    expect(screen.queryByRole("group", { name: "Confirm closing without the key" })).toBeNull();
    await press("Done");
    expect(panel()).toBeNull();
  });

  it("asks on the way out until the key was copied", async () => {
    server();
    await open();
    const reload = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(reload()).toBe(false);
    await makeKey();
    expect(reload()).toBe(true);
    const confirm = answerConfirm(false);
    expect(fireEvent.click(screen.getByRole("link", { name: "Step by step in Help" }))).toBe(false);
    expect(confirm).toHaveBeenCalledWith("You have not copied your new key yet, and it is not shown again. Leave without it?");
    await press("Copy command");
    expect(reload()).toBe(false);
  });

  it("does not come back with the page when the browser keeps it", async () => {
    server();
    await open();
    await makeKey();
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(panel()).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it("clears an old connection first for someone who had a key, and folds that away for the others", async () => {
    const steps = () => [...panel()!.querySelectorAll("ol code")].map((code) => code.textContent);
    const state = server({ seesAll: true, keys: [key({ id: "key_other", owner: priya })] });
    await open();
    await makeKey();
    expect(steps()).toEqual([COMMAND]);
    // A key of another workspace is not in this list, and Claude Code refuses the second one.
    const folded = within(screen.getByText("Does it say that linkar already exists?").closest("details")!);
    expect(folded.getByText(FORGET)).toBeTruthy();
    cleanup();

    state.keys = [key({ status: "EXPIRED" })];
    await open();
    await makeKey();
    expect(steps()).toEqual([FORGET, COMMAND]);
    expect(screen.queryByText("Does it say that linkar already exists?")).toBeNull();
    await press("Copy line");
    expect(written).toEqual([FORGET]);
    // That is not the key.
    await press("Done");
    expect(screen.getByRole("group", { name: "Confirm closing without the key" })).toBeTruthy();
  });

  it.each([
    [400, "Give the key a name of 2 to 60 characters and choose how long it works."],
    [409, "You already have 10 working keys in this workspace. End one you no longer use first."],
  ])("shows the reason for a %i and keeps what they filled in", async (status, sentence) => {
    const { requests } = server({ post: () => ({ status, body: { error: sentence } }) });
    await open();
    fireEvent.change(screen.getByLabelText("Name of the key"), { target: { value: "Laptop" } });
    await makeKey();
    expect(screen.getByRole("alert").textContent).toBe(sentence);
    expect((screen.getByLabelText("Name of the key") as HTMLInputElement).value).toBe("Laptop");
    expect(requests.filter(({ method }) => method === "GET")).toHaveLength(1);
  });

  it.each([
    ["no answer comes", "none", "No answer came back, so the key may have been made without being shown to you."],
    ["the server fails", { status: 502 }, "Something went wrong, so the key may have been made without being shown to you."],
    ["the answer is cut off", { status: 201 }, "Something went wrong, so the key may have been made without being shown to you."],
  ] as [string, Reply, string][])("reads the list again when %s, because the key may be there", async (_when, reply, sentence) => {
    const state = server({ post: () => { state.keys = [key({ id: "key_unseen", createdAt: at(0) })]; return reply; } });
    await open();
    expect(screen.getByText("No keys yet")).toBeTruthy();
    await makeKey();
    if (reply === "none") {
      expect(screen.getByRole("button", { name: "Making…" })).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(16_000));
    }
    expect(screen.getByRole("alert").textContent).toBe(`${sentence} If there is a new one in the list below, end it and make another.`);
    expect(panel()).toBeNull();
    expect(within(row("Claude on my computer")).getByText(/never used/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a key" })).toBeTruthy();
  });

  it("keeps the list on screen while it is read again, and when that fails", async () => {
    let reading: Reply | undefined;
    server({ keys: [key({ label: "Laptop" })], post: () => ({ status: 503 }), list: () => reading });
    await open();
    reading = "none";
    await makeKey();
    expect(screen.getByText("Reading the list again…")).toBeTruthy();
    expect(row("Laptop")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(row("Laptop")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Your keys" })).getByRole("alert").textContent).toContain("Could not load your keys.");
    reading = undefined;
    await press("Retry");
    expect(within(screen.getByRole("region", { name: "Your keys" })).queryByRole("alert")).toBeNull();
  });
});

describe("Settings > Claude: the list of keys", () => {
  it("says of each key what it may do, how long, when it was used and how it stands", async () => {
    server({
      keys: [
        key({ id: "a", label: "Working one", lastUsedAt: new Date(NOW - 5 * 60_000).toISOString() }),
        key({ id: "b", label: "Nearly over", canWrite: false, expiresAt: at(6) }),
        key({ id: "c", label: "Signed out one", status: "SIGNED_OUT" }),
        key({ id: "d", label: "Old one", status: "EXPIRED", createdAt: at(-40), expiresAt: at(-10) }),
        key({ id: "e", label: "Ended one", status: "REVOKED" }),
      ],
    });
    await open();
    const said = (label: string) => [...row(label).querySelectorAll("small, .status-chip")].map((part) => part.textContent);
    expect(said("Working one")).toEqual(["Look and make changes", "Made 20 Dec 2026, works until 20 Mar 2027, last used 5 minutes ago", "Working"]);
    expect(said("Nearly over")).toEqual(["Look only", "Made 20 Dec 2026, works until 29 Dec 2026, never used", "Runs out soon"]);
    expect(said("Signed out one")).toEqual(["Look and make changes", "Made 20 Dec 2026, ended by signing out everywhere, never used", "Ended"]);
    expect(said("Old one")).toEqual(["Look and make changes", "Made 13 Nov 2026, worked until 13 Dec 2026, never used", "Run out"]);
    expect(said("Ended one")).toEqual(["Look and make changes", "Made 20 Dec 2026, never used", "Ended"]);
    // Only a key that works can be ended.
    expect(screen.getAllByRole("button", { name: /^End / }).map((button) => button.getAttribute("aria-label"))).toEqual(["End Working one", "End Nearly over"]);
  });

  it("shows owners and admins whose key it is, and members only their own", async () => {
    server({ seesAll: true, keys: [key(), key({ id: "key_2", owner: priya })] });
    await open();
    const list = screen.getByRole("region", { name: "Keys in this workspace" });
    expect(within(list).getByText("Look and make changes, yours")).toBeTruthy();
    expect(within(list).getByText("Look and make changes, priya@example.com")).toBeTruthy();
    // Both have the suggested name, so the buttons say whose they end.
    expect(within(list).getByRole("button", { name: "End Claude on my computer of priya@example.com" })).toBeTruthy();
    cleanup();

    server({ keys: [key()] });
    await open();
    expect(within(screen.getByRole("region", { name: "Your keys" })).getByText("Look and make changes")).toBeTruthy();
  });

  it("ends a key after a question, and says so", async () => {
    const { requests } = server({ seesAll: true, keys: [key({ id: "key/2", label: "Old laptop", owner: priya })] });
    await open();
    await press("End Old laptop of priya@example.com");
    const question = screen.getByRole("group", { name: "Confirm ending Old laptop of priya@example.com" });
    expect(question.textContent).toContain("End Old laptop of priya@example.com?");
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(requests.some(({ method }) => method === "DELETE")).toBe(false);

    await press("Cancel", within(question));
    expect(screen.queryByRole("group", { name: /Confirm ending/ })).toBeNull();

    await press("End Old laptop of priya@example.com");
    // The stub answers with the key as it was found under its address.
    vi.mocked(fetch).mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: key({ id: "key/2", label: "Old laptop", owner: priya, status: "REVOKED" }) }) } as Response);
    await press("End key");
    expect(vi.mocked(fetch).mock.calls.at(-1)![0]).toBe("/api/workspace/mcp-keys/key%2F2");
    expect(within(row("Old laptop")).getByText("Ended")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^End / })).toBeNull();
    expect(screen.getByText("Old laptop has ended.").getAttribute("role")).toBe("status");
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Keys in this workspace" }));
  });

  it("takes the new key off the screen when that key is ended", async () => {
    const state = server({ post: () => { const made = key({ id: "key_new", label: "New one" }); state.keys = [made]; return { status: 201, body: { data: { key: made, token: TOKEN } } }; } });
    await open();
    await makeKey();
    await press("End New one");
    await press("End key");
    expect(panel()).toBeNull();
    expect(within(row("New one")).getByText("Ended")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it("reads the list again when the key is not there any more", async () => {
    const state = server({ keys: [key({ label: "Gone" })], remove: () => { state.keys = []; return { status: 404, body: { error: "This key does not exist any more." } }; } });
    await open();
    await press("End Gone");
    await press("End key");
    expect(screen.getByRole("alert").textContent).toBe("This key does not exist any more.");
    expect(screen.queryByText("Gone")).toBeNull();
    expect(screen.getByText("No keys yet")).toBeTruthy();
  });

  it.each([
    ["none", "No answer came back, so the key may still work. Check your connection and try again."],
    [{ status: 500, body: { error: "internal_error" } }, "Could not end the key, so it may still work. Try again in a moment."],
  ] as [Reply, string][])("never says that a key has ended when nobody knows", async (reply, sentence) => {
    server({ keys: [key()], remove: () => reply });
    await open();
    await press("End Claude on my computer");
    await press("End key");
    if (reply === "none") await act(() => vi.advanceTimersByTimeAsync(16_000));
    expect(within(row("Claude on my computer")).getByRole("alert").textContent).toBe(sentence);
    expect(within(row("Claude on my computer")).getByText("Working")).toBeTruthy();
    expect(screen.getByRole("button", { name: "End Claude on my computer" })).toBeTruthy();
  });
});
