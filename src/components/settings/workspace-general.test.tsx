// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearWorkspaceDataCache } from "@/src/lib/client/workspace-data";
import { GeneralSettings } from "./workspace-general";

const answers = (role: string, others: (url: string, init?: RequestInit) => { status?: number; body?: unknown } | undefined = () => undefined) => {
  const requests = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const { status = 200, body = {} } = others(url, init) ?? { body: { data: { email: "sam@example.com", role, plan: "creator", workspaceId: "ws_a", workspaces: [{ id: "ws_a", name: "Priya's bakery", open: true }] } } };
    return { ok: status < 400, status, json: async () => body } as Response;
  });
  vi.stubGlobal("fetch", requests);
  return requests;
};
const openPage = vi.fn();
const open = async () => {
  await act(async () => { render(<GeneralSettings back={null} openPage={openPage} />); });
};

afterEach(() => {
  cleanup();
  clearWorkspaceDataCache();
  openPage.mockReset();
  vi.unstubAllGlobals();
});

describe("Settings > General", () => {
  it("lets the owner rename the workspace, and tells the shell", async () => {
    const requests = answers("OWNER", (url) => (url === "/api/workspace/name" ? { body: { data: { name: "Priya's cakes" } } } : undefined));
    const changed = vi.fn();
    window.addEventListener("linkar-workspace-change", changed);
    await open();
    const input = screen.getByLabelText("Workspace name") as HTMLInputElement;
    expect([input.value, input.maxLength]).toEqual(["Priya's bakery", 80]);
    const save = screen.getByRole("button", { name: "Save name" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "  Priya's cakes " } });
    await act(async () => { fireEvent.submit(input.closest("form")!); });
    expect(requests).toHaveBeenCalledWith("/api/workspace/name", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Priya's cakes" }) }));
    expect(screen.getByRole("status").textContent).toContain("Saved");
    expect(changed).toHaveBeenCalledTimes(1);
    window.removeEventListener("linkar-workspace-change", changed);
    // The owner hands over first; there is no way to leave a workspace without one.
    expect(screen.queryByRole("button", { name: "Leave workspace" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open Team" }).getAttribute("href")).toBe("/settings?section=team");
  });

  it("lets a member leave after confirming, then opens what they have left", async () => {
    const requests = answers("MEMBER", (url, init) => (init?.method === "DELETE" ? { body: { ok: true } } : undefined));
    window.localStorage.setItem("linkar.palette.recent", "[]");
    await open();
    expect(screen.queryByLabelText("Workspace name")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Leave workspace" }));
    const confirm = screen.getByRole("group", { name: "Confirm leaving the workspace" });
    expect(confirm.textContent).toContain("Priya's bakery");
    expect(requests.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await act(async () => { fireEvent.click(within(confirm).getByRole("button", { name: "Leave" })); });
    expect(requests).toHaveBeenCalledWith("/api/team/members/me", { method: "DELETE" });
    expect(openPage).toHaveBeenCalledWith("/dashboard");
    expect(window.localStorage.getItem("linkar.palette.recent")).toBeNull();
  });

  it("stays and says so when leaving fails", async () => {
    answers("ADMIN", (url, init) => (init?.method === "DELETE" ? { status: 500 } : undefined));
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Leave workspace" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Leave" })); });
    expect(screen.getByRole("alert").textContent).toBe("Could not leave the workspace. Try again in a moment.");
    expect(openPage).not.toHaveBeenCalled();
  });

  it("offers a retry when the workspace cannot be read", async () => {
    let failing = true;
    answers("OWNER", () => (failing ? { status: 503 } : undefined));
    await open();
    expect(screen.getByRole("alert").textContent).toContain("Could not load this workspace.");
    failing = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
    expect((screen.getByLabelText("Workspace name") as HTMLInputElement).value).toBe("Priya's bakery");
  });

  describe("closing the workspace", () => {
    const closing = (answer: { status?: number; body?: unknown }) => answers("OWNER", (url) => (url === "/api/workspace/close" ? answer : url === "/api/workspace/name" ? { body: {} } : undefined));
    const start = async () => {
      await open();
      fireEvent.click(screen.getByRole("button", { name: "Close workspace" }));
      return screen.getByRole("group", { name: "Confirm closing the workspace" });
    };
    const confirm = async (group: HTMLElement, typed: string) => {
      fireEvent.change(within(group).getByRole("textbox"), { target: { value: typed } });
      await act(async () => { fireEvent.submit(group.closest("form")!); });
    };

    it("closes it once the owner has typed its name, and shows where to undo that", async () => {
      const requests = closing({ body: { data: { closed: true } } });
      window.localStorage.setItem("linkar.palette.recent", "[]");
      const group = await start();
      for (const consequence of [/everyone in the team/i, /automations and tracked links stop working/, /accounts are disconnected/, /no longer renews/, /7 days/]) expect(group.textContent).toMatch(consequence);

      await confirm(group, "Priya's cakes");
      expect(screen.getByRole("alert").textContent).toBe("Type the name exactly: Priya's bakery");
      expect(requests).not.toHaveBeenCalledWith("/api/workspace/close", expect.anything());

      await confirm(group, " priya's bakery");
      expect(requests).toHaveBeenCalledWith("/api/workspace/close", expect.objectContaining({ method: "POST", body: JSON.stringify({ name: " priya's bakery" }) }));
      expect(openPage).toHaveBeenCalledWith("/workspaces");
      expect(window.localStorage.getItem("linkar.palette.recent")).toBeNull();
    });

    it("asks for the name the workspace has now", async () => {
      closing({ body: { data: { closed: true } } });
      await open();
      const input = screen.getByLabelText("Workspace name");
      fireEvent.change(input, { target: { value: "Priya's cakes" } });
      await act(async () => { fireEvent.submit(input.closest("form")!); });
      fireEvent.click(screen.getByRole("button", { name: "Close workspace" }));
      await confirm(screen.getByRole("group", { name: "Confirm closing the workspace" }), "Priya's cakes");
      expect(openPage).toHaveBeenCalledWith("/workspaces");
    });

    it.each([
      [503, "renewal_unavailable", "We could not stop your plan from renewing just now, so the workspace is still open. Try again in a few minutes."],
      [409, "renewal_refused", "We could not stop your plan from renewing, so the workspace is still open. Cancel the plan under Billing, or write to support."],
      [409, "payment_processing", "Your last payment is still being confirmed, so the workspace is still open. Try again in a few minutes. With a bank mandate this can take a day or two."],
      [403, "forbidden", "Only the owner can close this workspace. Reload to see who that is now."],
      [503, "close_failed", "Could not close the workspace. Try again in a moment."],
      [502, undefined, "Could not close the workspace. Try again in a moment."],
    ])("stays and says why when it could not be closed (%s %s)", async (status, error, message) => {
      closing({ status, body: { error } });
      await confirm(await start(), "Priya's bakery");
      expect(screen.getByRole("alert").textContent).toBe(message);
      expect(openPage).not.toHaveBeenCalled();
    });

    it.each(["ADMIN", "MEMBER"])("is not offered to a person who is %s", async (role) => {
      answers(role);
      await open();
      expect(screen.queryByRole("button", { name: "Close workspace" })).toBeNull();
    });
  });
});
