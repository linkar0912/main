import { describe, expect, it } from "vitest";
import { requestErrorMessage, toReadableApiError } from "./api-error-message";

describe("toReadableApiError", () => {
  it("never shows the word the server uses for an ended session", () => {
    expect(toReadableApiError("Unauthorized", "Could not save")).toBe("You’ve been signed out. Sign in again to carry on.");
    expect(toReadableApiError("unauthorized", "Could not save")).toBe("You’ve been signed out. Sign in again to carry on.");
  });
});

describe("requestErrorMessage", () => {
  it("passes on the reason the server gave", () => {
    expect(requestErrorMessage(new Error("That name is taken."), "Could not save")).toBe("That name is taken.");
  });

  it("says that no answer came, in our words and not the browser's", () => {
    for (const cause of [new TypeError("Failed to fetch"), new DOMException("signal timed out", "TimeoutError"), new SyntaxError("Unexpected end of JSON input"), undefined]) {
      expect(requestErrorMessage(cause, "Could not load activity")).toBe("Could not load activity. Check your connection and try again.");
      expect(requestErrorMessage(cause, "Could not load broadcasts.")).toBe("Could not load broadcasts. Check your connection and try again.");
    }
  });
});
