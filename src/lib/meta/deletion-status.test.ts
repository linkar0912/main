import { describe, expect, it } from "vitest";
import { describeDataDeletion } from "./deletion-status";

describe("what the deletion status page says", () => {
  it("names what was deleted when an account was found", () => {
    expect(describeDataDeletion({ status: "COMPLETED", provider: "INSTAGRAM", matchedAccounts: 1 })).toEqual({
      text: expect.stringContaining("deleted the connection to the Instagram account"), offerHelp: false,
    });
    expect(describeDataDeletion({ status: "COMPLETED", provider: "FACEBOOK", matchedAccounts: 2 }).text).toContain("2 Facebook Pages");
  });

  it("never claims a deletion when nothing was found, and offers a way to ask", () => {
    const nothing = describeDataDeletion({ status: "COMPLETED", provider: "INSTAGRAM", matchedAccounts: 0 });
    expect(nothing).toEqual({ text: expect.stringContaining("found none, so there was nothing to delete"), offerHelp: true });
    expect(nothing.text).not.toMatch(/deleted the/);
  });

  it("promises no more than it knows for requests from before the outcome was kept", () => {
    expect(describeDataDeletion({ status: "COMPLETED" })).toEqual({ text: expect.stringContaining("deleted the data it found"), offerHelp: true });
  });

  it("says an open request is still being worked on", () => {
    expect(describeDataDeletion({ status: "PENDING", provider: "INSTAGRAM", matchedAccounts: 1 }).text).toContain("is deleting the data");
  });
});
