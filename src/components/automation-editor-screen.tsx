"use client";

import Link from "next/link";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { AutomationBuilder } from "./automation-builder";
import { useSharedAutomation } from "./automation-record";
import { InlineContentSkeleton } from "./skeleton";
import { isNextPostCampaign } from "@/src/lib/automation/next-post";
import { timeLimit } from "@/src/lib/client/time-limit";
import type { AutomationRecord } from "@/src/lib/repository";

/** Why the editor could not open: the automation is gone, or loading failed and may work on a retry. */
type LoadError = "missing" | "failed";

export function AutomationEditorScreen({ automationId, embedded = false }: {
  automationId: string;
  /** Inside the automation's header and tabs ([id] layout): no page frame or back link of its own. */
  embedded?: boolean;
}) {
  const shared = useSharedAutomation();
  const [loaded, setLoaded] = useState<AutomationRecord | null>(null);
  // A version restored while the editor is open replaces what is being edited:
  // the builder starts again from it. One restored earlier came with the load.
  const [restoredBefore] = useState(shared?.restored?.count ?? 0);
  const restored = shared?.restored && shared.restored.count > restoredBefore ? shared.restored : null;
  const automation = restored?.automation ?? loaded;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    fetch(`/api/automations/${automationId}`, { signal: timeLimit() })
      .then(async (response) => {
        const payload = (await response.json().catch(() => ({}))) as { data?: AutomationRecord; error?: string };
        if (response.status === 404) {
          if (active) setError("missing");
          return;
        }
        if (!response.ok || !payload.data) throw new Error(payload.error ?? "Could not load this automation");
        if (active) setLoaded(payload.data);
      })
      .catch(() => {
        if (active) setError("failed");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [automationId, attempt]);

  function retry() {
    setError(null);
    setLoading(true);
    setAttempt((current) => current + 1);
  }

  return (
    <>
      <div className={embedded ? "builder-embedded" : "page-wrap builder-wrap"}>
        {embedded ? null : <Link className="back-link" href="/automations"><ArrowLeft size={16} /> Back to automations</Link>}
        {loading && (
          <InlineContentSkeleton label="Loading automation editor" rows={5} />
        )}
        {!loading && error === "missing" && (
          <section className="builder-card builder-load-error" role="alert">
            <h2>This automation no longer exists</h2>
            <p>It may have been deleted by someone in your workspace.</p>
            <Link className="button button-secondary" href="/automations">Back to automations</Link>
          </section>
        )}
        {!loading && error === "failed" && (
          <section className="builder-card builder-load-error" role="alert">
            <h2>This automation couldn’t be opened</h2>
            <p>Linkar couldn’t load it just now. Nothing has changed, so try again in a moment.</p>
            <button type="button" className="button button-primary" onClick={retry}>
              <RefreshCw size={16} aria-hidden /> Try again
            </button>
          </section>
        )}
        {!loading && !error && automation && (
          <AutomationBuilder
            key={restored?.count ?? 0}
            automationId={automation.id}
            initialName={automation.name}
            initialDefinition={automation.definition}
            initialInstagramAccountId={automation.instagramAccountId}
            initialFacebookPageId={automation.facebookPageId}
            initialPriority={automation.priority}
            initialStatus={automation.status}
            embedded={embedded}
            attachedToPost={isNextPostCampaign(automation.definition) && Boolean(automation.boundMediaId)}
            onSaved={(saved, intent) => (intent === "activate" ? shared?.showTurnedOn(saved) : shared?.adopt(saved))}
          />
        )}
      </div>
    </>
  );
}
