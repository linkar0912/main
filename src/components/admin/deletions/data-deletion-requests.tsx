import Link from "next/link";
import { ArrowLeft } from "lucide-react";

import { PageHeader } from "@/src/components/page-header";
import { IdChip } from "@/src/components/ui/id-chip";
import { RelativeTime } from "@/src/components/ui/relative-time";
import { StatusPill } from "../shared/status-pill";

type DataDeletionRequest = {
  id: string;
  status: string;
  requestedAt: Date | string;
  completedAt: Date | string | null;
  provider?: "INSTAGRAM" | "FACEBOOK" | null;
  matchedAccounts?: number | null;
  attempts?: number;
  lastErrorCode?: string | null;
};

const OVERDUE_AFTER_MS = 24 * 60 * 60_000;

function iso(value: Date | string | null): string | null {
  return value instanceof Date ? value.toISOString() : value;
}

/** What became of a request, in one line. */
function outcome(request: DataDeletionRequest): string {
  if (request.status !== "COMPLETED") {
    const attempts = request.attempts ?? 0;
    if (request.lastErrorCode) return `Tried ${attempts} ${attempts === 1 ? "time" : "times"}, last error ${request.lastErrorCode}. Linkar tries again every few minutes.`;
    return attempts > 0 ? "Being deleted now" : "Waiting for the worker";
  }
  const matched = request.matchedAccounts;
  // Requests from before the outcome was kept.
  if (matched === null || matched === undefined) return "Not recorded";
  if (matched === 0) return "Nothing found under the id Meta sent";
  const what = request.provider === "FACEBOOK" ? "Facebook Page" : "Instagram account";
  return `Deleted ${matched} ${matched === 1 ? what : `${what}s`} and everything stored for ${matched === 1 ? "it" : "them"}`;
}

/** Deletion requests Meta sends when someone removes Linkar from their Facebook settings. */
export function DataDeletionRequests({ requests, now }: { requests: DataDeletionRequest[]; now: number }) {
  return (
    <main className="page-wrap admin-page">
      <PageHeader
        back={<Link className="admin-back" href="/admin/deletions"><ArrowLeft size={16} aria-hidden /> Delete data</Link>}
        title="Meta deletion requests"
        description="Requests Meta sends when someone removes Linkar from their Facebook or Instagram settings."
      />
      <section className="admin-section" aria-label="Provider deletion requests">
        <div className="admin-results"><span>{requests.length ? `Showing the latest ${requests.length} ${requests.length === 1 ? "request" : "requests"}` : "No requests to show"}</span></div>
        <div className="admin-card is-flush">
          {requests.length === 0 ? (
            <div className="admin-empty">
              <p>No deletion requests from Meta yet. They appear here when someone asks Meta to remove their Linkar data.</p>
            </div>
          ) : (
            <div className="table-scroll">
              <table className="data-table is-stackable">
                <thead><tr><th>Request</th><th>Status</th><th>Outcome</th><th>Received</th><th>Completed</th></tr></thead>
                <tbody>
                  {requests.map((request) => (
                    <tr key={request.id}>
                      <td><span className="cell-stack"><strong>{request.provider === "FACEBOOK" ? "Facebook" : request.provider === "INSTAGRAM" ? "Instagram" : "Data deletion"}</strong><IdChip id={request.id} /></span></td>
                      <td data-label="Status">
                        {request.status !== "COMPLETED" && now - Date.parse(iso(request.requestedAt) ?? "") > OVERDUE_AFTER_MS
                          ? <StatusPill status={request.status} tone="danger" label="Overdue" />
                          : <StatusPill status={request.status} />}
                      </td>
                      <td data-label="Outcome">{outcome(request)}</td>
                      <td data-label="Received"><RelativeTime value={iso(request.requestedAt)} /></td>
                      <td data-label="Completed"><RelativeTime value={iso(request.completedAt)} fallback="Not yet" /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <p className="admin-hint">Signed requests and confirmation codes are never shown here.</p>
      </section>
    </main>
  );
}
