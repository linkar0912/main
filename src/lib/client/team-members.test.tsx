// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPrivateMemory } from "./private-memory";
import { useTeam } from "./team-members";

const alex = { userId: "user_2", email: "alex@team.com", role: "MEMBER" };
const team = (members: unknown = [alex]) => new Response(JSON.stringify({ data: members }));
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function Owner() {
  const { members, loaded } = useTeam();
  return <p>{members.find((member) => member.userId === "user_2")?.email ?? (loaded ? "Former member" : "…")}</p>;
}

describe("useTeam", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    cleanup();
    forgetPrivateMemory();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks again after an error instead of calling every owner a former member", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Could not load" }), { status: 500 }))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockImplementation(async () => team());
    vi.stubGlobal("fetch", fetchMock);
    render(<Owner />);
    await advance(1_000);
    expect(screen.getByText("…")).toBeTruthy();
    await advance(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText("…")).toBeTruthy();
    await advance(4_000);
    expect(screen.getByText("alex@team.com")).toBeTruthy();
    await advance(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("shares one good answer, and asks again once it is a few minutes old", async () => {
    const fetchMock = vi.fn(async () => team());
    vi.stubGlobal("fetch", fetchMock);
    const first = render(<><Owner /><Owner /></>);
    await advance(0);
    expect(screen.getAllByText("alex@team.com")).toHaveLength(2);
    first.unmount();
    render(<Owner />);
    expect(screen.getByText("alex@team.com")).toBeTruthy();
    await advance(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    cleanup();

    await advance(5 * 60_000);
    fetchMock.mockImplementation(async () => team([]));
    render(<Owner />);
    expect(screen.getByText("alex@team.com")).toBeTruthy();
    await advance(0);
    expect(screen.getByText("Former member")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("forgets the team when somebody signs out while it loads", async () => {
    let answer: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Owner />);
    forgetPrivateMemory();
    answer(team());
    await advance(0);
    cleanup();
    render(<Owner />);
    expect(screen.getByText("…")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
