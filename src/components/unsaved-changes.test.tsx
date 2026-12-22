// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerConfirm } from "@/src/test/answer-confirm";
import { mayLeave, mayOpen, useUnsavedChangesGuard } from "./unsaved-changes";

/** Stands in for Next's own listener, which would swap the page. */
const next = vi.fn();

function Form({ dirty = true, message = "Discard the form?" }: { dirty?: boolean; message?: string }) {
  useUnsavedChangesGuard(dirty, message);
  // Plain on purpose: `next` stands in for Next.js here.
  // eslint-disable-next-line @next/next/no-html-link-for-pages
  return <a href="/automations">Automations</a>;
}

/** Presses Back and gives the browser time to move. */
async function pressBack() {
  window.history.back();
  await new Promise((resolve) => window.setTimeout(resolve, 80));
}

beforeEach(() => {
  window.history.replaceState({ page: "list" }, "", "/list");
  window.history.pushState({ page: "form" }, "", "/form");
  window.addEventListener("popstate", next);
});

afterEach(() => {
  cleanup();
  window.removeEventListener("popstate", next);
  vi.restoreAllMocks();
  next.mockReset();
});

describe("unsaved changes", () => {
  it("asks before Back throws them away, and puts the page back when the answer is no", async () => {
    const confirm = answerConfirm(false);
    render(<Form />);

    await pressBack();

    expect(confirm).toHaveBeenCalledWith("Discard the form?");
    expect(window.location.pathname).toBe("/form");
    expect(window.history.state).toEqual({ page: "form" });
    expect(next).not.toHaveBeenCalled();
  });

  it("goes back when the answer is yes", async () => {
    answerConfirm(true);
    render(<Form />);

    await pressBack();

    expect(next).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/list");
  });

  it("stays out of the way when nothing is unsaved", async () => {
    const confirm = answerConfirm(false);
    render(<Form dirty={false} />);

    await pressBack();

    expect(next).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(mayLeave()).toBe(true);
  });

  it("never locks the page: a browser that shows no dialog and answers no lets people through", async () => {
    // What in-app browsers do, and Chrome after “don’t allow this page to create more dialogs”.
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<Form />);

    expect(mayLeave()).toBe(true);
    await pressBack();
    expect(next).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/list");
  });

  it("covers links in the page, but not the page that is already open", () => {
    const confirm = answerConfirm(false);
    render(<Form />);

    expect(fireEvent.click(screen.getByRole("link"))).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(mayOpen("/form")).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(mayOpen("/form?other=1")).toBe(false);
  });

  it("asks once, about the newest, when two things are unsaved, and then about the other", () => {
    const confirm = answerConfirm(false);
    const { rerender } = render(<><Form message="The page?" /><Form message="The window?" /></>);

    fireEvent.click(screen.getAllByRole("link")[0]!);
    expect(confirm.mock.calls).toEqual([["The window?"]]);

    rerender(<><Form message="The page?" /><Form dirty={false} message="The window?" /></>);
    expect(mayLeave()).toBe(false);
    expect(confirm).toHaveBeenLastCalledWith("The page?");
  });

  it("warns on a reload or a closed tab only while something is unsaved", () => {
    const { rerender } = render(<Form />);
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(true);
    rerender(<Form dirty={false} />);
    expect(leave()).toBe(false);
  });
});
