"use client";

import { CheckCircle2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { attemptsLabel, DeliveryIssueRow, deliveryKindLabel, deliveryStateLabel } from "./delivery-issue-row";
import { InlineContentSkeleton } from "./skeleton";
import { relativeTimeLabel } from "./workspace-primitives";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { timeLimit } from "@/src/lib/client/time-limit";
import { formatDateTime } from "@/src/lib/format-date";

export type DeliveryFailure = {
  id: string;
  kind: string;
  state: "FAILED";
  /** Linkar is going to try this one again by itself. */
  retrying?: boolean;
  recipientId?: string;
  lastError?: string;
  attemptCount: number;
  updatedAt: string;
};

/** GET /api/insights/failures: the workspace's most recent failed deliveries, newest first. */
export async function fetchRecentFailures(): Promise<DeliveryFailure[]> {
  const response = await fetch("/api/insights/failures", { signal: timeLimit() });
  const payload = (await response.json().catch(() => ({}))) as { data?: DeliveryFailure[]; error?: string };
  if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not load failures"));
  return payload.data;
}

/** The failed deliveries themselves, explanation first; `limit` folds the rest behind "Show all". */
export function FailureList({ failures, limit }: { failures: DeliveryFailure[]; limit?: number }) {
  const [showAll, setShowAll] = useState(false);
  const visible = limit && !showAll ? failures.slice(0, limit) : failures;
  return (
    <>
      <ul className="failure-list" aria-label="Recent failed deliveries">
        {visible.map((failure) => (
          <DeliveryIssueRow
            key={failure.id}
            label={deliveryKindLabel(failure.kind)}
            lastError={failure.lastError}
            // Plain retry count; the Instagram-scoped person ID is noise here.
            detail={attemptsLabel(failure.attemptCount)}
            timestamp={failure.updatedAt}
            timeLabel={relativeTimeLabel(failure.updatedAt)}
            timeTitle={formatDateTime(failure.updatedAt)}
            {...(failure.retrying ? { state: failure.state, stateLabel: deliveryStateLabel(failure) } : {})}
          />
        ))}
      </ul>
      {limit && failures.length > limit ? (
        <button className="list-toggle" type="button" onClick={() => setShowAll((value) => !value)}>
          {showAll ? "Show fewer" : `Show all ${failures.length}`}
        </button>
      ) : null}
    </>
  );
}

/**
 * Lists the most recent FAILED outbound deliveries so a workspace admin can
 * spot a misconfigured lead forward, a token problem, or a recurring 5xx from Meta.
 */
export function FailurePanel({ limit }: { limit?: number } = {}) {
  const [failures, setFailures] = useState<DeliveryFailure[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!cancelled) {
        setLoading(true);
        setError("");
      }
      try {
        const data = await fetchRecentFailures();
        if (!cancelled) setFailures(data);
      } catch (caught: unknown) {
        if (!cancelled) setError(requestErrorMessage(caught, "Could not load failures"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  if (loading) {
    return <InlineContentSkeleton label="Loading delivery failures" rows={3} />;
  }
  if (error) {
    return (
      <div className="panel-state" role="alert">
        <p>Recent failures didn’t load. Check your connection and try again.</p>
        <button className="button button-secondary button-small" type="button" onClick={() => setReloadKey((key) => key + 1)}>
          <RefreshCw size={15} aria-hidden /> Try again
        </button>
      </div>
    );
  }
  if (failures.length === 0) {
    // "Everything sent" was a claim a brand-new workspace (nothing sent yet)
    // could not back up; "nothing failed" is true either way.
    return (
      <p className="all-clear">
        <CheckCircle2 size={15} aria-hidden /> No failed deliveries recently. Nothing needs a look.
      </p>
    );
  }
  return <FailureList failures={failures} limit={limit} />;
}
