// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxBadge } from "@/src/components/inbox/inbox-badge";
import { markAssignedChatSeen } from "./assigned-chats";
import { forgetPrivateMemory } from "./private-memory";

const chat = (contactId: string) => ({ contactId, username: contactId, by: "zoya@example.test", createdAt: "2026-12-22T10:00:00.000Z" });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const badge = () => document.querySelector(".sidebar-count")?.textContent;

describe("chats a teammate handed over", () => {
  let answer: () => Promise<Response>;
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => init?.method ? Promise.resolve(new Response("{}")) : answer());
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchMock);
    answer = async () => new Response(JSON.stringify({ data: [chat("asha"), chat("ravi")] }));
  });
  afterEach(() => {
    cleanup();
    forgetPrivateMemory();
    fetchMock.mockClear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("are counted beside Inbox, asked for at most once a minute", async () => {
    const view = render(<InboxBadge pathname="/dashboard" />);
    expect(badge()).toBeUndefined();
    await wait(3_000);
    expect(badge()).toBe(", 2 chats need you");
    view.rerender(<InboxBadge pathname="/contacts" />);
    await wait(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.rerender(<InboxBadge pathname="/insights" />);
    await wait(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.rerender(<InboxBadge pathname="/activity" />);
    await wait(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("go away when opened, and an answer that is already on its way does not bring them back", async () => {
    const view = render(<InboxBadge pathname="/dashboard" />);
    await wait(3_000);
    await wait(60_000);
    let arrive: (response: Response) => void = () => undefined;
    answer = () => new Promise((resolve) => { arrive = resolve; });
    view.rerender(<InboxBadge pathname="/activity" />);
    await wait(3_000);
    let saved: (response: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { saved = resolve; }));
    act(() => markAssignedChatSeen("asha"));
    expect(badge()).toBe(", 1 chat needs you");
    await act(async () => arrive(new Response(JSON.stringify({ data: [chat("asha"), chat("ravi")] }))));
    expect(badge()).toBe(", 1 chat needs you");
    await act(async () => saved(new Response("{}")));
  });

  it("stay as they are when an answer fails, and are gone after signing out", async () => {
    const view = render(<InboxBadge pathname="/dashboard" />);
    await wait(63_000);
    answer = async () => { throw new TypeError("Failed to fetch"); };
    view.rerender(<InboxBadge pathname="/contacts" />);
    await wait(3_000);
    expect(badge()).toBe(", 2 chats need you");
    act(() => forgetPrivateMemory());
    expect(screen.queryByText(/chat/)).toBeNull();
  });
});
