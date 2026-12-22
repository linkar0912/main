import type { AdminProbe, AdminSystemSnapshot } from "./types";

// Shared by the Service health page and the Overview badge, so the two can
// never disagree. Plain data in, plain data out: it runs on both sides.

export type ServiceProblem = { tone: "warning" | "danger"; title: string; fix: string; href: string };

/** `covers` names the incidents that report the same problem (see incidents.ts), so it is listed once. */
type LiveProblem = ServiceProblem & { covers?: string[] };

const queueNames: Record<string, string> = { webhooks: "Incoming events", bulk: "Bulk sends" };
export function queueName(name: string): string {
  if (queueNames[name]) return queueNames[name];
  const words = name.replaceAll(/[_-]/g, " ");
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : "Queue";
}

const probeFixes: Record<string, string> = {
  "Web app": "Check the web server's logs and the latest deploy.",
  Database: "Check that the database is running and reachable from the web server.",
  "Job queue (Redis)": "Check that Redis is running and REDIS_URL is set on the web server and the worker.",
  "Background worker": "Check that the worker process is running and on the same version as the web app.",
};

function plural(value: number, one: string, many: string): string {
  return `${value.toLocaleString("en-IN")} ${value === 1 ? one : many}`;
}

function probeProblem(name: string, probe: AdminProbe, covers: string): LiveProblem {
  const detail = probe.detail ? `${probe.detail.replace(/\.$/, "")}. ` : "";
  if (probe.state === "unknown") {
    return { tone: "warning", title: `${name} could not be checked`, fix: `${detail}This page can't say whether it works. Reload in a minute; if it stays like this, treat it as down.`, href: "#services", covers: [covers] };
  }
  return {
    tone: probe.state === "unavailable" ? "danger" : "warning",
    title: probe.state === "unavailable" ? `${name} is down` : `${name} needs attention`,
    fix: `${detail}${probeFixes[name]}`,
    href: "#services",
    covers: [covers],
  };
}

/**
 * Everything on the Service health page that needs the owner, in one list,
 * each with what to do and where to do it. An empty list means "All systems
 * normal". Failed jobs alone are routine churn, so they show in Background
 * jobs, not here, until enough fail within an hour to open an incident.
 */
export function serviceProblems(snapshot: AdminSystemSnapshot): ServiceProblem[] {
  const { web, database, redis, worker } = snapshot;
  const redisUp = redis.state === "healthy";
  const services: LiveProblem[] = [];
  // The web app's state is that of the database and Redis it needs, and the
  // worker's heartbeat and the queues live in Redis: one cause, one entry.
  if (web.state !== "healthy" && redisUp && database.state === "healthy") services.push(probeProblem("Web app", web, "component:web"));
  if (database.state !== "healthy") services.push(probeProblem("Database", database, "component:database"));
  if (!redisUp) services.push(probeProblem("Job queue (Redis)", redis, "component:redis"));
  if (worker.state !== "healthy" && (redisUp || worker.state !== "unknown")) services.push(probeProblem("Background worker", worker, "component:worker"));
  if (snapshot.operationalDataAvailable === false && database.state === "healthy") {
    services.push({ tone: "warning", title: "Incident and workload numbers could not be loaded", fix: "The database query for them failed or timed out. Check the database, then reload this page.", href: "#incidents", covers: ["system:counts"] });
  }

  const rest: LiveProblem[] = [];
  for (const queue of snapshot.queues) {
    const source = `queue:${queue.name}`;
    if (!queue.configured || queue.paused === null) {
      if (!redisUp) continue;
      rest.push({ tone: "warning", title: `${queueName(queue.name)} queue could not be checked`, fix: "Redis answers, but the queue gave no answer in time. Reload in a minute; if it stays like this, restart the worker.", href: "#jobs", covers: [`${source}:unavailable`] });
    } else if (queue.paused) {
      rest.push({ tone: "warning", title: `${queueName(queue.name)} queue is paused`, fix: "Nothing in it runs until it is resumed. Resume it once the cause is fixed.", href: "#jobs", covers: [`${source}:paused`, `${source}:backlog`] });
    }
  }
  const stuck = Math.max(snapshot.stuckClaims ?? 0, snapshot.reconciliation.expiredDeliveryClaims ?? 0);
  if (stuck > 0) {
    rest.push({ tone: "warning", title: `${plural(stuck, "message send", "message sends")} stopped without a result`, fix: "Use Re-check stuck sends under Background jobs.", href: "#jobs", covers: ["deliveries:expired-claims"] });
  }
  for (const item of snapshot.configurationPresence) {
    if (item.present) continue;
    rest.push({ tone: "warning", title: `${item.requirement} ${item.requirement.endsWith("s") ? "are" : "is"} not set up`, fix: item.fix ?? "Add its settings on the web server, then redeploy.", href: "#setup", covers: /razorpay/i.test(item.requirement) ? ["billing:configuration"] : [] });
  }
  if (!snapshot.billing.configured && !snapshot.configurationPresence.some((item) => !item.present && /razorpay/i.test(item.requirement))) {
    rest.push({ tone: "warning", title: "Razorpay billing is not set up", fix: "Customers cannot pay for plans until its keys and plan IDs are set on the web server.", href: "#setup", covers: ["billing:configuration"] });
  }
  if ((snapshot.billing.failedWebhooksLastHour ?? 0) > 0) {
    rest.push({ tone: "warning", title: `${plural(snapshot.billing.failedWebhooksLastHour ?? 0, "billing update", "billing updates")} from Razorpay failed in the last hour`, fix: "Check the webhook deliveries in the Razorpay dashboard; Razorpay retries failed ones.", href: "#setup", covers: ["billing:webhooks:failed"] });
  }
  if ((snapshot.billing.driftedSubscriptions ?? 0) > 0) {
    rest.push({ tone: "warning", title: `${plural(snapshot.billing.driftedSubscriptions ?? 0, "customer payment needs", "customer payments need")} attention`, fix: "In the last 7 days, a charge failed or a payment was made but never confirmed. The workspace list says “Last payment failed” next to the customer, and Payments on the workspace’s page asks Razorpay again.", href: "/admin/workspaces", covers: ["billing:subscriptions:drift"] });
  }
  if ((snapshot.deletionJobs.failed ?? 0) > 0) {
    rest.push({ tone: "danger", title: `${plural(snapshot.deletionJobs.failed ?? 0, "permanent deletion", "permanent deletions")} failed`, fix: "Open Delete data to see why and retry.", href: "/admin/deletions", covers: ["deletions:failed"] });
  }
  if ((snapshot.unrecordedActions?.missing ?? 0) > 0) {
    rest.push({ tone: "warning", title: `${plural(snapshot.unrecordedActions?.missing ?? 0, "admin action has", "admin actions have")} no result in the audit log`, fix: "It may have been made all the same. Open the log to see which, then check the record.", href: "/admin/audit?phase=UNFINISHED", covers: ["audit:unrecorded"] });
  }

  const active = snapshot.incidents.filter((incident) => incident.status !== "RESOLVED");
  const reported = new Set([...services, ...rest].flatMap((problem) => problem.covers ?? []));
  // The page and the monitor look at different moments, so an incident no live
  // check confirms is still listed. One that a check does confirm only lends
  // it its severity.
  const critical = new Set(active.filter((incident) => incident.severity === "CRITICAL").map((incident) => incident.fingerprint));
  const live = (problem: LiveProblem): ServiceProblem => {
    const { covers = [], ...shown } = problem;
    return covers.some((fingerprint) => critical.has(fingerprint)) ? { ...shown, tone: "danger" } : shown;
  };
  const problems: ServiceProblem[] = [
    ...services.map(live),
    ...active
      .filter((incident) => !incident.fingerprint || !reported.has(incident.fingerprint))
      .map((incident): ServiceProblem => ({ tone: incident.severity === "CRITICAL" ? "danger" : "warning", title: incident.title, fix: incident.detail, href: "#incidents" })),
    ...rest.map(live),
  ];
  // Outages before warnings; otherwise keep the page's top-to-bottom order.
  return [...problems.filter((problem) => problem.tone === "danger"), ...problems.filter((problem) => problem.tone === "warning")];
}
