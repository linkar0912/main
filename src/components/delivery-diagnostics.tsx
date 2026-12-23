"use client";

import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { formatDateTime } from "@/src/lib/format-date";
import { attemptsLabel, DeliveryIssueRow, deliveryKindLabel, deliveryStateLabel } from "./delivery-issue-row";
import { LoadFailed } from "./load-failed";
import { relativeTimeLabel } from "./workspace-primitives";

export type DeliveryProblem = {
  kind: string;
  state: "FAILED" | "UNKNOWN";
  /** Linkar is going to try this one again by itself. */
  retrying?: boolean;
  attemptCount: number;
  automationId?: string;
  broadcastId?: string;
  sequenceEnrollmentId?: string;
  lastError?: string;
  updatedAt: string;
};

const PREVIEW_COUNT = 3;
/** How many of the newest ones are asked for. */
const PROBLEMS_LISTED = 100;

/** How many each automation could not send in the last 7 days. */
export type FailedLastWeek = Record<string, number>;

/** GET /api/automations/deliveries: recent messages that failed or are waiting on a retry, of one automation or of all. */
export async function requestDeliveryProblems(signal?: AbortSignal, automationId?: string): Promise<{ problems: DeliveryProblem[]; failedLastWeek: FailedLastWeek }> {
  const only = automationId ? `&automationId=${encodeURIComponent(automationId)}` : "";
  const response = await fetch(`/api/automations/deliveries?limit=${PROBLEMS_LISTED}${only}`, { signal });
  if (!response.ok) throw new Error("Delivery problems unavailable");
  const payload = (await response.json()) as { data?: DeliveryProblem[]; failedLastWeek?: FailedLastWeek };
  return { problems: payload.data ?? [], failedLastWeek: payload.failedLastWeek ?? {} };
}

/** What useDeliveryProblems knows: null while unknown, and `failed` when asking went wrong. */
export type DeliveryProblems = { problems: DeliveryProblem[] | null; failedLastWeek: FailedLastWeek | null; failed: boolean; retry: () => void };

/** Said wherever they did not load: a page without them must not look like good news. */
export function DeliveryProblemsFailed({ onRetry }: { onRetry: () => void }) {
  return <LoadFailed onRetry={onRetry}>These didn’t load, so a message that failed may be missing here.</LoadFailed>;
}

/** Recent delivery problems across the workspace, as the Automations list loaded them. */
export function DeliveryDiagnostics({ problems, failed, retry }: Omit<DeliveryProblems, "failedLastWeek">) {
  const [showAll, setShowAll] = useState(false);

  if (failed) {
    return (
      <section className="surface" aria-label="Delivery issues">
        <div className="surface-head"><div className="surface-head-copy"><h2>Delivery issues</h2></div></div>
        <div className="surface-body"><DeliveryProblemsFailed onRetry={retry} /></div>
      </section>
    );
  }
  if (!problems?.length) return null;
  const visible = showAll ? problems : problems.slice(0, PREVIEW_COUNT);
  return (
    <section className="surface" aria-label="Delivery issues">
      <div className="surface-head">
        <div className="surface-head-copy">
          <h2><AlertTriangle size={16} className="surface-head-icon is-warning" aria-hidden /> Delivery issues</h2>
          <p>{problems.length === 1 ? "1 recent message needs a look or is waiting to be retried." : `${problems.length}${problems.length >= PROBLEMS_LISTED ? " or more" : ""} recent messages need a look or are waiting to be retried.`}</p>
        </div>
      </div>
      <div className="surface-body">
      <ul className="failure-list">
        {visible.map((problem, index) => (
          <DeliveryIssueRow
            key={`${problem.kind}:${problem.updatedAt}:${index}`}
            label={deliveryKindLabel(problem.kind)}
            lastError={problem.lastError}
            detail={attemptsLabel(problem.attemptCount)}
            timestamp={problem.updatedAt}
            timeLabel={relativeTimeLabel(problem.updatedAt)}
            timeTitle={formatDateTime(problem.updatedAt)}
            state={problem.state}
            stateLabel={deliveryStateLabel(problem)}
          />
        ))}
      </ul>
      {problems.length > PREVIEW_COUNT ? (
        <button className="list-toggle" type="button" onClick={() => setShowAll((value) => !value)}>
          {showAll ? "Show fewer" : `Show all ${problems.length}`}
        </button>
      ) : null}
      </div>
    </section>
  );
}
