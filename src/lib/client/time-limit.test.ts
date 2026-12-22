import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestErrorMessage } from "../api-error-message";
import { ANSWER_LIMIT_MS, timeLimit } from "./time-limit";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the time limit of a request", () => {
  it("gives up when no answer came, without cancelling the caller", () => {
    const page = new AbortController();
    const signal = timeLimit(page.signal);
    vi.advanceTimersByTime(ANSWER_LIMIT_MS - 1);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    expect(page.signal.aborted).toBe(false);
    expect(requestErrorMessage(signal.reason, "Could not load insights")).toBe("Could not load insights. Check your connection and try again.");
  });

  it("is cancelled with the caller, also when that already happened", () => {
    const page = new AbortController();
    const signal = timeLimit(page.signal);
    page.abort();
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).name).toBe("AbortError");
    expect(timeLimit(page.signal).aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
