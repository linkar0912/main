// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_WORKSPACE_KEY, WorkspaceMenuRows, WorkspaceTabGuard } from "./workspace-switcher";

const workspaces = [
  { id: "ws_a", name: "Priya's bakery", open: true },
  { id: "ws_b", name: "Sam's studio", open: true },
  { id: "ws_c", name: "On hold", open: false },
];
const requests = vi.fn();

/** What the browser does in this tab when another one opens a workspace. */
function anotherTabOpens(id: string) {
  window.localStorage.setItem(OPEN_WORKSPACE_KEY, id);
  act(() => void window.dispatchEvent(new StorageEvent("storage", { key: OPEN_WORKSPACE_KEY, newValue: id })));
}

beforeEach(() => {
  requests.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", requests);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("the account menu's workspaces", () => {
  it("lists the open ones, marks the current one and switches with a full page load", () => {
    render(<div role="menu"><WorkspaceMenuRows currentId="ws_a" workspaces={workspaces} onClose={() => {}} /></div>);
    const rows = screen.getAllByRole("menuitemradio");
    expect(rows.map((item) => [item.textContent, item.getAttribute("aria-checked")])).toEqual([["Priya's bakery", "true"], ["Sam's studio", "false"]]);
    const form = rows[1].closest("form");
    expect([form?.getAttribute("action"), form?.method, form?.querySelector("input")?.value]).toEqual(["/api/workspace/choice", "post", "ws_b"]);
    expect(rows[1].getAttribute("type")).toBe("submit");
    expect(rows[0].getAttribute("type")).toBe("button");
    expect(screen.getByRole("menuitem", { name: "All workspaces" }).getAttribute("href")).toBe("/workspaces");
  });

  it("stays out of the way of someone with one workspace", () => {
    const { container } = render(<WorkspaceMenuRows currentId="ws_a" workspaces={workspaces.slice(0, 1)} onClose={() => {}} />);
    expect(container.textContent).toBe("");
  });

  it("does not take one workspace's recent searches into the next", () => {
    window.localStorage.setItem("linkar.palette.recent", "[]");
    render(<div role="menu"><WorkspaceMenuRows currentId="ws_a" workspaces={workspaces} onClose={() => {}} /></div>);
    const form = screen.getAllByRole("menuitemradio")[1].closest("form")!;
    form.addEventListener("submit", (event) => event.preventDefault());
    fireEvent.submit(form);
    expect(window.localStorage.getItem("linkar.palette.recent")).toBeNull();
  });
});

describe("a tab that shows another workspace than the one open now", () => {
  it("says nothing while every tab shows the same one", () => {
    render(<WorkspaceTabGuard currentId="ws_a" workspaces={workspaces} />);
    expect(window.localStorage.getItem(OPEN_WORKSPACE_KEY)).toBe("ws_a");
    anotherTabOpens("ws_a");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("stops until the person chooses, and names both", () => {
    render(<WorkspaceTabGuard currentId="ws_a" workspaces={workspaces} />);
    anotherTabOpens("ws_b");
    expect(screen.getByRole("alertdialog", { name: "You opened another workspace" }).textContent).toContain("This tab still shows Priya's bakery, but Sam's studio is open now.");
    expect(screen.getByRole("link", { name: "Open Sam's studio" }).getAttribute("href")).toBe("/dashboard");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("goes back to its own without reloading, so nothing typed is lost", async () => {
    render(<WorkspaceTabGuard currentId="ws_a" workspaces={workspaces} />);
    anotherTabOpens("ws_b");
    fireEvent.click(screen.getByRole("button", { name: "Go back to Priya's bakery" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const [url, init] = requests.mock.calls[0];
    expect([url, init.method, init.headers.accept, String(init.body)]).toEqual(["/api/workspace/choice", "POST", "application/json", "workspaceId=ws_a"]);
    // The tab that opened the other one is told in turn.
    expect(window.localStorage.getItem(OPEN_WORKSPACE_KEY)).toBe("ws_a");
  });

  it("says so when the person can no longer go back", async () => {
    requests.mockResolvedValue({ ok: false });
    render(<WorkspaceTabGuard currentId="ws_a" workspaces={workspaces} />);
    anotherTabOpens("ws_other_account");
    expect(screen.getByRole("alertdialog").textContent).toContain("another workspace is open now");
    fireEvent.click(screen.getByRole("button", { name: "Go back to Priya's bakery" }));
    expect((await screen.findByRole("alert")).textContent).toContain("We could not go back to Priya's bakery.");
    expect(screen.getByRole("link", { name: "Open the other one" })).toBeTruthy();
  });

  it("notices when it comes back into view, and when its own answer names another workspace", () => {
    const view = render(<WorkspaceTabGuard currentId="ws_a" workspaces={workspaces} />);
    window.localStorage.setItem(OPEN_WORKSPACE_KEY, "ws_b");
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    view.unmount();

    const other = render(<WorkspaceTabGuard currentId="ws_a" workspaces={workspaces} />);
    other.rerender(<WorkspaceTabGuard currentId="ws_b" workspaces={workspaces} />);
    expect(screen.getByRole("alertdialog").textContent).toContain("This tab still shows Priya's bakery, but Sam's studio is open now.");
  });
});
