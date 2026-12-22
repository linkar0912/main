"use client";

import { slidingThumbRef } from "@/src/components/ui/use-sliding-thumb";
import {
  Check,
  ChevronRight,
  Clock,
  ExternalLink,
  Minus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CampaignPerformanceSkeleton } from "./skeleton";
import { SectionCard } from "./page-header";
import { useCanManage, usePlanRefusal } from "./plan-notice";
import { StatusBadge, type StatusTone } from "./ui/status-badge";
import { AutomationFunnel } from "./automation-funnel";
import { PerformanceFigure } from "./performance-figures";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { funnelSteps } from "@/src/lib/automation-analytics";
import type { ParticipantState } from "@/src/lib/repository";
import { timeLimit } from "@/src/lib/client/time-limit";
import { formatDateTime, formatRelativeTime } from "@/src/lib/format-date";
import {
  FOLLOWED_STATES,
  OPTED_IN_OR_LATER_STATES,
  type ParticipantActivitySummary,
  type ParticipantFunnelSummary,
} from "@/src/lib/automation/activity-summary";

export type { ParticipantActivitySummary, ParticipantFunnelSummary };

export type FacebookPageActivitySummary = {
  id: string;
  provider: "FACEBOOK";
  surface: "COMMENT";
  connectionName: string;
  eventType: "comment.created";
  result: "PROCESSING" | "SENT" | "SKIPPED" | "FAILED";
  authorName?: string;
  commentPreview?: string;
  safeErrorCode?: string;
  replyPreview?: string;
  createdAt: string;
};

const FUNNEL_STAGES: { key: keyof ParticipantFunnelSummary; label: string }[] = [
  { key: "commented", label: "Commented" },
  { key: "openingSent", label: "Got the DM" },
  { key: "optedIn", label: "Opted in" },
  { key: "followed", label: "Followed" },
  { key: "linkSent", label: "Got the link" },
];

const JOURNEY_STEPS = ["Comment", "DM", "Opt-in", "Follow", "Link"] as const;

const IN_PROGRESS_STATES = new Set<ParticipantState>([
  "COMMENT_MATCHED",
  "OPENING_SENT",
  "OPTED_IN",
  "FOLLOW_REQUIRED",
  "FOLLOW_VERIFIED",
]);

type FeedFilter = "all" | "progress" | "delivered" | "attention";

const FEED_FILTERS: { key: FeedFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "progress", label: "In progress" },
  { key: "delivered", label: "Delivered" },
  { key: "attention", label: "Needs attention" },
];

function formatTimestamp(value?: string): string {
  if (!value) return "not yet";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "not yet" : formatDateTime(date);
}

/** Where a participant is, in the funnel's own words - never the raw enum. */
const PARTICIPANT_STATES: Record<ParticipantState, [StatusTone, string]> = {
  COMMENT_MATCHED: ["neutral", "Commented"],
  OPENING_SENT: ["neutral", "Got the DM"],
  OPTED_IN: ["neutral", "Opted in"],
  FOLLOW_REQUIRED: ["neutral", "Needs to follow"],
  FOLLOW_VERIFIED: ["neutral", "Followed"],
  LINK_SENT: ["success", "Got the link"],
  EXPIRED: ["neutral", "Expired"],
  FAILED: ["danger", "Failed"],
};

function participantStateLabel(state: ParticipantState): string {
  return PARTICIPANT_STATES[state]?.[1] ?? state.charAt(0) + state.slice(1).toLowerCase().replaceAll("_", " ");
}

/** "REELS" -> "Reel": the media type as a person would say it. */
function mediaTypeLabel(media: { mediaProductType?: string; mediaType?: string }): string {
  const kind = (media.mediaProductType ?? media.mediaType ?? "").toUpperCase();
  if (kind === "REELS") return "Reel";
  if (kind === "STORY") return "Story";
  if (kind === "VIDEO") return "Video";
  if (kind === "CAROUSEL_ALBUM") return "Carousel";
  return "Post";
}

/** Facebook skip/failure reasons the API is allowed to expose, in plain words. */
const FACEBOOK_REASONS: Record<string, string> = {
  permission_missing: "Missing a Facebook permission. Reconnect the Page in Settings.",
  connection_unhealthy: "The Page connection needs attention. Reconnect it in Settings.",
  invalid_channel_definition: "This automation's setup doesn't fit Facebook. Open it and save again.",
  facebook_api_error: "Facebook didn't accept the reply.",
  facebook_delivery_failed: "The reply couldn't be posted.",
  delivery_failed: "The reply couldn't be posted.",
  daily_send_limit: "Today's reply limit was reached.",
  monthly_limit: "Your plan's messages for this month are used up.",
  // Same words as publicReplySkipMessage in src/lib/automation/send-rate-limiter.ts.
  public_reply_hourly_limit: "Hourly limit for public replies reached. No more are posted this hour, to keep the account safe.",
  public_reply_tapered: "Busy hour. Fewer comments get a public reply as volume rises, to keep the account safe.",
  page_limited: "Facebook has limited this Page, so Linkar paused its replies for a while.",
  "outside scheduled window": "Came in outside this automation's active hours.",
  "replyOncePerUser is set and this sender already received a reply": "Already replied to this person once.",
};

function facebookReason(code: string): string {
  return FACEBOOK_REASONS[code] ?? "The reply couldn't be posted.";
}

function hasRecordedError(participant: ParticipantActivitySummary): boolean {
  return Boolean(participant.publicReplyError || participant.openingError || participant.finalDeliveryError);
}

function matchesFeedFilter(participant: ParticipantActivitySummary, filter: FeedFilter): boolean {
  if (filter === "progress") return IN_PROGRESS_STATES.has(participant.state);
  if (filter === "delivered") return participant.finalDeliveryStatus === "SENT";
  if (filter === "attention") {
    return participant.state === "FAILED" || participant.state === "EXPIRED" || hasRecordedError(participant);
  }
  return true;
}

function matchesSearch(participant: ParticipantActivitySummary, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    participant.matchedKeyword ?? "",
    participant.instagramUsername ?? "",
    participant.sourceMediaSnapshot.caption ?? "",
    participantStateLabel(participant.state),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

type JourneyStepState = "done" | "current" | "failed" | "expired" | "upcoming";

function journeyStepStates(participant: ParticipantActivitySummary): JourneyStepState[] {
  const done = [
    true,
    participant.openingStatus === "SENT",
    participant.optedIn ?? OPTED_IN_OR_LATER_STATES.has(participant.state),
    participant.followStatus === true || FOLLOWED_STATES.has(participant.state),
    participant.finalDeliveryStatus === "SENT",
  ];
  let current = done.findIndex((step) => !step);
  if (current === -1) current = done.length - 1;
  const terminal: "failed" | "expired" | null =
    participant.state === "FAILED" ? "failed" : participant.state === "EXPIRED" ? "expired" : null;
  return done.map((complete, index) => {
    if (complete) return "done";
    if (index === current && terminal) return terminal;
    if (index === current) return "current";
    return "upcoming";
  });
}

type Tone = "ok" | "bad" | "wait" | "skip";

const TONE_ICONS: Record<Tone, typeof Check> = { ok: Check, bad: X, wait: Clock, skip: Minus };

function statusTone(status?: string): Tone {
  switch ((status ?? "").toUpperCase()) {
    case "SENT":
    case "DELIVERED":
      return "ok";
    case "FAILED":
      return "bad";
    case "SKIPPED":
    case "SUPPRESSED":
    case "WINDOW_CLOSED":
      return "skip";
    default:
      return "wait";
  }
}

function followSummary(participant: ParticipantActivitySummary): string {
  if (participant.followCheckFailed) return "Instagram didn't say whether they follow you";
  if (participant.followStatus === true) return `Following · checked ${formatTimestamp(participant.followCheckedAt)}`;
  if (participant.followStatus === false) return `Not following yet · checked ${formatTimestamp(participant.followCheckedAt)}`;
  return "Not checked yet";
}

function statusBadgeLabel(status: string): string {
  return status.charAt(0) + status.slice(1).toLowerCase();
}

function deliveryLabel(participant: ParticipantActivitySummary): string {
  if (participant.finalDeliveryStatus === "SENT") {
    return participant.finalDeliveredAt ? `Delivered ${formatRelativeTime(participant.finalDeliveredAt)}` : "Delivered";
  }
  if (participant.finalDeliveryStatus === "FAILED" || participant.state === "FAILED") return "Needs a retry";
  if (participant.state === "EXPIRED") return "Window closed";
  if (["SKIPPED", "SUPPRESSED", "WINDOW_CLOSED"].includes(participant.finalDeliveryStatus)) return "Skipped";
  return "In progress";
}

function ParticipantStateBadge({ state }: { state: ParticipantState }) {
  const [tone] = PARTICIPANT_STATES[state] ?? ["neutral"];
  return <StatusBadge tone={tone} label={participantStateLabel(state)} />;
}

function Diagnostic({ label, tone, detail }: { label: string; tone: Tone; detail: string }) {
  const Icon = TONE_ICONS[tone];
  return (
    <div className={`diagnostic tone-${tone}`}>
      <dt>
        <span className="diagnostic-icon" aria-hidden><Icon size={12} strokeWidth={2.6} /></span>
        {label}
      </dt>
      <dd>{detail}</dd>
    </div>
  );
}

/**
 * The campaign's funnel over everyone on record, drawn with the same funnel as
 * the Overview tab: counts, bars against the first step, each step's share of
 * the one before, and the biggest drop in one sentence.
 */
function FunnelChart({ summary }: { summary: ParticipantFunnelSummary }) {
  const steps = funnelSteps(FUNNEL_STAGES.map((stage) => ({ key: stage.key, label: stage.label, count: summary[stage.key] })));
  return (
    <SectionCard
      className="campaign-funnel"
      title="From comment to link"
      description="People who commented in the last 90 days, and how far they got."
      aria-label="Campaign funnel"
    >
      <AutomationFunnel steps={steps} label="Steps from comment to link" />
    </SectionCard>
  );
}

/** The campaign's key numbers in the Home / Overview figure style, for everyone on record. */
function CampaignKpis({ summary, attention, loaded }: {
  summary: ParticipantFunnelSummary;
  attention: number;
  loaded: number;
}) {
  const deliveredRate = summary.commented > 0 ? Math.round((summary.linkSent / summary.commented) * 100) : 0;
  return (
    <section className="surface campaign-summary" aria-labelledby="campaign-summary-title">
      <div className="campaign-summary-head">
        <h2 id="campaign-summary-title">Last 90 days</h2>
        <p>People are counted once, however often they commented. Linkar keeps a person’s record for 90 days after their last step. The Overview tab has the last 7, 14 or 30 days.</p>
      </div>
      <div className="perf-figures auto-figures" role="list" aria-label="Campaign summary">
        <PerformanceFigure value={summary.commented} label="Commented" tone="plain" note="People who matched the trigger" />
        <PerformanceFigure value={summary.linkSent} label="Links delivered" tone="plain" note={`${deliveredRate}% of commenters`} />
        <PerformanceFigure
          value={summary.linkSent > 0 ? Math.round((summary.clicked / summary.linkSent) * 100) : null}
          suffix="%"
          label="Link clicks"
          tone="plain"
          note={summary.linkSent > 0
            ? `${summary.clicked.toLocaleString("en-IN")} of ${summary.linkSent.toLocaleString("en-IN")} people opened their link`
            : "Nobody has got the link yet"}
        />
        <PerformanceFigure value={attention} label="Needs attention" tone="plain" note={`In the latest ${loaded.toLocaleString("en-IN")}`} />
      </div>
    </section>
  );
}

function JourneyTrack({ participant }: { participant: ParticipantActivitySummary }) {
  const states = journeyStepStates(participant);
  // Five segments show how far they got; one line names where they are.
  const stalledAt = states.findIndex((state) => state !== "done");
  const caption = stalledAt === -1 ? "Complete" : JOURNEY_STEPS[stalledAt];
  const stopped = participant.state === "FAILED" || participant.state === "EXPIRED";
  return (
    <div className="journey-cell">
      <ol className="journey-steps" aria-label="Participant journey">
        {JOURNEY_STEPS.map((label, index) => (
          <li key={label} className={`is-${states[index]}`} title={label}>
            <span className="journey-label sr-only">{label}</span>
          </li>
        ))}
      </ol>
      <span className="journey-meta">
        {stalledAt === -1 ? null : <span className="journey-prefix">{stopped ? "Stopped at" : "Waiting on"} </span>}
        <span className={`journey-caption${stalledAt === -1 ? " is-complete" : ""}`}>{caption}</span>
      </span>
    </div>
  );
}

function ParticipantIdentity({ participant }: { participant: ParticipantActivitySummary }) {
  const username = participant.instagramUsername?.trim().replace(/^@+/, "");
  const meta = [
    participant.createdAt ? formatRelativeTime(participant.createdAt) : "",
    participant.variantLabel ? `Variant ${participant.variantLabel}` : "",
  ].filter(Boolean);
  return (
    <div className="row-identity">
      <span className="participant-initial" aria-hidden>{(username ?? "?").slice(0, 1).toUpperCase()}</span>
      <div className="participant-copy">
        <span className="participant-handle">{username ? `@${username}` : "Instagram user"}</span>
        <span className="participant-meta">
          {meta.map((item, index) => (
            <span key={item}>
              {index === 0 && participant.createdAt ? (
                <time dateTime={participant.createdAt} title={formatDateTime(participant.createdAt)}>{item}</time>
              ) : item}
            </span>
          ))}
          {participant.matchedKeyword ? <span className="participant-keyword">“{participant.matchedKeyword}”</span> : null}
        </span>
      </div>
    </div>
  );
}

/** What became of "Retry delivery", shown in the person's own row. */
type RetryOutcome = { participantId: string; message: string; failed: boolean };

function ActivityRow({
  participant,
  onRetry,
  retrying,
  retryOutcome,
}: {
  participant: ParticipantActivitySummary;
  onRetry?: () => void;
  retrying?: boolean;
  retryOutcome?: RetryOutcome;
}) {
  const media = participant.sourceMediaSnapshot;
  const publicReplyDetail = `${statusBadgeLabel(participant.publicReplyStatus)}${participant.publicReplyError ? ` - ${participant.publicReplyError}` : ""}`;
  const openingDetail = `${statusBadgeLabel(participant.openingStatus)}${participant.openingError ? ` - ${participant.openingError}` : ""}`;
  const deliveryDetail = [
    `${statusBadgeLabel(participant.finalDeliveryStatus)}${participant.finalDeliveryError ? ` - ${participant.finalDeliveryError}` : ""}`,
    participant.finalDeliveredAt ? `Delivered ${formatTimestamp(participant.finalDeliveredAt)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const tone = participant.state === "FAILED" ? "bad"
    : participant.state === "EXPIRED" ? "skip"
    : participant.finalDeliveryStatus === "SENT" ? "ok" : "wait";

  return (
    <article className={`activity-row participant-row tone-${tone}`}>
      <div className="activity-row-grid">
        <ParticipantIdentity participant={participant} />
        <JourneyTrack participant={participant} />
        <div className="row-status">
          <ParticipantStateBadge state={participant.state} />
          <span className={`delivery-cell tone-${statusTone(participant.finalDeliveryStatus)}`}>
            {deliveryLabel(participant)}
          </span>
        </div>
        <div className="row-actions">
          {participant.state === "FAILED" && onRetry && (
            <button type="button" className="icon-button" onClick={onRetry} disabled={retrying} title="Retry delivery">
              <RotateCcw size={14} className={retrying ? "is-spinning" : undefined} />
              <span className="sr-only">{retrying ? "Retrying delivery" : "Retry delivery"}</span>
            </button>
          )}
          <a className="icon-button" href={media.permalink} target="_blank" rel="noreferrer" title="View on Instagram">
            <ExternalLink size={14} />
            <span className="sr-only">View on Instagram</span>
          </a>
        </div>
      </div>
      {retryOutcome && (
        <p className={`row-outcome ${retryOutcome.failed ? "form-error" : "form-success"}`} role="status">{retryOutcome.message}</p>
      )}
      {/* The summary docks into the row's action column (CSS); the panel
          opens full width underneath. */}
      <details className="row-detail">
        <summary className="row-detail-toggle" title="Delivery details">
          <ChevronRight size={15} className="row-detail-chevron" aria-hidden="true" />
          <span className="sr-only">Delivery details</span>
        </summary>
        <dl className="activity-diagnostics">
          <Diagnostic label="Public reply" tone={statusTone(participant.publicReplyStatus)} detail={publicReplyDetail} />
          <Diagnostic label="Opening DM" tone={statusTone(participant.openingStatus)} detail={openingDetail} />
          <Diagnostic
            label="Follow check"
            tone={participant.followCheckFailed ? "bad" : participant.followStatus === true ? "ok" : "wait"}
            detail={followSummary(participant)}
          />
          <Diagnostic label="Final delivery" tone={statusTone(participant.finalDeliveryStatus)} detail={deliveryDetail} />
        </dl>
      </details>
    </article>
  );
}

function ActivityTableHead() {
  return (
    <div className="activity-table-head" aria-hidden="true">
      <span>Participant</span>
      <span>Journey</span>
      <span>Status</span>
      <span className="col-actions" />
    </div>
  );
}

function FacebookPageActivityView({ activity }: { activity: FacebookPageActivitySummary[] }) {
  const [result, setResult] = useState("all");
  const connectionName = activity[0]?.connectionName ?? "Facebook Page";
  const visible = result === "all" ? activity : activity.filter((item) => item.result === result);
  const filters = [
    { key: "all", label: "All", count: activity.length },
    { key: "SENT", label: "Sent", count: activity.filter((item) => item.result === "SENT").length },
    { key: "SKIPPED", label: "Skipped", count: activity.filter((item) => item.result === "SKIPPED").length },
    { key: "FAILED", label: "Failed", count: activity.filter((item) => item.result === "FAILED").length },
  ];
  return (
    <SectionCard
      flush
      className="activity-list facebook-page-activity"
      title={`Replies on ${connectionName}`}
      description="Public comment replies only. These replies do not open a Messenger conversation, so they can't be followed by a DM."
    >
      <div className="list-toolbar">
      <div ref={slidingThumbRef} className="segmented filter-chips facebook-result-filters" role="group" aria-label="Facebook Page activity filters">
        {filters.map((filter) => (
          <button
            className={`segmented-option filter-chip${result === filter.key ? " is-on" : ""}`}
            aria-pressed={result === filter.key}
            key={filter.key}
            onClick={() => setResult(filter.key)}
            type="button"
          >
            {filter.label}<span className="chip-count">{filter.count}</span>
          </button>
        ))}
      </div>
      </div>
      {activity.length === 0 ? (
        <div className="empty-state is-inline"><span className="empty-icon"><Radio size={22} /></span><h3>No Page activity yet</h3><p>Matching comments on your Page show up here after Linkar answers them.</p></div>
      ) : visible.length === 0 ? (
        <p className="muted feed-empty">No Page replies match this result.</p>
      ) : (
        <div className="facebook-activity-table">
          <div className="facebook-activity-table-head" aria-hidden="true">
            <span>Person</span><span>Comment</span><span>Reply</span><span>Result</span><span>When</span>
          </div>
          {visible.map((item) => (
            <article className="facebook-activity-row" key={item.id}>
              <div className="facebook-commenter"><span className="facebook-person-mark" aria-hidden="true">{(item.authorName ?? "F").slice(0, 1)}</span><strong>{item.authorName ?? "Facebook user"}</strong></div>
              <p>{item.commentPreview ?? "Comment content unavailable"}</p>
              <p className={`facebook-reply-preview${item.replyPreview ? "" : " is-empty"}`}>{item.replyPreview ?? "No reply sent"}</p>
              <div className="facebook-result-cell">
                <StatusBadge tone={item.result === "FAILED" ? "danger" : item.result === "SENT" ? "success" : "neutral"} label={item.result === "PROCESSING" ? "Sending" : statusBadgeLabel(item.result)} />
                {item.safeErrorCode && <small>{facebookReason(item.safeErrorCode)}</small>}
              </div>
              <time dateTime={item.createdAt} title={formatDateTime(item.createdAt)}>{formatRelativeTime(item.createdAt)}</time>
            </article>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function AutomationActivity({ automationId, aside }: { automationId: string; aside?: ReactNode }) {
  const [participants, setParticipants] = useState<ParticipantActivitySummary[] | null>(null);
  const [facebookActivity, setFacebookActivity] = useState<FacebookPageActivitySummary[] | null>(null);
  const [summary, setSummary] = useState<ParticipantFunnelSummary | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [retryingId, setRetryingId] = useState("");
  const [retryOutcome, setRetryOutcome] = useState<RetryOutcome | null>(null);
  const [feedFilter, setFeedFilter] = useState<FeedFilter>("all");
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(25);
  const exportRefusal = usePlanRefusal("exports");
  const mayExport = useCanManage() && !exportRefusal;

  async function retryParticipant(participantId: string) {
    setRetryingId(participantId);
    setRetryOutcome(null);
    setError("");
    try {
      const response = await fetch(`/api/automations/${automationId}/activity/retry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ participantId }),
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(toReadableApiError(payload, "Could not retry the delivery"));
      setReloadKey((key) => key + 1);
      const { data } = payload as { data?: { outcome: string; message: string } };
      if (data) setRetryOutcome({ participantId, message: data.message, failed: data.outcome === "failed" || data.outcome === "refused" });
    } catch (caught: unknown) {
      setError(requestErrorMessage(caught, "Could not retry the delivery"));
    } finally {
      setRetryingId("");
    }
  }

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    fetch(`/api/automations/${automationId}/activity`, { signal: timeLimit(controller.signal) })
      .then(async (response) => {
        const payload = (await response.json().catch(() => ({}))) as {
          data?: ParticipantActivitySummary[] | FacebookPageActivitySummary[];
          channel?: { provider?: string; surface?: string };
          summary?: ParticipantFunnelSummary;
          needsProfileEnrichment?: boolean;
          error?: string;
        };
        if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not load activity"));
        if (active) {
          if (payload.channel?.provider === "FACEBOOK") {
            setFacebookActivity(payload.data as FacebookPageActivitySummary[]);
            setParticipants([]);
            setSummary(null);
          } else {
            setParticipants(payload.data as ParticipantActivitySummary[]);
            setFacebookActivity(null);
            setSummary(payload.summary ? { ...payload.summary, comments: payload.summary.comments ?? 0, clicked: payload.summary.clicked ?? 0 } : null);
          }
          setError("");
        }
        if (active && payload.needsProfileEnrichment) {
          void fetch(`/api/automations/${automationId}/activity?enrich=1`, { signal: timeLimit(controller.signal) })
            .then(async (response) => response.ok ? response.json() as Promise<{ data?: ParticipantActivitySummary[] }> : null)
            .then((enriched) => {
              if (!active || !enriched?.data) return;
              const names = new Map(enriched.data.map((item) => [item.id, item.instagramUsername]));
              setParticipants((current) => current?.map((item) => ({
                ...item,
                ...(names.get(item.id) ? { instagramUsername: names.get(item.id) } : {}),
              })) ?? null);
            })
            .catch(() => {});
        }
      })
      .catch((caught: unknown) => {
        if (active) setError(requestErrorMessage(caught, "Could not load activity"));
      })
      .finally(() => {
        if (active) setRefreshing(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [automationId, reloadKey]);

  const filtered = useMemo(
    () => (participants ?? []).filter((p) => matchesFeedFilter(p, feedFilter) && matchesSearch(p, query)),
    [participants, feedFilter, query],
  );

  const filterCounts = useMemo(() => {
    const list = participants ?? [];
    return {
      all: list.length,
      progress: list.filter((p) => matchesFeedFilter(p, "progress")).length,
      delivered: list.filter((p) => matchesFeedFilter(p, "delivered")).length,
      attention: list.filter((p) => matchesFeedFilter(p, "attention")).length,
    } satisfies Record<FeedFilter, number>;
  }, [participants]);

  // Everyone in a campaign usually commented on the same one or two Reels, so
  // repeating that Reel's caption on every participant row (previously: once
  // per row, up to 100 times) was the loudest thing on the page and drowned
  // out what actually differs between people. Group by source post instead -
  // the caption renders once per group, and each row can foreground who the
  // person is (a short id, when they showed up, their A/B variant) rather
  // than what they already told you at the top of the group.
  const visibleParticipants = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);
  const groups = useMemo(() => {
    const order: string[] = [];
    const byMedia = new Map<string, ParticipantActivitySummary[]>();
    for (const p of visibleParticipants) {
      const key = p.sourceMediaSnapshot.id;
      if (!byMedia.has(key)) {
        order.push(key);
        byMedia.set(key, []);
      }
      byMedia.get(key)!.push(p);
    }
    return order.map((key) => {
      const rows = byMedia.get(key)!;
      return { key, media: rows[0].sourceMediaSnapshot, participants: rows };
    });
  }, [visibleParticipants]);

  if (error && !participants) {
    return (
      <div className="empty-state" role="alert">
        <h3>Activity didn’t load</h3>
        <p>{error}</p>
        <button className="button button-secondary button-small" type="button" onClick={() => { setError(""); setReloadKey((key) => key + 1); }}>
          <RefreshCw size={15} aria-hidden /> Try again
        </button>
      </div>
    );
  }

  if (!participants) {
    return <CampaignPerformanceSkeleton />;
  }

  if (facebookActivity) return <FacebookPageActivityView activity={facebookActivity} />;

  if (participants.length === 0) {
    return (
      <div className="empty-state">
        <span className="empty-icon"><Radio size={22} /></span>
        <h3>No activity yet</h3>
        <p>Once someone comments on your Reel, their journey shows up here.</p>
      </div>
    );
  }

  const isNarrowed = feedFilter !== "all" || query.trim().length > 0;

  const truncated = summary && summary.comments > participants.length;

  return (
    <div className="activity-list campaign-performance-view">
      {summary && <CampaignKpis summary={summary} attention={filterCounts.attention} loaded={participants.length} />}

      {summary || aside ? (
        <div className={`campaign-overview${aside ? " has-aside" : ""}`}>
          {summary ? <FunnelChart summary={summary} /> : null}
          {aside ? <aside className="campaign-aside" aria-label="Campaign insights">{aside}</aside> : null}
        </div>
      ) : null}

      <SectionCard
        flush
        className="campaign-participants"
        title="Participants"
        description={truncated
          ? `Latest ${participants.length.toLocaleString()} of ${summary.comments.toLocaleString()} comments.${mayExport ? " Export CSV for the full history." : ""}`
          : "Everyone who matched this campaign, newest first."}
        action={(
          <button
            type="button"
            className="icon-button feed-refresh"
            onClick={() => {
              setRefreshing(true);
              setReloadKey((key) => key + 1);
            }}
            disabled={refreshing}
            aria-label="Refresh activity"
            title="Refresh"
          >
            <RefreshCw size={15} className={refreshing ? "is-spinning" : undefined} />
          </button>
        )}
      >
        <div className="list-toolbar">
          <div ref={slidingThumbRef} className="segmented filter-chips" role="group" aria-label="Filter by status">
            {FEED_FILTERS.map((filter) => (
              <button
                key={filter.key}
                type="button"
                className={`segmented-option filter-chip${feedFilter === filter.key ? " is-on" : ""}`}
                aria-pressed={feedFilter === filter.key}
                onClick={() => { setFeedFilter(filter.key); setVisibleCount(25); }}
              >
                {filter.label}
                <span className="chip-count">{filterCounts[filter.key]}</span>
              </button>
            ))}
          </div>
          <label className="list-search">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => { setQuery(event.target.value); setVisibleCount(25); }}
              placeholder="Search handle, keyword or caption"
              aria-label="Search participants"
            />
          </label>
        </div>

        {error && <p className="form-error" role="alert">{error}</p>}

        {isNarrowed && (
          <p className="muted feed-count">
            Showing {filtered.length} of {participants.length} participant{participants.length === 1 ? "" : "s"}
          </p>
        )}

        {filtered.length === 0 ? (
          <p className="muted feed-empty">No participants match this view. Try a different filter or search.</p>
        ) : (
          <div className="activity-groups">
            <ActivityTableHead />
            {groups.map((group) => (
              <section className="activity-group" key={group.key} aria-label={group.media.caption || "Untitled Reel"}>
                <header className="activity-group-head">
                  <span className="media-type-label">{mediaTypeLabel(group.media)}</span>
                  <p className="activity-caption">{group.media.caption || "Untitled Reel"}</p>
                  <span className="activity-group-count">
                    {group.participants.length} {group.participants.length === 1 ? "person" : "people"}
                  </span>
                </header>
                <div className="activity-roster">
                  {group.participants.map((participant) => (
                    <ActivityRow
                      key={participant.id}
                      participant={participant}
                      onRetry={() => void retryParticipant(participant.id)}
                      retrying={retryingId === participant.id}
                      retryOutcome={retryOutcome?.participantId === participant.id ? retryOutcome : undefined}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
        {filtered.length > visibleCount && <button className="list-toggle activity-show-more" type="button" onClick={() => setVisibleCount((count) => count + 25)}>Show 25 more participants</button>}
      </SectionCard>
    </div>
  );
}
