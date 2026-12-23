// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPrivateMemory } from "@/src/lib/client/private-memory";
import { fakeInbox, json, message, person } from "@/src/test/fake-inbox";
import { phoneMatchMedia, pressBack, settled, useRouter } from "@/src/test/next-navigation";
import { INBOX_LIVE_REFRESH_MS, InstagramInbox } from "./instagram-inbox";
import { InboxWorkspace } from "./inbox-workspace";

vi.mock("next/navigation", () => import("@/src/test/next-navigation"));

const open = (name: string) => fireEvent.click(screen.getByRole("button", { name: `Open conversation with @${name}` }));
const box = (name: string) => screen.findByRole<HTMLTextAreaElement>("textbox", { name: `Message @${name}` });
const type = async (name: string, text: string) => fireEvent.change(await box(name), { target: { value: text } });
async function send(name: string, text: string) {
  await type(name, text);
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
}
const listed = (name: string) => screen.findByRole("button", { name: `Open conversation with @${name}` });
const row = (name: string) => screen.getByRole("button", { name: `Open conversation with @${name}` });
const isConversation = (id: string) => ({ url, method }: { url: string; method: string }) => method === "GET" && url.startsWith(`/api/inbox/${id}`);

function twoPeople() {
  return fakeInbox([person("asha"), person("ravi")], {
    asha: { messages: [message("a2", "Is my refund on the way?")], nextCursor: "asha_older" },
    ravi: { messages: [message("r2", "Do you deliver on Sunday?")], nextCursor: "ravi_older" },
  });
}

beforeEach(() => { window.history.replaceState({}, "", "/activity"); });
afterEach(() => {
  cleanup();
  forgetPrivateMemory();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("answers that arrive for a conversation that is not open any more", () => {
  it("never puts older messages of one person into the conversation of another", async () => {
    const server = twoPeople();
    server.pages.asha_older = { messages: [message("a1", "My card ends in 4242", { at: "2026-12-20T10:00:00.000Z" })], nextCursor: "asha_oldest" };
    server.pages.ravi_older = { messages: [message("r1", "Hi, I am Ravi", { at: "2026-12-20T10:00:00.000Z" })] };
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await screen.findByText("Is my refund on the way?");
    server.hold = ({ url }) => url.includes("asha_older");
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));

    open("ravi");
    await screen.findByText("Do you deliver on Sunday?");
    await server.held[0].answer();
    expect(screen.queryByText("My card ends in 4242")).toBeNull();
    // Not even asked for any longer, and nothing here waits for it.
    expect(server.held[0].signal?.aborted).toBe(true);
    const earlier = screen.getByRole<HTMLButtonElement>("button", { name: "Load earlier messages" });
    expect([earlier.disabled, earlier.textContent]).toEqual([false, "Load earlier messages"]);
    fireEvent.click(earlier);
    expect(await screen.findByText("Hi, I am Ravi")).toBeTruthy();
    // The place to go on from is Ravi's own: there is nothing older.
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
    expect(server.requests.filter(({ url }) => url.startsWith("/api/inbox/ravi?cursor=")).map(({ url }) => url)).toEqual(["/api/inbox/ravi?cursor=ravi_older"]);
  });

  it("shows the person who was picked last, in whatever order the answers come", async () => {
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    server.hold = ({ url, method }) => method === "GET" && url.startsWith("/api/inbox/");
    open("asha");
    open("ravi");
    const [asha, ravi] = server.held;
    await ravi.answer();
    await asha.answer();
    expect(screen.getByText("Do you deliver on Sunday?")).toBeTruthy();
    expect(screen.queryByText("Is my refund on the way?")).toBeNull();
    expect((await box("ravi"))).toBeTruthy();

    // Back to the first one: a new opening, so its first answer still cannot count.
    open("asha");
    expect(screen.queryByText("Do you deliver on Sunday?")).toBeNull();
    expect(screen.getByLabelText("Loading conversation")).toBeTruthy();
    await server.held[2].answer();
    expect(screen.getByText("Is my refund on the way?")).toBeTruthy();
  });

  it("drops a live check that was asked for the conversation before", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await screen.findByText("Is my refund on the way?");
    server.hold = isConversation("asha");
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    expect(server.held).toHaveLength(1);
    open("ravi");
    await screen.findByText("Do you deliver on Sunday?");
    server.conversations.asha.messages = [message("a3", "Please do not tell my family")];
    await server.held[0].answer();
    expect(screen.queryByText("Please do not tell my family")).toBeNull();
    expect(document.querySelector(".ibx-live-announcement")?.textContent).toBe("");
  });

  it("does not mark a conversation as read that was left before it loaded", async () => {
    const server = twoPeople();
    server.people[0].unread = true;
    const { unmount } = render(<InstagramInbox />);
    await listed("asha");
    server.hold = isConversation("asha");
    open("asha");
    unmount();
    await server.held[0].answer();
    expect(server.sent("PATCH")).toEqual([]);
  });

  it("keeps getting new messages after going back, or searching, while a conversation loads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    server.hold = isConversation("asha");

    open("asha");
    fireEvent.click(screen.getByRole("button", { name: "Back to contacts" }));
    server.people = [person("meera"), ...server.people];
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    expect(await listed("meera")).toBeTruthy();

    open("asha");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search contacts" }), { target: { value: "hello" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    server.people = [person("kabir"), ...server.people];
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    expect(await listed("kabir")).toBeTruthy();

    // It does not even wait for the conversation that is still loading.
    open("asha");
    server.people = [person("zoya"), ...server.people];
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    expect(await listed("zoya")).toBeTruthy();
  });

  it("says so when a conversation does not load, and tries again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    let answer: Response | undefined = json({ error: "Could not load conversation" }, 500);
    server.override = (request) => isConversation("asha")(request) ? answer?.clone() : undefined;
    open("asha");
    expect((await screen.findByRole("alert")).textContent).toContain("This conversation didn’t load.");
    expect(screen.queryByText("No messages with this contact yet.")).toBeNull();
    answer = undefined;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Is my refund on the way?")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // An answer that never comes ends the wait as well.
    server.hold = isConversation("ravi");
    open("ravi");
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect((await screen.findByRole("alert")).textContent).toContain("Check your connection");
    expect(screen.queryByLabelText("Loading conversation")).toBeNull();
    // The next live check brings it back by itself.
    server.hold = () => false;
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    expect(await screen.findByText("Do you deliver on Sunday?")).toBeTruthy();
  });

  it("takes over what happened to a message since: taken back, or answered in the Instagram app", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    server.conversations.asha.messages = [
      message("a1", "Sent a photo", { attachment: { type: "image", label: "Sent a photo", url: "https://lookaside.fbsbx.com/card" } }),
      message("a2", "My card ends in 4242"),
    ];
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    expect(await screen.findByText("My card ends in 4242")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Sent a photo" })).toBeTruthy();

    server.conversations.asha.messages = [
      message("a1", "Message deleted"),
      message("a2", "Message deleted"),
      message("o1", "It ships today", { direction: "outbound", status: "sent", at: "2026-12-22T10:01:00.000Z" }),
    ];
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    expect(await screen.findAllByText("Message deleted")).toHaveLength(2);
    expect(screen.queryByText("My card ends in 4242")).toBeNull();
    expect(screen.queryByRole("img", { name: "Sent a photo" })).toBeNull();
    expect(screen.getByText("It ships today")).toBeTruthy();
  });

  it("starts the conversation again when more was missed than one page holds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await screen.findByText("Is my refund on the way?");
    server.conversations.asha = { messages: [message("a90", "Day three without an answer", { at: "2026-12-25T10:00:00.000Z" })], nextCursor: "asha_89" };
    server.pages.asha_89 = { messages: [message("a89", "Day two", { at: "2026-12-24T10:00:00.000Z" })] };
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    await screen.findByText("Day three without an answer");
    // What is on screen has no silent gap; "earlier" goes on from the new page.
    expect(screen.queryByText("Is my refund on the way?")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    expect(await screen.findByText("Day two")).toBeTruthy();
  });
});

describe("the list under a filter", () => {
  it("does not stay on “Loading…” after switching the filter, and drops the late answer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    server.list = (query) => query.get("unread") ? { contacts: [person("asha", { unread: true })], nextCursor: "unread_2" } : { contacts: server.people, nextCursor: "all_2" };
    server.pages.all_2 = { contacts: [person("older_one")] };
    render(<InstagramInbox />);
    await listed("ravi");
    // Seen a moment ago, so switching to it needs no request.
    fireEvent.click(screen.getByRole("button", { name: "Unread" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /with @ravi/ })).toBeNull());
    await listed("asha");
    fireEvent.click(screen.getByRole("button", { name: "Unread" }));
    await listed("ravi");

    server.hold = ({ url }) => url.includes("cursor=");
    const more = () => screen.getByRole<HTMLButtonElement>("button", { name: "Load more conversations" });
    fireEvent.click(more());
    expect(more().textContent).toBe("Loading…");
    fireEvent.click(screen.getByRole("button", { name: "Unread" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /with @ravi/ })).toBeNull());
    expect([more().textContent, more().disabled]).toEqual(["Load more", false]);
    await server.held[0].answer();
    expect(screen.queryByRole("button", { name: /with @older_one/ })).toBeNull();

    // And new messages keep coming.
    server.list = () => ({ contacts: [person("meera", { unread: true }), person("asha", { unread: true })], nextCursor: "unread_2" });
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    expect(await listed("meera")).toBeTruthy();
  });

  it("shows the answer to the last search, not to the slowest one", async () => {
    const server = twoPeople();
    server.list = (query) => ({ contacts: query.get("query") ? server.people.filter(({ id }) => id.startsWith(query.get("query")!)) : server.people });
    render(<InstagramInbox />);
    await listed("asha");
    server.hold = ({ url }) => url.includes("query=");
    const search = screen.getByRole("searchbox", { name: "Search contacts" });
    fireEvent.change(search, { target: { value: "a" } });
    await waitFor(() => expect(server.held).toHaveLength(1));
    fireEvent.change(search, { target: { value: "r" } });
    await waitFor(() => expect(server.held).toHaveLength(2));
    await server.held[1].answer();
    await server.held[0].answer();
    expect(await listed("ravi")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /with @asha/ })).toBeNull();
  });

  it("says when more people did not load, beside the button that asked for them", async () => {
    const server = twoPeople();
    server.list = () => ({ contacts: server.people, nextCursor: "all_2" });
    server.override = ({ url }) => url.includes("cursor=") ? json({ error: "Could not load inbox" }, 500) : undefined;
    render(<InstagramInbox />);
    await listed("asha");
    fireEvent.click(screen.getByRole("button", { name: "Load more conversations" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not load inbox");
    server.override = () => undefined;
    server.pages.all_2 = { contacts: [person("older_one")] };
    fireEvent.click(screen.getByRole("button", { name: "Load more conversations" }));
    expect(await listed("older_one")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("what was typed", () => {
  it("stays with its conversation, also after leaving the inbox, and goes when signing out", async () => {
    twoPeople();
    const view = render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await type("asha", "Your refund was sent on Monday");
    open("ravi");
    expect((await box("ravi")).value).toBe("");
    expect(row("asha").textContent).toContain("Draft");
    await type("ravi", "Yes, until 6 pm");
    open("asha");
    expect((await box("asha")).value).toBe("Your refund was sent on Monday");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search contacts" }), { target: { value: "x" } });

    view.unmount();
    render(<InstagramInbox />);
    await listed("ravi");
    open("ravi");
    expect((await box("ravi")).value).toBe("Yes, until 6 pm");
    act(() => forgetPrivateMemory());
    expect((await box("ravi")).value).toBe("");
    expect(row("asha").textContent).not.toContain("Draft");
  });

  it("asks before a reload throws it away, and not once it is sent", async () => {
    twoPeople();
    const leaving = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    expect(leaving()).toBe(false);
    await type("asha", "Half a sentence");
    expect(leaving()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText("Sent")).toBeTruthy();
    expect(leaving()).toBe(false);
  });
});

describe("a reply that does not go out", () => {
  const refuse = (error: string, status = 409, outcome?: string) => json({ error, ...(outcome ? { outcome } : {}) }, status);

  it("is told about when another conversation is open, and waits in its own", async () => {
    const server = twoPeople();
    const view = render(<InstagramInbox />);
    await listed("asha");
    server.hold = ({ method }) => method === "POST";
    open("asha");
    await send("asha", "Your refund was sent on Monday");
    open("ravi");
    await screen.findByText("Do you deliver on Sunday?");
    await server.held[0].answer({ error: "The 24-hour Instagram reply window has closed" }, 409);

    expect((await screen.findByRole("alert")).textContent).toContain("Your reply to @asha was not sent.");
    expect(row("asha").textContent).toContain("Not sent");
    // Nothing of it in Ravi's conversation.
    expect(screen.queryByText("Your refund was sent on Monday")).toBeNull();

    // Also after leaving the inbox and coming back.
    view.unmount();
    render(<InstagramInbox />);
    await listed("asha");
    expect(screen.getByRole("alert").textContent).toContain("Your reply to @asha was not sent.");
    fireEvent.click(screen.getByRole("button", { name: "Open your reply to @asha" }));
    const bubble = (await screen.findByText("Your refund was sent on Monday")).closest("article")!;
    expect(bubble.textContent).toContain("Not sent");
    expect(bubble.textContent).toContain("The 24-hour Instagram reply window has closed");
    await waitFor(() => expect(screen.queryByText(/Your reply to @asha was not sent/)).toBeNull());

    // Seen now: no second notice after moving on. It can be sent again or thrown away.
    open("ravi");
    await screen.findByText("Do you deliver on Sunday?");
    expect(screen.queryByRole("alert")).toBeNull();
    open("asha");
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    expect(screen.queryByText("Your refund was sent on Monday")).toBeNull();
    expect(row("asha").textContent).not.toContain("Not sent");
  });

  it("goes back to Waiting on you when it fails after moving on", async () => {
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    server.hold = ({ method }) => method === "POST";
    open("asha");
    await screen.findByText("Is my refund on the way?");
    await send("asha", "Your refund was sent on Monday");
    open("ravi");
    const group = (name: string) => row(name).closest("ul")!.getAttribute("aria-label");
    expect(group("asha")).toBe("Open");
    await server.held[0].answer({ error: "The Instagram account is not connected" }, 409);
    expect(group("asha")).toBe("Waiting on you");
  });

  it("can be tried again after a refusal, under the same key", async () => {
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    server.override = ({ method }) => method === "POST" ? refuse("The Instagram connection expired. Reconnect it in Settings.", 502, "refused") : undefined;
    await send("asha", "On its way");
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(retry.closest("article")!.textContent).toContain("Not sent");
    server.override = () => undefined;
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(await screen.findByText("Sent")).toBeTruthy();
    const keys = server.sent("POST").map(({ headers }) => headers["idempotency-key"]);
    expect(keys).toEqual([keys[0], keys[0]]);
    expect(screen.getAllByRole("article").map((bubble) => bubble.querySelector("p")!.textContent)).toEqual(["Is my refund on the way?", "On its way"]);
  });

  it("offers no Retry when Instagram may have received it, and says why", async () => {
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    server.override = ({ method }) => method === "POST" ? refuse("Instagram did not confirm this message. It may have arrived, so Linkar won’t send it again.", 502, "unconfirmed") : undefined;
    await send("asha", "On its way");
    expect(await screen.findByText("Delivery unconfirmed")).toBeTruthy();
    expect(screen.getByText(/Linkar won’t send it again/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("asks what became of it when no answer came, and believes the server's copy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await screen.findByText("Is my refund on the way?");
    server.hold = ({ method }) => method === "POST";
    await send("asha", "On its way");
    await server.held[0].lose();
    const bubble = () => screen.getByText("On its way").closest("article")!;
    expect(bubble().textContent).toContain("Delivery unconfirmed");
    expect(bubble().textContent).toContain("Check your connection");
    expect(bubble().textContent).not.toContain("Failed to fetch");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    // It had arrived: the next check of the conversation says so.
    const key = server.held[0].headers["idempotency-key"];
    server.conversations.asha.messages.push(message("stored", "On its way", { direction: "outbound", status: "sent", at: "2026-12-22T10:05:00.000Z", clientKey: key }));
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    await waitFor(() => expect(bubble().textContent).toContain("Sent"));
    expect(screen.getAllByText("On its way")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("does not wait for ever for an answer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    server.hold = ({ method }) => method === "POST";
    await send("asha", "On its way");
    expect(screen.getByText("Sending")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(await screen.findByText("Delivery unconfirmed")).toBeTruthy();
  });

  it("keeps its own Retry when a later reply went out right after it", async () => {
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    server.override = ({ method }) => method === "POST" ? refuse("Instagram did not accept this message. Try again in a moment.", 502, "refused") : undefined;
    await send("asha", "First");
    await screen.findByRole("button", { name: "Retry" });
    server.override = () => undefined;
    await send("asha", "Second");
    await screen.findByText("Sent");
    const first = screen.getByText("First").closest("article")!;
    expect(within(first).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("can still be sent again after a reload, from the message the server kept", async () => {
    const server = twoPeople();
    server.conversations.asha.messages.push(message("stored", "On its way", { direction: "outbound", status: "failed", at: "2026-12-22T10:05:00.000Z", error: "The Instagram connection expired.", clientKey: "key_before_reload" }));
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Sent")).toBeTruthy();
    expect(server.sent("POST")[0]).toMatchObject({ body: { text: "On its way" }, headers: { "idempotency-key": "key_before_reload" } });
  });
});

describe("changes to a conversation", () => {
  it("puts back only the change that failed", async () => {
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await screen.findByText("Is my refund on the way?");
    server.hold = ({ method }) => method === "PATCH";
    fireEvent.click(screen.getByRole("button", { name: "Add to favourites" }));
    fireEvent.click(screen.getByRole("button", { name: "Close conversation" }));
    await server.held[1].answer({ data: {} });
    await server.held[0].answer({ error: "Could not update conversation" }, 500);
    expect(screen.getByRole("button", { name: "Add to favourites" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reopen conversation" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Could not update conversation");
  });

  it("is not undone by a check that was asked before it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await screen.findByText("Is my refund on the way?");
    // What the server knew when it was asked.
    const before = json({ data: { contacts: structuredClone(server.people), members: [] } });
    server.hold = ({ url }) => url === "/api/inbox";
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    fireEvent.click(screen.getByRole("button", { name: "Close conversation" }));
    await send("asha", "Your refund was sent on Monday");
    await screen.findByText("Sent");
    fireEvent.click(screen.getByRole("button", { name: "Close conversation" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await server.held[0].answer(await before.json());
    expect(row("asha").closest("ul")!.getAttribute("aria-label")).toBe("Closed");
    expect(row("asha").textContent).toContain("Your refund was sent on Monday");
  });

  it("says so when reopening somebody from the list fails", async () => {
    const server = twoPeople();
    server.people[1].inboxStatus = "CLOSED";
    server.override = ({ method }) => method === "PATCH" ? json({ error: "Could not update conversation" }, 500) : undefined;
    render(<InstagramInbox />);
    await listed("ravi");
    fireEvent.click(screen.getByRole("button", { name: "Reopen @ravi" }));
    expect((await screen.findByRole("alert")).textContent).toContain("@ravi: Could not update conversation");
    expect(row("ravi").closest("ul")!.getAttribute("aria-label")).toBe("Closed");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the owner a faster teammate picked", async () => {
    const server = twoPeople();
    server.members = [{ userId: "u_me", email: "me@example.test", role: "OWNER" }, { userId: "u_zoya", email: "zoya@example.test", role: "MEMBER" }];
    server.override = ({ method }) => method === "PATCH"
      ? json({ error: "Someone else changed the owner meanwhile. This chat is with zoya@example.test now.", data: { contact: { assigneeUserId: "u_zoya" } } }, 409)
      : undefined;
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    const owner = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Assign conversation" });
    fireEvent.change(owner, { target: { value: "u_me" } });
    expect((await screen.findByRole("alert")).textContent).toContain("This chat is with zoya@example.test now.");
    expect(owner.value).toBe("u_zoya");
    expect(server.sent("PATCH")[0].body).toEqual({ action: "set_assignment", assigneeUserId: "u_me", from: null });
  });

  it("does not call somebody who left the team “Unassigned”", async () => {
    const server = twoPeople();
    server.members = [{ userId: "u_me", email: "me@example.test", role: "OWNER" }];
    server.people[0].assigneeUserId = "u_gone";
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    const owner = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Assign conversation" });
    expect(owner.selectedOptions[0].textContent).toBe("Former member");
  });
});

describe("a chat that a teammate handed over", () => {
  it("is named above the list until it is opened", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = twoPeople();
    let handedOver: unknown[] = [{ contactId: "ravi", username: "ravi", by: "zoya@example.test", reason: "Knows the Sunday routes", createdAt: "2026-12-22T10:00:00.000Z" }];
    server.override = ({ url, body }) => {
      if (body?.action === "assignment_seen") handedOver = [];
      return url === "/api/inbox/assigned" ? json({ data: handedOver }) : undefined;
    };
    render(<InstagramInbox />);
    await listed("asha");
    await act(async () => { await vi.advanceTimersByTimeAsync(INBOX_LIVE_REFRESH_MS); });
    const notice = await screen.findByText(/gave you the chat with @ravi/);
    expect(notice.textContent).toBe("zoya@example.test gave you the chat with @ravi: Knows the Sunday routes");
    fireEvent.click(screen.getByRole("button", { name: "Open your chat with @ravi" }));
    expect(await screen.findByText("Do you deliver on Sunday?")).toBeTruthy();
    expect(screen.queryByText(/gave you the chat/)).toBeNull();
    expect(server.sent("PATCH").map(({ url, body }) => [url, body])).toEqual([["/api/inbox/ravi", { action: "assignment_seen" }]]);
  });
});

describe("the contact window beside a conversation", () => {
  const record = (id: string) => json({ data: { contact: { id, instagramUsername: id, state: "NONE", tags: [], score: 1, leadStatus: "NEW", notes: `Notes about ${id}`, lastSeenAt: "2026-12-22T10:00:00.000Z", createdAt: "2026-12-01T10:00:00.000Z" }, timeline: [] } });

  it("follows the conversation and never shows or saves the person before", async () => {
    const server = twoPeople();
    server.override = ({ url, method }) => method === "GET" && url.startsWith("/api/contacts/") ? record(url.split("/")[3].split("?")[0]) : undefined;
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    fireEvent.click(await screen.findByRole("button", { name: "View details for @asha" }));
    const notes = () => within(screen.getByRole("dialog", { name: "Contact details" })).getByRole<HTMLTextAreaElement>("textbox", { name: "Internal notes" });
    await waitFor(() => expect(notes().value).toBe("Notes about asha"));

    server.hold = ({ url }) => url.startsWith("/api/contacts/ravi");
    open("ravi");
    await screen.findByText("Do you deliver on Sunday?");
    expect(screen.queryByDisplayValue("Notes about asha")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save profile" })).toBeNull();
    await server.held[0].answer();
    expect(notes().value).toBe("Notes about ravi");
  });
});

describe("the Back button on a phone", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", phoneMatchMedia);
    window.history.pushState({}, "", "/dashboard");
    window.history.pushState({}, "", "/activity");
  });

  it("closes the conversation first, keeps what was typed, and then leaves the page", async () => {
    twoPeople();
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    await type("asha", "Your refund");
    await settled();
    await pressBack();
    expect(window.location.pathname).toBe("/activity");
    expect(screen.queryByRole("textbox", { name: "Message @asha" })).toBeNull();
    open("asha");
    expect((await box("asha")).value).toBe("Your refund");
    await settled();

    // Closing it with the button on screen leaves no extra step behind.
    fireEvent.click(screen.getByRole("button", { name: "Back to contacts" }));
    await settled();
    await pressBack();
    expect(window.location.pathname).toBe("/dashboard");
  });

  it("closes the contact window before the conversation", async () => {
    const server = twoPeople();
    server.override = ({ url }) => url.startsWith("/api/contacts/") ? json({ error: "Could not load" }, 500) : undefined;
    render(<InstagramInbox />);
    await listed("asha");
    open("asha");
    fireEvent.click(await screen.findByRole("button", { name: "View details for @asha" }));
    await settled();
    await pressBack();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Contact details" })).toBeNull());
    expect(await box("asha")).toBeTruthy();
    await pressBack();
    expect(screen.queryByRole("textbox", { name: "Message @asha" })).toBeNull();
    expect(window.location.pathname).toBe("/activity");
  });
});

describe("a link to a conversation", () => {
  it("is followed while the inbox is open, also for somebody who is not in the list", async () => {
    const server = twoPeople();
    server.conversations.outside = { messages: [message("o1", "I wrote in August")] };
    render(<InboxWorkspace />);
    await listed("asha");
    fireEvent.click(screen.getByRole("tab", { name: "Facebook" }));
    act(() => useRouter().push("/activity?contact=outside"));
    expect(await screen.findByText("I wrote in August")).toBeTruthy();
    expect(await box("outside")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Instagram" }).getAttribute("aria-selected")).toBe("true");
    // The address is tidy again, so the same link works a second time.
    await waitFor(() => expect(window.location.search).toBe(""));
    open("ravi");
    await screen.findByText("Do you deliver on Sunday?");
    act(() => useRouter().push("/activity?contact=outside"));
    expect(await screen.findByText("I wrote in August")).toBeTruthy();
  });

  it("opens before the list has loaded", async () => {
    const server = twoPeople();
    server.hold = ({ url }) => url === "/api/inbox";
    window.history.replaceState({}, "", "/activity?contact=ravi");
    render(<InstagramInbox />);
    expect(await screen.findByText("Do you deliver on Sunday?")).toBeTruthy();
    expect(await box("ravi")).toBeTruthy();
    expect(server.sent("GET").filter(({ url }) => url === "/api/inbox/ravi")).toHaveLength(1);
  });

  it("says so when that person is not there any more", async () => {
    twoPeople();
    window.history.replaceState({}, "", "/activity?contact=deleted");
    render(<InstagramInbox />);
    expect((await screen.findByRole("alert")).textContent).toBe("This conversation is no longer available.");
    expect(screen.queryByRole("textbox", { name: /Message/ })).toBeNull();
  });
});

describe("several Instagram accounts", () => {
  it("names the account on each conversation and lists one account alone", async () => {
    const server = twoPeople();
    server.accounts = [{ id: "ig_cafe", username: "corner.cafe" }, { id: "ig_shop", username: "corner.shop" }];
    server.people = [person("asha", { accountId: "ig_cafe" }), person("ravi", { accountId: "ig_shop" }), person("old", { accountId: "ig_gone" })];
    server.list = (query) => ({ contacts: server.people.filter(({ accountId }) => !query.get("account") || accountId === query.get("account")) });
    render(<InstagramInbox />);
    await listed("asha");
    expect(row("asha").textContent).toContain("@corner.cafe");
    expect(row("ravi").textContent).toContain("@corner.shop");
    expect(row("old").textContent).toContain("Account no longer connected");
    open("ravi");
    expect((await screen.findByRole("button", { name: "View details for @ravi" })).textContent).toContain("@corner.shop");

    fireEvent.click(screen.getByRole("button", { name: "More filters" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Instagram account" }), { target: { value: "ig_shop" } });
    await waitFor(() => expect(screen.queryByRole("button", { name: /with @asha/ })).toBeNull());
    expect(await listed("ravi")).toBeTruthy();
    expect(server.requests.some(({ url }) => url === "/api/inbox?account=ig_shop")).toBe(true);
  });

  it("does not mention the account when there is only one", async () => {
    const server = twoPeople();
    server.accounts = [{ id: "ig_cafe", username: "corner.cafe" }];
    server.people = [person("asha", { accountId: "ig_cafe" })];
    render(<InstagramInbox />);
    await listed("asha");
    expect(row("asha").textContent).not.toContain("corner.cafe");
    fireEvent.click(screen.getByRole("button", { name: "More filters" }));
    expect(screen.queryByRole("combobox", { name: "Instagram account" })).toBeNull();
  });
});

describe("people automations leave alone", () => {
  it("says who paused them, since when and why, until somebody resumes", async () => {
    const server = twoPeople();
    server.members = [{ userId: "u_zoya", email: "zoya@example.test", role: "MEMBER" }];
    server.people[0].pause = { kind: "handoff", byUserId: "u_zoya", since: new Date(Date.now() - 3_600_000).toISOString(), reason: "Wants a refund" };
    render(<InstagramInbox />);
    await listed("asha");
    expect(row("asha").textContent).toContain("Automations paused");
    open("asha");
    const note = await screen.findByText(/Automations are paused for @asha until someone resumes them/);
    expect(note.textContent).toContain("zoya@example.test handed this chat over");
    expect(note.textContent).toContain("Wants a refund");
    fireEvent.click(screen.getByRole("button", { name: "Resume automations" }));
    await waitFor(() => expect(screen.queryByText(/Automations are paused/)).toBeNull());
    expect(server.sent("DELETE").map(({ url }) => url)).toEqual(["/api/contacts/asha/handoff"]);
    expect(row("asha").textContent).not.toContain("Automations paused");
  });

  it("offers the reply box to somebody who opted out only once they have written again", async () => {
    const server = twoPeople();
    server.people = [person("asha", { optedOut: true, canMessage: false }), person("ravi", { optedOut: true, canMessage: true })];
    render(<InstagramInbox />);
    await listed("asha");
    expect(row("asha").textContent).toContain("Opted out");
    open("asha");
    expect((await screen.findByRole("note")).textContent).toContain("You can reply here once they write to you again.");
    expect(screen.queryByRole("textbox", { name: "Message @asha" })).toBeNull();
    open("ravi");
    expect(await box("ravi")).toBeTruthy();
    expect(screen.getByText(/@ravi opted out, so automations stay off/)).toBeTruthy();
  });

  it("keeps an unread conversation that was answered in full out of Waiting on you", async () => {
    const server = twoPeople();
    server.people = [person("asha", { unread: true, lastMessageDirection: "outbound" })];
    render(<InstagramInbox />);
    await listed("asha");
    expect(row("asha").closest("ul")!.getAttribute("aria-label")).toBe("Open");
    expect(within(row("asha")).getByLabelText("Unread")).toBeTruthy();
  });
});
