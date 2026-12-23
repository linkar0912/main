import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getRepository } from "@/src/lib/repository-provider";
import type { AutomationRecord, AutomationRepository } from "@/src/lib/repository";
import { collectsEmail } from "@/src/lib/automation-analytics";
import { paymentFailedUntil } from "@/src/lib/billing/failed-payment";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import type { ReplyCounts } from "@/src/lib/reply-counts";
import { recentDays, workspaceTimeZone, type WorkspaceDay } from "@/src/lib/workspace-day";

export const runtime = "nodejs";

const TIMESERIES_DAYS = 14;
/** Windows the Insights range control offers; anything else falls back to 14. */
const ALLOWED_DAYS = new Set([7, 14, 30]);

/**
 * Each view runs 4 to 12 queries, and Home, Insights and the automations list
 * all ask for them, so the same answer is shared per workspace and view for
 * this long. A request that arrives while the same answer is still loading
 * waits for that load instead of starting another one.
 */
const INSIGHTS_CACHE_MS = 30_000;
/** A load still running after this long no longer blocks a fresh one. */
const INSIGHTS_IN_FLIGHT_MS = 60_000;
const INSIGHTS_CACHE_ENTRIES = 500;
/** Queries one request keeps in flight; the rest wait for a free connection slot. */
const QUERY_CONCURRENCY = 6;

type InsightsCacheEntry = { expiresAt: number; value: Promise<unknown> };
const insightsCache = new Map<string, InsightsCacheEntry>();

function sharedInsights<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = insightsCache.get(key);
    if (hit && hit.expiresAt > now) return hit.value as Promise<T>;
    if (insightsCache.size >= INSIGHTS_CACHE_ENTRIES) {
        for (const [entryKey, entry] of insightsCache) {
            if (entry.expiresAt <= now) insightsCache.delete(entryKey);
        }
        const oldest = insightsCache.keys().next();
        if (insightsCache.size >= INSIGHTS_CACHE_ENTRIES && !oldest.done) insightsCache.delete(oldest.value);
    }
    const value = load();
    const entry: InsightsCacheEntry = { expiresAt: now + INSIGHTS_IN_FLIGHT_MS, value };
    insightsCache.set(key, entry);
    value.then(
        () => { entry.expiresAt = Date.now() + INSIGHTS_CACHE_MS; },
        // A failure is never shared beyond the requests already waiting on it.
        () => { if (insightsCache.get(key) === entry) insightsCache.delete(key); },
    );
    return value;
}

type TaskResults<T extends readonly (() => Promise<unknown>)[]> = {
    -readonly [K in keyof T]: T[K] extends () => Promise<infer R> ? R : never;
};

/**
 * Runs the queries with at most QUERY_CONCURRENCY in flight, results in task
 * order. Each statement holds a pooled connection for its whole round trip,
 * so one page firing them all at once took most of the web pool from everyone else.
 */
async function runLimited<const T extends readonly (() => Promise<unknown>)[]>(tasks: T): Promise<TaskResults<T>> {
    const results: unknown[] = new Array(tasks.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
        while (!failed && next < tasks.length) {
            const index = next;
            next += 1;
            try {
                results[index] = await tasks[index]();
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(QUERY_CONCURRENCY, tasks.length) }, worker));
    return results as TaskResults<T>;
}

type InsightsWindow = { days: number; timeZone: string; all: WorkspaceDay[]; since: string; sinceBefore: string };

/**
 * The last `days` days in the workspace's time zone (today included) and as
 * many before them, for the comparison Home and Insights put into words ("up
 * 18% on the previous 14 days").
 */
async function insightsWindow(repository: AutomationRepository, workspaceId: string, days: number): Promise<InsightsWindow> {
    const timeZone = workspaceTimeZone(await repository.getSavedTimeZone(workspaceId));
    const all = recentDays(days * 2, timeZone);
    return { days, timeZone, all, since: all[days].startsAt, sinceBefore: all[0].startsAt };
}

function countReplies(repository: AutomationRepository, workspaceId: string, window: InsightsWindow, automationId?: string) {
    return repository.countReplies(workspaceId, window.all.map((day) => day.startsAt), automationId);
}

/** The chart, and the different people reached in the window: someone who got replies on two days is in both days, but one person. */
function replyFigures(window: InsightsWindow, replies: ReplyCounts) {
    const series = (figure: "sent" | "people") => window.all.slice(window.days)
        .map(({ day }, index) => ({ day, count: replies.days[window.days + index][figure] }));
    return {
        timeseries: { days: window.days, timeZone: window.timeZone, participantsPerDay: series("people"), sentPerDay: series("sent") },
        reached: replies.recent.people,
    };
}

/** WorkspaceUsagePeriod.periodStart for the current UTC month. */
function currentPeriodStart(): string {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/**
 * Plan usage = the metered quantity the plan actually limits: messages
 * reserved against the monthly delivery allowance, next to that allowance
 * (null = unlimited). Workspace-wide by nature, even on a campaign page.
 * Two queries, returned as tasks so they share the caller's concurrency limit.
 */
function planUsageTasks(repository: AutomationRepository, workspaceId: string) {
    return [
        () => repository.getWorkspaceUsage(workspaceId, currentPeriodStart()),
        () => getEntitlementService().getMonthlyDeliveryLimit(workspaceId).catch(() => null),
    ] as const;
}

function planUsage(usage: { deliveriesReserved: number }, monthlyDeliveryLimit: number | null) {
    return { deliveriesThisMonth: usage.deliveriesReserved, monthlyDeliveryLimit };
}

/**
 * include=automation: the series, what became of this automation's replies,
 * its comment-to-link funnel and per-post numbers - all for people and
 * replies inside the window - and the same totals for the window before.
 */
async function automationAnalytics(repository: AutomationRepository, workspaceId: string, automation: AutomationRecord, days: number) {
    const automationId = automation.id;
    const window = await insightsWindow(repository, workspaceId, days);
    const { since, sinceBefore } = window;
    // Email-capture automations also count people asked and captured; nothing
    // else has those steps, so nothing else pays for them.
    const capturing = collectsEmail(automation);
    const [captureNow, captureWide, replies, outcomesNow, outcomesWide, journey, journeyBefore, media] = await runLimited([
        async () => capturing ? repository.countEmailCaptureFunnel(workspaceId, automationId, since) : null,
        async () => capturing ? repository.countEmailCaptureFunnel(workspaceId, automationId, sinceBefore) : null,
        () => countReplies(repository, workspaceId, window, automationId),
        // Counted for this automation only, not for every one in the workspace.
        () => repository.countReplyOutcomes(workspaceId, since, automationId),
        () => repository.countReplyOutcomes(workspaceId, sinceBefore, automationId),
        () => repository.countParticipantFunnel(workspaceId, automationId, since),
        () => repository.countParticipantFunnel(workspaceId, automationId, sinceBefore, since),
        () => repository.countParticipantsByMedia(workspaceId, automationId, since),
    ]);
    const { sent = 0, failed = 0, tooLate = 0, notNeeded = 0 } = outcomesNow[0] ?? {};
    return {
        ...replyFigures(window, replies),
        outcome: { sent, failed, tooLate, notNeeded },
        journey,
        clicks: journey.clicked,
        mediaPerformance: media.sort((a, b) => b.matched - a.matched).slice(0, 5),
        // Messaged is people reached, so both figures on the page agree.
        capture: captureNow && { messaged: replies.recent.people, ...captureNow },
        previous: {
            sent: replies.before.sent,
            reached: replies.before.people,
            failed: Math.max(0, (outcomesWide[0]?.failed ?? 0) - failed),
            clicks: journeyBefore.clicked,
            captured: captureNow && captureWide ? Math.max(0, captureWide.captured - captureNow.captured) : 0,
            journey: journeyBefore,
        },
    };
}

// GET /api/insights?automationId=<optional>&include=usage|overview|automation&days=7|14|30
// Funnel counts over the participant lifecycle, a daily time series (14 days
// unless `days` asks for 7 or 30) with the previous window's totals, per-post
// performance for link analytics, and per-automation send outcomes.
//
// `include` narrows the work to what the caller actually renders, because every
// omitted field is a database query saved on a page that is waiting to paint:
//   usage    - plan usage only (the campaign activity sidebar, Home's limit check),
//              and until when the plan stays after a payment that failed (Home).
//   overview - the series, previous-window totals and captured/opted-out totals
//              (Home). Skips the funnel, per-post performance, per-automation
//              outcomes and the usage count, none of which the dashboard displays.
//   automation - one automation's analytics (requires automationId): series,
//              outcomes, funnel, clicks and top posts inside the window, with
//              the previous window's totals; for email-capture automations
//              also the people messaged, asked and captured (`capture`). No
//              workspace-wide contact totals.
//   (absent) - everything, for the full insights surface.
// What counts as a reply, a person and a click: src/lib/reply-counts.ts.
export async function GET(request: Request) {
    const session = await getValidatedSession(request);
    if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const repository = getRepository();
    const params = new URL(request.url).searchParams;
    const automationId = params.get("automationId") ?? undefined;
    const automation = automationId ? await repository.getAutomation(session.workspaceId, automationId) : null;
    if (automationId && !automation) {
        return NextResponse.json({ error: "Automation not found" }, { status: 404 });
    }

    const include = params.get("include");
    const view = include === "usage" || include === "automation" || include === "overview" ? include : "all";
    const requestedDays = Number(params.get("days"));
    const days = ALLOWED_DAYS.has(requestedDays) ? requestedDays : TIMESERIES_DAYS;
    if (view === "automation" && !automation) {
        return NextResponse.json({ error: "automationId is required" }, { status: 400 });
    }

    const workspaceId = session.workspaceId;
    const cacheKey = [workspaceId, view, automationId ?? "", days].join("|");
    return NextResponse.json(await sharedInsights(cacheKey, async () => {
        if (view === "usage") {
            const [usage, monthlyDeliveryLimit, failedUntil] = await runLimited([
                ...planUsageTasks(repository, workspaceId),
                () => paymentFailedUntil(workspaceId),
            ]);
            return { usage: { ...planUsage(usage, monthlyDeliveryLimit), ...(failedUntil ? { paymentFailedUntil: failedUntil } : {}) } };
        }
        // One automation's analytics view (its Overview tab). Everything is
        // inside the chosen window, plus the window before it for the
        // "up 18% on the previous 7 days" lines.
        if (view === "automation" && automation) return automationAnalytics(repository, workspaceId, automation, days);
        if (view === "overview") return overviewInsights(repository, workspaceId, automationId, days);
        return fullInsights(repository, workspaceId, automationId, days);
    }));
}

// Contacts are workspace records with no automation column, so these two
// totals cannot be narrowed to one automation; the response says so instead
// of letting a campaign view present them as its own.
const contactTotalsScope = "workspace" as const;

async function overviewInsights(repository: AutomationRepository, workspaceId: string, automationId: string | undefined, days: number) {
    const window = await insightsWindow(repository, workspaceId, days);
    const [replies, capturedEmails, optedOut] = await runLimited([
        () => countReplies(repository, workspaceId, window, automationId),
        () => repository.countCapturedContacts(workspaceId),
        () => repository.countSuppressedContacts(workspaceId),
    ]);
    return {
        ...replyFigures(window, replies),
        previous: { sent: replies.before.sent, reached: replies.before.people },
        capturedEmails,
        optedOut,
        contactTotalsScope,
    };
}

async function fullInsights(repository: AutomationRepository, workspaceId: string, automationId: string | undefined, days: number) {
    const window = await insightsWindow(repository, workspaceId, days);
    const [funnel, journey, inWindow, before, replies, mediaPerformance, outcomes, capturedEmails, optedOut, usage, monthlyDeliveryLimit] = await runLimited([
        () => repository.countParticipantsByState(workspaceId, automationId || undefined),
        () => repository.countParticipantFunnel(workspaceId, automationId),
        () => repository.countParticipantFunnel(workspaceId, automationId, window.since),
        () => repository.countParticipantFunnel(workspaceId, automationId, window.sinceBefore, window.since),
        () => countReplies(repository, workspaceId, window, automationId),
        () => repository.countParticipantsByMedia(workspaceId, automationId),
        () => repository.countReplyOutcomes(workspaceId, window.since, automationId),
        () => repository.countCapturedContacts(workspaceId),
        () => repository.countSuppressedContacts(workspaceId),
        ...planUsageTasks(repository, workspaceId),
    ]);

    return {
        funnel,
        // Cumulative "reached at least this step" counts. `funnel` above is
        // where each person is right now, which doesn't read as a funnel.
        journey,
        ...replyFigures(window, replies),
        // Of the people who commented in the window, as on an automation's page.
        clicks: inWindow.clicked,
        previous: { sent: replies.before.sent, reached: replies.before.people, clicks: before.clicked },
        // What became of each automation's replies inside the same window as the series.
        automations: outcomes,
        mediaPerformance: mediaPerformance
            .sort((a, b) => b.matched - a.matched)
            .slice(0, 10),
        capturedEmails,
        optedOut,
        contactTotalsScope,
        usage: planUsage(usage, monthlyDeliveryLimit),
    };
}
