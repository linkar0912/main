import "server-only";

import { dispatchConfiguredIncidentAlerts } from "./alerts";
import { evaluateSystemIncidents, prismaIncidentRepository, reconcileSystemIncidents, unansweredChecks, unobservedIncidentFingerprints } from "./incidents";
import { getAdminSystemService } from "./service";
import { reconcileWithBilling } from "./billing-incidents";

export function createSystemMonitor(dependencies: {
  snapshot: () => Promise<Awaited<ReturnType<ReturnType<typeof getAdminSystemService>["snapshot"]>>>;
  evaluate: typeof evaluateSystemIncidents;
  reconcile: typeof reconcileSystemIncidents;
  dispatch: typeof dispatchConfiguredIncidentAlerts;
  now: () => Date;
} = {
  snapshot: () => getAdminSystemService().snapshot(),
  evaluate: evaluateSystemIncidents,
  reconcile: reconcileWithBilling,
  dispatch: dispatchConfiguredIncidentAlerts,
  now: () => new Date(),
}) {
  let running = false;
  // How many checks in a row each part has left unanswered. One slow answer
  // says nothing; several in a row are a problem of their own.
  const missedChecks = new Map<string, number>();
  return {
    async run() {
      if (running) return { skipped: true } as const;
      running = true;
      try {
        const now = dependencies.now();
        const snapshot = await dependencies.snapshot();
        const unanswered = unansweredChecks(snapshot);
        for (const part of missedChecks.keys()) if (!unanswered.includes(part)) missedChecks.delete(part);
        for (const part of unanswered) missedChecks.set(part, (missedChecks.get(part) ?? 0) + 1);
        const candidates = dependencies.evaluate(snapshot, now, missedChecks);
        const lifecycle = await dependencies.reconcile(candidates, prismaIncidentRepository, now, unobservedIncidentFingerprints(snapshot));
        const alerts = await dependencies.dispatch(now);
        return { skipped: false, candidates: candidates.length, lifecycleChanges: lifecycle.length, alertsDelivered: alerts.delivered } as const;
      } finally {
        running = false;
      }
    },
  };
}
