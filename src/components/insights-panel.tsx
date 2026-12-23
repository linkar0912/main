"use client";

import { useEffect, useState } from "react";
import { ExportCsvButton } from "./export-csv-button";
import { SectionCard } from "./page-header";
import { InlineContentSkeleton } from "./skeleton";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { timeLimit } from "@/src/lib/client/time-limit";

type InsightsPayload = {
  /** Workspace-wide: messages sent this month against the plan's allowance (null = unlimited). */
  usage?: { deliveriesThisMonth: number; monthlyDeliveryLimit: number | null };
};

export function InsightsPanel({ automationId, showExport = true }: { automationId?: string; showExport?: boolean }) {
  const [insights, setInsights] = useState<InsightsPayload | null>(null);
  const [error, setError] = useState("");
  const query = automationId ? `?automationId=${encodeURIComponent(automationId)}` : "";

  useEffect(() => {
    let active = true;
    fetch(`/api/insights${query}${query ? "&" : "?"}include=usage`, { signal: timeLimit() })
      .then(async (response) => {
        const payload = (await response.json().catch(() => ({}))) as InsightsPayload & { error?: string };
        if (!response.ok) throw new Error(toReadableApiError(payload.error, "Could not load insights"));
        if (active) setInsights(payload);
      })
      .catch((caught: unknown) => {
        if (active) setError(requestErrorMessage(caught, "Could not load insights"));
      });
    return () => {
      active = false;
    };
  }, [query]);

  if (error) return <p className="form-error" role="alert">{error}</p>;
  if (!insights) {
    return <InlineContentSkeleton label="Loading automation insights" rows={2} />;
  }

  const usage = insights.usage;
  const usageLimit = usage?.monthlyDeliveryLimit ?? null;
  const usagePercent =
    usage && usageLimit ? Math.min(100, Math.round((usage.deliveriesThisMonth / usageLimit) * 100)) : null;

  return (
    <div className="insights-stack side-stack">
      {usage && (
        <SectionCard className="side-panel" title="Plan usage" description="Messages sent this month across the workspace." aria-label="Plan usage">
          <div className="usage-meter">
            {usagePercent !== null && usageLimit !== null && (
              <div
                className="usage-bar"
                role="progressbar"
                aria-label="Messages sent this month"
                aria-valuenow={usage.deliveriesThisMonth}
                aria-valuemin={0}
                aria-valuemax={usageLimit}
              >
                <span style={{ width: `${Math.max(usagePercent, usage.deliveriesThisMonth > 0 ? 4 : 0)}%` }} />
              </div>
            )}
            <p className="muted usage-note">
              {usageLimit !== null
                ? `${usage.deliveriesThisMonth.toLocaleString()} of ${usageLimit.toLocaleString()} messages used this month.`
                : `${usage.deliveriesThisMonth.toLocaleString()} message${usage.deliveriesThisMonth === 1 ? "" : "s"} sent this month. Your plan has no monthly limit.`}
            </p>
          </div>
        </SectionCard>
      )}

      {showExport && (
        <SectionCard className="side-panel" title="Export" description="Every matched comment, delivery and click for this campaign." aria-label="Campaign export">
          <ExportCsvButton className="button button-secondary button-small" href={`/api/insights/export${query}`} iconSize={14} />
        </SectionCard>
      )}

      {automationId && <AbTestReport automationId={automationId} />}
    </div>
  );
}

type VariantRow = {
  variant: string;
  participants: number;
  delivered: number;
  clicked: number;
};

/** How the versions of a campaign's messages do; hidden while a message has only one. */
function AbTestReport({ automationId }: { automationId: string }) {
  const [tests, setTests] = useState<{ opening: VariantRow[]; delivery: VariantRow[] } | null>(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/insights/ab-tests?automationId=${encodeURIComponent(automationId)}`, { signal: timeLimit() })
      .then(async (response) => {
        const payload = (await response.json().catch(() => ({}))) as { data?: VariantRow[]; delivery?: VariantRow[] };
        if (!response.ok) throw new Error("Could not load A/B results");
        if (active) setTests({ opening: payload.data ?? [], delivery: payload.delivery ?? [] });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [automationId]);

  if (!tests) return null;
  return (
    <>
      <VariantReport
        name="A/B test"
        description="Opening message variants."
        variants={tests.opening}
        rate={({ delivered, participants }) => delivered / Math.max(participants, 1)}
        summary={({ participants, delivered, clicked }) =>
          `${participants} reached · ${delivered} delivered${percent(delivered, participants)}${clicked > 0 ? ` · ${clicked} clicks` : ""}`}
      />
      <VariantReport
        name="A/B test: link message"
        description="Link message variants, by how many people tapped the link."
        variants={tests.delivery}
        rate={({ clicked, delivered }) => clicked / Math.max(delivered, 1)}
        summary={({ delivered, clicked }) => `${delivered} got it · ${clicked} clicks${percent(clicked, delivered)}`}
      />
    </>
  );
}

function percent(part: number, whole: number): string {
  return whole > 0 ? ` (${Math.round((part / whole) * 100)}%)` : "";
}

function VariantReport({ name, description, variants, rate, summary }: {
  name: string;
  description: string;
  variants: VariantRow[];
  rate: (row: VariantRow) => number;
  summary: (row: VariantRow) => string;
}) {
  if (variants.length < 2) return null;
  const best = [...variants].sort((a, b) => rate(b) - rate(a))[0];
  return (
    <SectionCard className="side-panel" title={name} description={description} aria-label={`${name} results`}>
      <ul className="variant-list">
        {variants.map((variant) => (
          <li key={variant.variant}>
            <span className="variant-name">
              <strong>Variant {variant.variant}</strong>
              {variant.variant === best.variant && rate(best) > 0 ? <span className="variant-best">Best so far</span> : null}
            </span>
            <span className="muted">{summary(variant)}</span>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}
