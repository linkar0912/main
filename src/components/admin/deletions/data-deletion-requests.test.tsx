import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataDeletionRequests } from "./data-deletion-requests";

const now = Date.parse("2026-12-23T12:00:00.000Z");
const base = { id: "deletion_1", status: "PENDING", requestedAt: "2026-12-23T11:00:00.000Z", completedAt: null, provider: "INSTAGRAM" as const, matchedAccounts: null, attempts: 0, lastErrorCode: null };
const html = (patch: object) => renderToStaticMarkup(<DataDeletionRequests now={now} requests={[{ ...base, ...patch }]} />);

describe("Meta deletion requests in the console", () => {
  it("marks a request that has been open for more than a day, with the reason it failed", () => {
    const overdue = html({ requestedAt: "2026-12-22T10:00:00.000Z", attempts: 3, lastErrorCode: "workspace_jobs_active" });
    expect(overdue).toContain("Overdue");
    expect(overdue).toContain("Tried 3 times, last error workspace_jobs_active");
    expect(html({})).not.toContain("Overdue");
  });

  it("says when a completed request found nothing, and when that was not recorded", () => {
    expect(html({ status: "COMPLETED", matchedAccounts: 0 })).toContain("Nothing found under the id Meta sent");
    expect(html({ status: "COMPLETED", matchedAccounts: 1 })).toContain("Deleted 1 Instagram account");
    expect(html({ status: "COMPLETED", provider: null })).toContain("Not recorded");
  });
});
