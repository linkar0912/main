// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationRecord } from "@/src/lib/repository";
import { NextPostBeat } from "./next-post-beat";

const automation = (over: Partial<AutomationRecord> = {}) => ({ id: "auto_1", status: "ACTIVE", ...over }) as AutomationRecord;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("“My next post” on the Overview", () => {
  it("says it is waiting, or will wait once it is on", () => {
    const { rerender } = render(<NextPostBeat automation={automation()} onChanged={() => undefined} />);
    expect(screen.getByText("Linkar watches the next post you publish. It’s waiting for that post now.")).toBeTruthy();

    rerender(<NextPostBeat automation={automation({ status: "PAUSED" })} onChanged={() => undefined} />);
    expect(screen.getByText("Linkar watches the next post you publish after you turn it on.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names the post it is on and lets go of it only after asking", async () => {
    const waiting = automation();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ data: waiting })));
    vi.stubGlobal("fetch", fetchMock);
    const onChanged = vi.fn();
    render(<NextPostBeat automation={automation({ boundMediaId: "reel_1" })} post={{ caption: "Diwali drop", permalink: "https://www.instagram.com/reel/1/" }} onChanged={onChanged} />);

    expect(screen.getByRole("link", { name: "“Diwali drop”" }).getAttribute("href")).toBe("https://www.instagram.com/reel/1/");
    fireEvent.click(screen.getByRole("button", { name: "Wait for my next post" }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Wait for my next post" }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(waiting));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/automations/auto_1");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ waitForNextPost: true });
  });

  it("keeps the post and says so when the change is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Something went wrong here" }), { status: 500 })));
    render(<NextPostBeat automation={automation({ boundMediaId: "reel_1" })} onChanged={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Wait for my next post" }));
    fireEvent.click(screen.getByRole("button", { name: "Wait for my next post" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Something went wrong here");
    expect(screen.getByText(/that post\. Editing or pausing keeps it there\./)).toBeTruthy();
  });
});
