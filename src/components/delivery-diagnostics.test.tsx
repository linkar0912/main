// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeliveryDiagnostics, type DeliveryProblem } from "./delivery-diagnostics";

const retry = vi.fn();

function show(problems: DeliveryProblem[] | null, failed = false) {
  return render(<DeliveryDiagnostics problems={problems} failed={failed} retry={retry} />);
}

describe("DeliveryDiagnostics", () => {
  afterEach(cleanup);

  it("shows ambiguous and retryable delivery problems", () => {
    show([
      { kind: "LEAD_WEBHOOK", state: "UNKNOWN", attemptCount: 1, lastError: "socket closed", updatedAt: "2026-08-23T12:00:00.000Z" },
      { kind: "BROADCAST_RECIPIENT", state: "FAILED", retrying: true, attemptCount: 2, lastError: "Meta 429", updatedAt: "2026-08-23T12:01:00.000Z" },
    ]);
    expect(screen.getByText("Needs review")).toBeTruthy();
    expect(screen.getByText("Retry pending")).toBeTruthy();
    expect(screen.getByText("socket closed")).toBeTruthy();
    expect(screen.getByText("2 recent messages need a look or are waiting to be retried.")).toBeTruthy();
  });

  it("shares the failure row markup instead of borrowing the sequence status pill", () => {
    const { container } = show([
      { kind: "CAMPAIGN_ACTION", state: "FAILED", attemptCount: 1, lastError: "Meta 429", updatedAt: "2026-08-23T12:01:00.000Z" },
    ]);

    // Nobody is going to try this one again, so it does not say so.
    const pill = screen.getByText("Not sent");
    // .sequence-status is the Sequences screen's pill; reusing it here meant
    // this warning inherited that component's neutral slate fill.
    expect(pill.className).not.toContain("sequence-status");
    expect(pill.className).toContain("failure-state");
    expect(container.querySelector(".failure-list")).toBeTruthy();
    expect(container.querySelectorAll(".failure-row")).toHaveLength(1);
    expect(screen.getByText("1 recent message needs a look or is waiting to be retried.")).toBeTruthy();
  });

  it("does not give the end of its list as the number of problems", () => {
    show(Array.from({ length: 100 }, () => ({ kind: "CLASSIC_ACTION", state: "FAILED" as const, attemptCount: 1, updatedAt: "2026-08-23T12:01:00.000Z" })));
    expect(screen.getByText("100 or more recent messages need a look or are waiting to be retried.")).toBeTruthy();
  });

  it("does not render an empty panel, nor one that is still loading", () => {
    expect(show([]).container.innerHTML).toBe("");
    cleanup();
    expect(show(null).container.innerHTML).toBe("");
  });

  it("says that they did not load, so the page does not read as all well", () => {
    show(null, true);
    expect(screen.getByRole("alert").textContent).toContain("These didn’t load");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });
});
