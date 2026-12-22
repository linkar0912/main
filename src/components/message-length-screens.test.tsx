// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BroadcastsScreen } from "./broadcasts-screen";
import { InstagramInbox } from "./inbox/instagram-inbox";
import { SequencesScreen } from "./sequences-screen";

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ push: () => undefined, replace: () => undefined }), useSearchParams: () => new URLSearchParams() }));

const HINDI = "न".repeat(340);
const contact = {
  id: "contact_1", username: "aanya", preview: "Need the guide", lastMessageAt: "2026-09-04T10:00:00.000Z", canMessage: true,
  unread: false, leadStatus: "ENGAGED", tags: [], inboxStatus: "OPEN", favorite: false,
};
let posts: string[] = [];

beforeEach(() => {
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") posts.push(url);
    const data = url.startsWith("/api/inbox/") ? { messages: [] } : url.startsWith("/api/inbox") ? { contacts: [contact], members: [] } : [];
    return new Response(JSON.stringify({ data }), { status: 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("a text that is too long for Instagram", () => {
  it("cannot be sent from the Inbox, which says how much has to go", async () => {
    render(<InstagramInbox />);
    fireEvent.click(await screen.findByRole("button", { name: /open conversation with @aanya/i }));
    const box = await screen.findByLabelText("Message @aanya");
    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;

    fireEvent.change(box, { target: { value: "न".repeat(300) } });
    expect(screen.getByText("About 33 more characters fit.")).toBeTruthy();
    expect(send.disabled).toBe(false);

    fireEvent.change(box, { target: { value: HINDI } });
    // On a phone the keyboard hint is hidden; this is not.
    expect(screen.getByText("This message is too long for Instagram. Remove about 7 characters.").closest("small")?.className).toContain("is-length");
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(posts).not.toContain("/api/inbox/contact_1");
  });

  it("cannot be saved as a step of a sequence", async () => {
    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);
    fireEvent.change(screen.getByLabelText(/sequence name/i), { target: { value: "Course" } });
    fireEvent.change(screen.getByPlaceholderText("Write the exact DM to send"), { target: { value: HINDI } });
    expect(screen.getAllByText("This message is too long for Instagram. Remove about 7 characters.")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /create sequence/i }));

    expect(screen.getAllByText("This message is too long for Instagram. Remove about 7 characters.")).toHaveLength(1);
    expect(posts).toEqual([]);
  });

  it("cannot be sent as a broadcast, and the line about STOP counts", async () => {
    render(<BroadcastsScreen />);
    await screen.findByText("No broadcasts yet");
    fireEvent.change(screen.getByPlaceholderText("e.g. Weekend offer"), { target: { value: "Drop" } });
    const box = screen.getByPlaceholderText("Write the message everyone will get");
    fireEvent.change(box, { target: { value: "Short" } });
    expect(screen.getByText(/Linkar adds “Reply STOP to stop these messages\.” at the end/)).toBeTruthy();

    fireEvent.change(box, { target: { value: "a".repeat(970) } });
    expect(screen.getByText("This message is too long for Instagram. Remove 6 characters.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send broadcast" }));
    expect(screen.queryByRole("button", { name: "Confirm send" })).toBeNull();
    expect(posts).toEqual([]);

    fireEvent.change(box, { target: { value: "a".repeat(964) } });
    fireEvent.click(screen.getByRole("button", { name: "Send broadcast" }));
    expect(screen.getByRole("button", { name: "Confirm send" })).toBeTruthy();
  });
});
