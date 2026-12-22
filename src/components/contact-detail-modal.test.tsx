// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetPrivateMemory } from "@/src/lib/client/private-memory";
import { ContactDetailModal } from "./contact-detail-modal";

describe("ContactDetailModal", () => {
  afterEach(() => {
    cleanup();
    forgetPrivateMemory();
    vi.unstubAllGlobals();
  });

  it("shows the resolved Instagram handle instead of an internal contact id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: {
        contact: {
          id: "contact_fe5f55",
          instagramUsername: "tejastelkar9",
          state: "NONE",
          tags: [],
          score: 0,
          leadStatus: "NEW",
          lastSeenAt: "2026-09-02T08:07:00.000Z",
          createdAt: "2026-08-29T08:07:00.000Z",
        },
        timeline: [],
      },
    }))));

    render(<ContactDetailModal contactId="contact_fe5f55" onClose={() => undefined} />);

    expect(await screen.findByRole("heading", { name: "@tejastelkar9" })).toBeTruthy();
    const dialog = screen.getByRole("dialog", { name: "Contact details" });
    expect(dialog.classList.contains("contact-detail-drawer")).toBe(true);
    expect(screen.getByRole("img", { name: "@tejastelkar9 profile photo" }).getAttribute("src")).toBe("/api/contacts/contact_fe5f55/avatar");
    expect(screen.queryByText("@fe5f55")).toBeNull();
  });

  it("assigns an owner from the team list, reports it to the table, and can resume paused automations", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (url === "/api/team/members") return new Response(JSON.stringify({ data: [{ userId: "user_2", email: "alex@team.com", role: "MEMBER" }] }));
      if (url.endsWith("/handoff") && init?.method === "DELETE") return new Response(JSON.stringify({ data: { resumedCount: 1 } }));
      if (init?.method === "PATCH") return new Response(JSON.stringify({ data: { leadStatus: "NEW", assigneeUserId: "user_2", score: 0 } }));
      return new Response(JSON.stringify({ data: {
        contact: { id: "contact_1", instagramUsername: "maya", state: "NONE", tags: [], score: 0, leadStatus: "NEW", lastSeenAt: "2026-09-02T08:07:00.000Z", createdAt: "2026-08-29T08:07:00.000Z", automationsPaused: true },
        timeline: [{ id: "participant:1", kind: "interaction", at: "2026-09-02T08:07:00.000Z", label: "Campaign interaction", detail: "OPENING_SENT" }],
      } }));
    }));
    const onUpdated = vi.fn();
    render(<ContactDetailModal contactId="contact_1" onClose={() => undefined} onUpdated={onUpdated} />);

    expect(await screen.findByText("Opening DM sent")).toBeTruthy();
    await screen.findByRole("option", { name: "alex@team.com" });
    fireEvent.change(screen.getByLabelText("Assignee"), { target: { value: "user_2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await screen.findByText("Profile saved");
    expect(JSON.parse(calls.find((call) => call.method === "PATCH")!.body!)).toMatchObject({ assigneeUserId: "user_2" });
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ assigneeUserId: "user_2" }));

    fireEvent.click(screen.getByRole("button", { name: "Resume automations" }));
    await screen.findByText("Automations resumed");
    expect(calls.some((call) => call.url === "/api/contacts/contact_1/handoff" && call.method === "DELETE")).toBe(true);
    expect(screen.queryByRole("button", { name: "Resume automations" })).toBeNull();
  });

  it("can be closed while the record is still loading", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    const onClose = vi.fn();
    render(<ContactDetailModal contactId="contact_1" onClose={onClose} />);

    // The drawer covers the whole screen on phones; the close button must not
    // wait for the record.
    fireEvent.click(screen.getByRole("button", { name: "Close contact details" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("moves focus into the panel and hands it back to the opener on close", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const { unmount } = render(<ContactDetailModal contactId="contact_1" onClose={() => undefined} />);

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close contact details" }));
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("offers Retry when the record fails to load instead of loading forever", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/team/members") return new Response(JSON.stringify({ data: [] }));
      if (fail) return new Response(JSON.stringify({ error: "Could not load this contact" }), { status: 500 });
      return new Response(JSON.stringify({ data: {
        contact: { id: "contact_1", instagramUsername: "maya", state: "NONE", tags: [], score: 0, leadStatus: "NEW", lastSeenAt: "2026-09-02T08:07:00.000Z", createdAt: "2026-08-29T08:07:00.000Z" },
        timeline: [],
      } }));
    }));
    const initial = { id: "contact_1", instagramUsername: "maya", tags: [], score: 0, leadStatus: "NEW" as const, lastSeenAt: "2026-09-02T08:07:00.000Z", createdAt: "2026-08-29T08:07:00.000Z", state: "NONE" };
    render(<ContactDetailModal contactId="contact_1" initial={initial} onClose={() => undefined} />);

    expect(await screen.findByText("Could not load this contact")).toBeTruthy();
    expect(screen.queryByLabelText("Loading timeline")).toBeNull();
    expect((screen.getByLabelText("Internal notes") as HTMLTextAreaElement).disabled).toBe(true);

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("No interactions recorded yet.")).toBeTruthy();
    expect(screen.queryByText("Could not load this contact")).toBeNull();
    expect((screen.getByLabelText("Internal notes") as HTMLTextAreaElement).disabled).toBe(false);
  });
});

/** The contact and team routes, close enough to the real ones for one person's window. */
type Stored = { id: string; instagramUsername?: string; tags: string[]; leadStatus: string; assigneeUserId?: string; notes?: string; score: number } & Record<string, unknown>;
const person = (id: string, name: string, more: Partial<Stored> = {}): Stored => ({
  id, instagramUsername: name, state: "NONE", tags: [], score: 0, leadStatus: "NEW", lastSeenAt: "2026-12-20T08:07:00.000Z", createdAt: "2026-12-01T08:07:00.000Z", ...more,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ravi = { userId: "user_ravi", email: "ravi@shop.in", role: "MEMBER" };
const priya = { userId: "user_priya", email: "priya@shop.in", role: "OWNER" };

function serve(people: Stored[], extra: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined = () => undefined) {
  const saves: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace(/\?.*/, "");
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (init?.method && init.method !== "GET") saves.push({ url, body });
    const special = await extra(url, init);
    if (special) return special;
    if (url === "/api/team/members") return json({ data: [ravi, priya] });
    const contact = people.find((candidate) => url.startsWith(`/api/contacts/${candidate.id}`))!;
    if (init?.method !== "PATCH") return json({ data: { contact, timeline: [] } });
    const base = (body.base ?? {}) as Record<string, unknown>;
    const changed = ["leadStatus", "assigneeUserId", "notes"].filter((field) => body[field] !== undefined && base[field] !== undefined
      && (contact[field] ?? null) !== (base[field] || null) && (contact[field] ?? null) !== body[field]);
    if (!changed.length) {
      for (const field of ["leadStatus", "assigneeUserId", "notes"]) if (body[field] !== undefined) contact[field] = body[field] ?? undefined;
      if (Array.isArray(body.tags)) contact.tags = [...contact.tags.filter((tag) => !(base.tags as string[]).includes(tag)), ...body.tags as string[]];
    }
    return changed.length ? json({ error: "Not saved", changed, data: contact }, 409) : json({ data: contact });
  }));
  return saves;
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const loaded = () => waitFor(() => expect(field("Internal notes").disabled).toBe(false));
const open = (contactId = "contact_1", more: Partial<Parameters<typeof ContactDetailModal>[0]> = {}) =>
  render(<ContactDetailModal contactId={contactId} onClose={() => undefined} {...more} />);
const save = (name = "Save profile") => fireEvent.click(screen.getByRole("button", { name }));

describe("ContactDetailModal when more than one thing happens at once", () => {
  afterEach(() => {
    cleanup();
    forgetPrivateMemory();
    vi.unstubAllGlobals();
  });

  it("never shows or saves one person's record in another's window, however late it arrives", async () => {
    const answers = new Map<string, (response: Response) => void>();
    const people = [person("contact_1", "maya", { notes: "Refund promised" }), person("contact_2", "arjun")];
    const saves = serve(people, (url, init) => (url.startsWith("/api/contacts/") && !init?.method
      ? new Promise<Response>((resolve) => { answers.set(url, resolve); })
      : undefined));
    const { rerender } = open("contact_1");
    await waitFor(() => expect(answers.size).toBe(1));
    rerender(<ContactDetailModal contactId="contact_2" onClose={() => undefined} />);
    await waitFor(() => expect(answers.size).toBe(2));

    await act(async () => { answers.get("/api/contacts/contact_1")!(json({ data: { contact: people[0], timeline: [] } })); });
    expect(screen.queryByText("@maya")).toBeNull();
    expect(screen.queryByDisplayValue("Refund promised")).toBeNull();
    expect(screen.queryByRole("button", { name: /Save/ })).toBeNull();

    await act(async () => { answers.get("/api/contacts/contact_2")!(json({ error: "Could not load this contact" }, 500)); });
    expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("@maya")).toBeNull();
    expect(saves).toEqual([]);
  });

  it("keeps a stage picked before the record arrived, and saves only that", async () => {
    let answer: () => void = () => undefined;
    const contact = person("contact_1", "maya", { notes: "VIP", assigneeUserId: "user_ravi" });
    const saves = serve([contact], (url, init) => (url.startsWith("/api/contacts/") && !init?.method
      ? new Promise<Response>((resolve) => { answer = () => resolve(json({ data: { contact, timeline: [] } })); })
      : undefined));
    open("contact_1", { initial: contact as never });
    fireEvent.change(field("Lead status"), { target: { value: "CUSTOMER" } });
    await act(async () => answer());
    await loaded();

    expect(field("Lead status").value).toBe("CUSTOMER");
    save();
    expect(await screen.findByText("Profile saved")).toBeTruthy();
    expect(saves).toEqual([{ url: "/api/contacts/contact_1", body: { leadStatus: "CUSTOMER", base: { leadStatus: "NEW" } } }]);
    expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy();
  });

  it("says so when a teammate changed the same field, and lets both notes stay", async () => {
    const contact = person("contact_1", "maya", { notes: "VIP" });
    const saves = serve([contact]);
    const onUpdated = vi.fn();
    open("contact_1", { onUpdated });
    await loaded();
    fireEvent.change(field("Internal notes"), { target: { value: "Prefers SMS" } });
    fireEvent.change(field("Lead status"), { target: { value: "CUSTOMER" } });
    contact.notes = "Promised a refund of Rs 1,200 by Friday";
    contact.assigneeUserId = "user_ravi";
    save();

    const notice = await screen.findByText(/someone else changed this contact/);
    const alert = within(notice.closest("[role=alert]") as HTMLElement);
    expect(alert.getByText("Promised a refund of Rs 1,200 by Friday")).toBeTruthy();
    expect(contact.notes).toBe("Promised a refund of Rs 1,200 by Friday");
    // Fields nobody here touched simply follow; both own entries are still there.
    expect(field("Assignee").value).toBe("user_ravi");
    expect(onUpdated).toHaveBeenLastCalledWith(expect.objectContaining({ assigneeUserId: "user_ravi", leadStatus: "NEW" }));
    expect([field("Internal notes").value, field("Lead status").value]).toEqual(["Prefers SMS", "CUSTOMER"]);

    fireEvent.click(alert.getByRole("button", { name: "Keep both notes" }));
    save();
    expect(await screen.findByText("Profile saved")).toBeTruthy();
    expect(contact).toMatchObject({ notes: "Promised a refund of Rs 1,200 by Friday\nPrefers SMS", leadStatus: "CUSTOMER", assigneeUserId: "user_ravi" });
    expect(saves).toHaveLength(2);
    expect(screen.queryByText(/someone else changed/)).toBeNull();
  });

  it("takes a teammate's values on request, or puts this person's in their place", async () => {
    const contact = person("contact_1", "maya", { notes: "VIP" });
    serve([contact]);
    open();
    await loaded();
    fireEvent.change(field("Lead status"), { target: { value: "CUSTOMER" } });
    contact.leadStatus = "QUALIFIED";
    save();
    expect(await screen.findByText("The stage is now Qualified.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use theirs" }));
    expect(field("Lead status").value).toBe("QUALIFIED");
    expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy();

    fireEvent.change(field("Lead status"), { target: { value: "NEW" } });
    contact.leadStatus = "ENGAGED";
    save();
    expect(await screen.findByText("The stage is now Engaged.")).toBeTruthy();
    save();
    expect(await screen.findByText("Profile saved")).toBeTruthy();
    expect(contact.leadStatus).toBe("NEW");
  });

  it("saves the note of a chat whose owner has left the team, without calling anyone that before the team is known", async () => {
    let teamAnswers = false;
    const contact = person("contact_1", "maya", { assigneeUserId: "user_gone" });
    const saves = serve([contact], (url) => (url === "/api/team/members" && !teamAnswers ? json({ error: "Could not load" }, 500) : undefined));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    open();
    await loaded();
    expect(screen.queryByText("Former member")).toBeNull();
    teamAnswers = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    vi.useRealTimers();
    expect(await screen.findByRole("option", { name: "Former member" })).toBeTruthy();

    fireEvent.change(field("Internal notes"), { target: { value: "Called back" } });
    save();
    expect(await screen.findByText("Profile saved")).toBeTruthy();
    expect(saves).toEqual([{ url: "/api/contacts/contact_1", body: { notes: "Called back", base: { notes: "" } } }]);
  });

  it("keeps what was typed while a save was under way, and the tags a teammate added", async () => {
    let answer: () => void = () => undefined;
    const contact = person("contact_1", "maya", { tags: ["vip"] });
    const saves = serve([contact], (_url, init) => (init?.method === "PATCH" && saves.length === 1
      ? new Promise<undefined>((resolve) => { answer = () => resolve(undefined); }) as never
      : undefined));
    open();
    await loaded();
    fireEvent.change(field("Internal notes"), { target: { value: "First" } });
    save();
    fireEvent.change(field("Internal notes"), { target: { value: "First, then more" } });
    await waitFor(() => expect(saves).toHaveLength(1));
    await act(async () => answer());
    expect(await screen.findByText("Profile saved")).toBeTruthy();
    expect(field("Internal notes").value).toBe("First, then more");
    save();
    await waitFor(() => expect(contact.notes).toBe("First, then more"));
    expect(saves[1].body.base).toEqual({ notes: "First" });

    await waitFor(() => expect((screen.getByRole("button", { name: "Save tags" }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.change(field("Contact tags"), { target: { value: "vip, Pune office" } });
    contact.tags = ["vip", "wholesale"];
    save("Save tags");
    expect(await screen.findByText("Tags saved")).toBeTruthy();
    expect(saves[2].body).toEqual({ tags: ["vip", "pune-office"], base: { tags: ["vip"] } });
    expect(field("Contact tags").value).toContain("wholesale");
  });

  it("keeps unsaved changes when the window is closed, until someone signs out", async () => {
    const contact = person("contact_1", "maya", { notes: "VIP" });
    serve([contact]);
    const first = open();
    await loaded();
    fireEvent.change(field("Internal notes"), { target: { value: "VIP, wants 2 pieces" } });
    fireEvent.click(screen.getByRole("button", { name: "Hand off to team" }));
    fireEvent.change(field("Handoff reason"), { target: { value: "Needs a quote" } });
    first.unmount();
    contact.notes = "VIP, called at noon";

    const second = open();
    await loaded();
    expect(field("Internal notes").value).toBe("VIP, wants 2 pieces");
    expect(await screen.findByText("VIP, called at noon")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hand off to team" }));
    expect(field("Handoff reason").value).toBe("Needs a quote");
    second.unmount();

    forgetPrivateMemory();
    open();
    await loaded();
    expect(field("Internal notes").value).toBe("VIP, called at noon");
  });

  it("shows what the person answered, with the question", async () => {
    serve([person("contact_1", "maya", { answers: [
      { question: "What's your name?", answer: "Asha Verma", at: "2026-12-20T08:02:00.000Z" },
      { question: "Answer", answer: "+919876543210" },
    ] })]);
    open();
    const answers = within(await screen.findByRole("region", { name: "Answers" }));
    expect(answers.getAllByRole("term").map((term) => term.textContent)).toEqual(["What's your name?", "Answer"]);
    expect(answers.getByText("Asha Verma")).toBeTruthy();
    expect(answers.getByText("+919876543210")).toBeTruthy();
  });

  it("says how somebody who opted out can come back", async () => {
    serve([person("contact_1", "maya", { suppressedAt: "2026-12-20T08:02:00.000Z" })]);
    open();
    await loaded();
    expect(screen.getByText("They opted out, so automations stay off. If they send START, automations answer them again.")).toBeTruthy();
  });

  it("hands over with the reason and the owner, says who is told, and shows who paused automations and why", async () => {
    const contact = person("contact_1", "maya", { notes: "VIP", suppressedAt: undefined });
    const pause = { kind: "handoff", since: new Date().toISOString(), byUserId: "user_priya", reason: "Asked for a refund" };
    const saves = serve([contact], (url, init) => {
      if (!url.endsWith("/handoff")) return undefined;
      if (init?.method === "DELETE") return json({ data: { resumedCount: 0, contactResumed: true } });
      return json({ data: { contact: { ...contact, assigneeUserId: "user_ravi", notes: "VIP\nToday: priya@shop.in handed this chat to ravi@shop.in: Asked for a refund" }, pausedCount: 0, automationsPaused: true, pause, noteAdded: true, told: "ravi@shop.in" } });
    });
    open();
    await loaded();
    await screen.findByRole("option", { name: "ravi@shop.in" });
    fireEvent.change(field("Lead status"), { target: { value: "CUSTOMER" } });
    fireEvent.change(field("Assignee"), { target: { value: "user_ravi" } });
    fireEvent.click(screen.getByRole("button", { name: "Hand off to team" }));
    fireEvent.change(field("Handoff reason"), { target: { value: "Asked for a refund" } });
    save("Confirm handoff");

    expect(await screen.findByText("Handed off. ravi@shop.in is told in Linkar. Automations are paused.")).toBeTruthy();
    expect(saves[0]).toEqual({ url: "/api/contacts/contact_1/handoff", body: { reason: "Asked for a refund", pauseAutomations: true, assigneeUserId: "user_ravi", base: { assigneeUserId: "" } } });
    expect(screen.getByText(/Automations are paused for @maya until someone resumes them\. priya@shop\.in handed this chat over/).textContent).toMatch(/just now: Asked for a refund$/);
    expect(field("Internal notes").value).toContain("handed this chat to ravi@shop.in");
    // The stage was not part of it and still waits for Save.
    expect(field("Lead status").value).toBe("CUSTOMER");
    expect(screen.getByRole("button", { name: "Save profile" })).toBeTruthy();

    save("Resume automations");
    expect(await screen.findByText("Automations resumed")).toBeTruthy();
    expect(screen.queryByText(/Automations are paused/)).toBeNull();
  });

  it("says when nobody owns the chat, when the notes are full, and when a teammate's owner stayed", async () => {
    const contact = person("contact_1", "maya");
    let answer: Record<string, unknown> = {};
    serve([contact], (url) => (url.endsWith("/handoff") ? json({ data: answer }) : undefined));
    open();
    await loaded();
    const handOff = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Hand off to team" }));
      fireEvent.change(field("Handoff reason"), { target: { value: "Refund" } });
      save("Confirm handoff");
      await waitFor(() => expect(screen.queryByLabelText("Handoff reason")).toBeNull());
    };
    answer = { contact, pausedCount: 0, automationsPaused: false, noteAdded: false };
    await handOff();
    expect(screen.getByText("Handed off. Nobody owns this chat yet, so nobody was told. The notes are full, so your reason is not in them.")).toBeTruthy();

    fireEvent.change(field("Assignee"), { target: { value: "user_priya" } });
    answer = { contact: { ...contact, assigneeUserId: "user_ravi" }, pausedCount: 0, automationsPaused: false, noteAdded: true, told: "ravi@shop.in", notSaved: true };
    await handOff();
    expect(screen.getByText("The owner is now ravi@shop.in.")).toBeTruthy();
    expect(field("Assignee").value).toBe("user_priya");
  });
});
