"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { PageHeader } from "./page-header";
import {
  AlertTriangle,
  CalendarClock,
  Film,
  Link2,
  Mail,
  MessageCircle,
  Plus,
  Send,
  Trash2,
  UserCheck,
} from "lucide-react";
import type { FlowAction, FlowCondition, FlowDefinition, FlowDefinitionV1, FlowDefinitionV2, MediaSnapshot } from "@/src/lib/automation/types";
import { MediaPicker } from "./media-picker";
import { FollowGateFields } from "./follow-gate-fields";
import { InstagramPreview, type DmBubble, type PreviewView } from "./instagram-preview";
import { useFacebookOffer } from "./facebook-offer";
import { FacebookPagePreview } from "./facebook-page-preview";
import { getInstagramConnections, getFacebookPages, type FacebookPageSummary } from "@/src/lib/client/workspace-data";
import { AccountsFailed, ChannelSelector, InstagramAccountField } from "./automation-builder/channel-selector";
import { CommentKeywordControls, type CommentKeywordMode } from "./automation-builder/trigger-section";
import { CommentPostsField, PostsNotice, ReplyOncePerPersonToggle } from "./automation-builder/comment-conditions-section";
import { PublicPageReplyVariants, ReplyVarietyHint } from "./automation-builder/action-section";
import { AnswerAddressField, answerAddressProblem, useAnswerAddress } from "./automation-builder/email-answers";
import { EmailNotReadyNote, useCanSendEmail } from "./automation-builder/email-not-ready";
import { DAILY_LIMIT_FIELD, dailyLimitProblem, priorityProblem, reminderDelayField, reminderDelayProblem } from "./automation-builder/numbers";
import { saveChoices, savedMessage, type SaveIntent } from "./automation-builder/saving";
import { AutomationPriorityField } from "./automation-builder/delivery-controls-section";
import {
  ReviewBeat,
  ReviewQuote,
  ReviewStory,
  channelPhrase,
  describeDelay,
  quotedList,
} from "./automation-builder/review-section";
import {
  BuilderFooter,
  BuilderStepper,
  ChoiceCards,
  Disclosure,
  Field,
  FieldError,
  KeywordInput,
  PersonalizeButtons,
  PreviewPanel,
  SaveState,
  StepGroup,
  ToggleRow,
  WizardStep,
  appendToken,
} from "./automation-builder/wizard";
import { ActionNotice } from "./action-notice";
import { useCanManage, usePlanRefusal } from "./plan-notice";
import { toReadableApiError } from "@/src/lib/api-error-message";
import { useBackToClose } from "@/src/lib/client/back-to-close";
import type { AutomationRecord, AutomationStatus } from "@/src/lib/repository";
import { formatDateTime } from "@/src/lib/format-date";
import { keywordPhrases } from "@/src/lib/automation/keyword-phrases";
import { postsOnAnotherAccount } from "@/src/lib/automation/picked-posts";
import { DEFAULT_REMINDER_MINUTES, reminderReachProblem } from "@/src/lib/automation/reminder";
import { renderTemplate } from "@/src/lib/automation/send-limits";
import { lengthIssues } from "@/src/lib/meta/message-limits";
import { useFocusTrap } from "./use-focus-trap";
import { adoptEditUrl, useStepHistory } from "./automation-builder/step-history";
import { UNSAVED_AUTOMATION_MESSAGE, useUnsavedChangesGuard } from "./unsaved-changes";

type AutomationBuilderProps = {
  automationId?: string;
  /** Title of the template this new automation was started from, shown under the header. */
  templateTitle?: string;
  initialName?: string;
  initialDefinition?: FlowDefinition;
  initialInstagramAccountId?: string;
  initialFacebookPageId?: string;
  initialMediaIds?: string[];
  initialPriority?: number;
  /** On, paused or draft when it was opened; a new one is a draft. */
  initialStatus?: AutomationStatus;
  /** Under an automation's own header, which already names it: no heading here. */
  embedded?: boolean;
  /** "My next post" has found its post: saving keeps it there. */
  attachedToPost?: boolean;
  onSaved?: (automation: AutomationRecord, intent: SaveIntent) => void;
};

type ConnectionSummary = { username: string; igUserId: string; avatarUrl?: string; status?: string };

/** Every Instagram account connected to this workspace, for the account picker and previews.
 * `loaded` and `failed` let callers tell "none connected" apart from "still
 * loading" and from "did not load". */
function useInstagramConnections() {
  const [connections, setConnections] = useState<ConnectionSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const { failed, setFailed, attempt, retry } = useRetry();
  useEffect(() => {
    let active = true;
    getInstagramConnections()
      .then((data) => {
        if (!active) return;
        setConnections(
          data
            .filter((connection) => Boolean(connection.username))
            .map((connection) => ({
              username: connection.username,
              igUserId: connection.igUserId ?? "",
              ...(connection.status ? { status: connection.status } : {}),
              ...(connection.profilePictureUrl ? { avatarUrl: connection.profilePictureUrl } : {}),
            })),
        );
        setLoaded(true);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [attempt, setFailed]);
  return { connections, loaded, failed, retry };
}

/** Why the posts picked on one account are gone after the automation moved to another; "" when there were none. */
function leftBehind(postIds: string[], from: ConnectionSummary | null, to: ConnectionSummary | undefined): string {
  return postIds.length > 0 && to ? postsOnAnotherAccount(postIds.length, from ? [from.username] : [], to.username) : "";
}

/** A list that did not load, and asking for it again. */
function useRetry() {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return {
    failed,
    setFailed,
    attempt,
    retry: () => {
      setFailed(false);
      setAttempt((value) => value + 1);
    },
  };
}

/** The account an automation pins to when nobody picked one: the first
 * CONNECTED account (an expired one would only fail at send time), falling
 * back to any account so an all-expired workspace still shows something. */
function defaultInstagramAccountId(connections: { igUserId?: string; status?: string }[]): string {
  return connections.find((item) => item.igUserId && item.status === "CONNECTED")?.igUserId
    || connections.find((item) => item.igUserId)?.igUserId
    || "";
}

/** What a save has to wait for when the automation's own account was disconnected since. */
function chooseAccountFirst(connections: ConnectionSummary[]): StepIssue {
  return {
    field: "target",
    message: connections.length > 0 ? "Choose a connected Instagram account." : "Connect an Instagram account in Settings before saving this automation.",
  };
}

/** The account a save pins to. The API requires one; "all accounts" (null) was
 * always a 400. A save racing the first load of the accounts, or coming after
 * it failed, asks for them itself. */
async function accountToSave(picked: string): Promise<string> {
  const accountId = picked || defaultInstagramAccountId(await getInstagramConnections().catch(() => {
    throw new Error("Not saved: your Instagram accounts didn’t load. Check your connection and save again.");
  }));
  if (!accountId) throw new Error("Connect an Instagram account in Settings before saving this automation.");
  return accountId;
}

/** Every Facebook Page connected to this workspace, for the page picker and the
 * Facebook preview. Mirrors `useInstagramConnections` so the two channels
 * can be interchanged by the channel toggle. */
function useFacebookPages() {
  const [pages, setPages] = useState<FacebookPageSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const { failed, setFailed, attempt, retry } = useRetry();
  useEffect(() => {
    let active = true;
    getFacebookPages()
      .then((data) => {
        if (!active) return;
        setPages(data);
        setLoaded(true);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [attempt, setFailed]);
  return { pages, loaded, failed, retry };
}

function newCreateKey(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

type SavedAutomation = Partial<AutomationRecord>;

/** A save refused because these picked posts are on another account. */
class PostsRefusedError extends Error {
  constructor(message: string, readonly mediaIds: string[]) {
    super(message);
  }
}

/** A save refused because somebody turned the automation on, paused it or took it back to a draft meanwhile. */
class StatusChangedError extends Error {
  constructor(message: string, readonly automation: AutomationRecord) {
    super(message);
  }
}

/** A saved-snapshot value no form state serializes to (snapshots are JSON objects). */
const SERVER_HOLDS_EARLIER_TRY = "";

async function sendAutomation(
  url: string,
  method: "POST" | "PATCH",
  body: string,
  idempotencyKey?: string,
): Promise<{ data: SavedAutomation; replayed: boolean }> {
  const response = await fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body,
  });
  const payload = (await response.json().catch(() => ({}))) as { data?: SavedAutomation; replayed?: boolean; error?: string; code?: string; mediaIds?: string[] };
  if (!response.ok && payload.error && payload.mediaIds) throw new PostsRefusedError(payload.error, payload.mediaIds);
  if (!response.ok && payload.error && payload.code === "status_changed" && payload.data) throw new StatusChangedError(payload.error, payload.data as AutomationRecord);
  if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload, "Could not save this automation"));
  return { data: payload.data, replayed: payload.replayed === true };
}

/**
 * One save from either builder. A known automation is PATCHed. A new one is
 * POSTed under the builder's create key, so a retry after a failed or lost
 * answer cannot make a second automation. When the server says an earlier
 * try already made it, `adopt` takes its id and the current body is PATCHed
 * onto it straight away: the form may have changed since that try, and the
 * caller only marks the builder saved once the server holds this content.
 * A PATCH says which status the pressed button was for (`shown`; after a
 * replay the one that earlier try left), so it changes no other one.
 */
async function writeAutomation(
  savedAutomationId: string | undefined,
  shown: AutomationStatus,
  createKey: () => string,
  body: object,
  adopt: (id: string) => void,
): Promise<SavedAutomation> {
  const patch = async (id: string, expectedStatus: AutomationStatus | undefined) =>
    (await sendAutomation(`/api/automations/${id}`, "PATCH", JSON.stringify({ ...body, expectedStatus }))).data;
  if (savedAutomationId) return patch(savedAutomationId, shown);
  const created = await sendAutomation("/api/automations", "POST", JSON.stringify(body), createKey());
  if (!created.replayed || !created.data.id) return created.data;
  adopt(created.data.id);
  return patch(created.data.id, created.data.status);
}

/** "Save changes" sends no status, so it can neither switch a live automation off nor a paused one on. */
function statusToSave(intent: SaveIntent): { status?: "DRAFT" | "ACTIVE" } {
  return intent === "keep" ? {} : { status: intent === "activate" ? "ACTIVE" : "DRAFT" };
}

/** What the automation is doing after a save: the server's word, or what was asked when it doesn't say. */
function savedStatus(saved: SavedAutomation, intent: SaveIntent, before: AutomationStatus): AutomationStatus {
  return saved.status ?? (intent === "activate" ? "ACTIVE" : intent === "off" ? "PAUSED" : intent === "draft" ? "DRAFT" : before);
}

const QUICK_REPLY_LABEL_MAX_LENGTH = 20;
const MAX_PUBLIC_REPLIES = 5;

function commaSeparated(values: string[]): string {
  return values.join(", ");
}

function parseCommaSeparated(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Parses a comma-separated keyword field and drops case-insensitive duplicates, keeping the
 * first occurrence. The server normalizes keywords the same way (trim + lowercase) and rejects
 * the whole request with a raw Zod error if duplicates remain after normalization - deduping
 * here client-side avoids surfacing that confusing error for something like "Guide, guide".
 */
function parseKeywords(value: string): string[] {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const keyword of parseCommaSeparated(value)) {
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    keywords.push(keyword);
  }
  return keywords;
}

/** Classic single/multi-response flow: comment, DM, referral, and opt-in triggers. */
const defaultDefinitionV1: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
  conditions: [],
  actions: [{ type: "private_reply", text: "Thanks for asking - I’ll send that over now." }],
};

type ClassicTriggerType = FlowDefinitionV1["trigger"]["type"];

/**
 * The part of the classic form that belongs to one channel. Trying the other
 * channel puts it aside until the form is saved or left, so going back finds
 * it as it was.
 */
type ChannelPart = {
  triggerType: ClassicTriggerType;
  actions: FlowAction[];
  otherActions: FlowAction[] | null;
  limitPosts: boolean;
  mediaIds: string;
  conditionType: "" | FlowCondition["type"];
  conditionValue: string;
};
const MAX_CLASSIC_ACTIONS = 3;

/**
 * Every premade recipe ships example.com links so the shape of the flow is
 * obvious in the builder. They are valid URLs, so nothing else objects to them -
 * activating an untouched template just DMs followers a dead link. Surfaced as a
 * review-step warning rather than a blocker: example.com is legitimate in a
 * demo workspace, and the person saving is the one who knows.
 */
function isPlaceholderUrl(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  try {
    return new URL(url.trim()).hostname.replace(/^www\./, "").endsWith("example.com");
  } catch {
    return false;
  }
}

/** The same in the words of a message: a thank-you carries its link that way. */
function mentionsPlaceholder(text: string): boolean {
  return /(^|[^\w@.-])(https?:\/\/)?([\w-]+\.)*example\.com\b/i.test(text);
}

function classicActionOptions(trigger: ClassicTriggerType, isFacebook = false): { value: FlowAction["type"]; label: string; description: string }[] {
  if (trigger === "comment") {
    return [{
      value: "private_reply",
      label: isFacebook ? "Public comment reply" : "Private reply",
      description: isFacebook ? "Reply publicly beneath the Facebook comment" : "Reply to the comment privately",
    }];
  }
  return [
    { value: "send_text", label: "Text message", description: "Send a plain text message" },
    { value: "send_image", label: "Photo", description: "Send a photo with a caption" },
    { value: "send_link", label: "Text with a link", description: "Deliver a link in a DM" },
    { value: "send_button", label: "Text with a link button", description: "Deliver a tappable link" },
    { value: "quick_replies", label: "Text with answer buttons", description: "A DM with tappable answer buttons" },
  ];
}

function newClassicAction(type: FlowAction["type"]): FlowAction {
  if (type === "private_reply") return { type, text: "" };
  if (type === "send_text") return { type, text: "" };
  if (type === "send_image") return { type, imageUrl: "", caption: "" };
  if (type === "send_link") return { type, text: "", url: "" };
  if (type === "quick_replies") return { type, text: "", replies: ["Yes", "Not now"] };
  return { type, text: "", buttonLabel: "Open link", url: "" };
}

/** datetime-local inputs produce "" or "YYYY-MM-DDTHH:mm" in the local zone. */
function localInputToIso(value: string): string | undefined {
  if (!value.trim()) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

/** Pretty-prints a datetime-local value ("2026-10-10T14:30") for the review step. */
function formatScheduleInput(value: string): string {
  const iso = localInputToIso(value);
  return iso ? formatDateTime(iso) : value;
}

function isoToLocalInput(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A sample person for the phone preview, so personalised text reads the way
 * a follower will see it instead of showing raw {username} placeholders. */
const PREVIEW_HANDLE = "priya.sharma";
const PREVIEW_PAGE_FAN = "Priya Sharma";

/**
 * Fills personalisation placeholders for the preview the same way the runner
 * does at send time: comment flows know the person's handle, DM-side events
 * don't (so it reads "there"), {keyword} is the first keyword and {media} is
 * "your post" when a post is involved. Unknown tokens stay as typed.
 */
function previewVariables({ handle, keyword, hasPost }: { handle?: string; keyword?: string; hasPost: boolean }): Record<string, string | undefined> {
  return {
    username: handle ?? "there",
    ...(keyword ? { keyword } : {}),
    ...(hasPost ? { media: "your post" } : {}),
  };
}

/** The header lede, plus a quiet line naming the template it started from. */
function templateLede(lede: string, templateTitle?: string) {
  if (!templateTitle) return lede;
  return (
    <>
      <span className="builder-lede-text">{lede}</span>
      <span className="builder-template-note">Started from the “{templateTitle}” template. Change anything you like before saving.</span>
    </>
  );
}

/** The builder's own title, or just its steps under an automation's header (one page, one h1). */
function BuilderHeader({ embedded, title, description, stepper }: { embedded: boolean; title: string; description: ReactNode; stepper: ReactNode }) {
  if (embedded) return <div className="page-header has-tabs builder-header">{stepper}</div>;
  return <PageHeader className="builder-header" title={title} description={description} tabs={stepper} />;
}

/** A failed check: the message plus the field it belongs to, so it can be
 * shown (and focused) next to that field instead of in a distant banner. */
type StepIssue = { field: string; message: string };

/** What is wrong on the Limits step, in the order its fields appear. Both builders share the step. */
function limitsIssue(root: ParentNode | null, { dailyLimit, scheduleStart, scheduleEnd, priority }: {
  dailyLimit: string;
  scheduleStart: string;
  scheduleEnd: string;
  priority: string;
}): StepIssue | null {
  const limit = dailyLimitProblem(dailyLimit, root);
  if (limit) return { field: "dailyLimit", message: limit };
  const startsAt = localInputToIso(scheduleStart);
  const endsAt = localInputToIso(scheduleEnd);
  if (scheduleStart && !startsAt) return { field: "schedule", message: "Enter a valid start date and time." };
  if (scheduleEnd && !endsAt) return { field: "schedule", message: "Enter a valid end date and time." };
  if (startsAt && endsAt && startsAt > endsAt) return { field: "schedule", message: "The start must come before the end of the schedule." };
  const order = priorityProblem(priority, root);
  return order ? { field: "priority", message: order } : null;
}

/** What the form holds by now, for a save whose answer comes after somebody went on writing. */
function useNewest(value: string) {
  const newest = useRef(value);
  useEffect(() => {
    newest.current = value;
  });
  return newest;
}

/**
 * Error plumbing shared by both builders. An issue on the visible step renders
 * inline under its field and moves focus there; anything else (save errors,
 * an issue on a step that isn't on screen) falls back to the footer notice.
 */
function useStepErrors(rootRef: RefObject<HTMLElement | null>) {
  const [error, setError] = useState("");
  const [errorField, setErrorField] = useState<string | null>(null);

  useEffect(() => {
    if (!errorField) return;
    const root = rootRef.current;
    const target = root?.querySelector<HTMLElement>(".wizard-step:not(.is-hidden) [aria-invalid=\"true\"]")
      ?? root?.querySelector<HTMLElement>(".wizard-step:not(.is-hidden) [role=\"alert\"]");
    if (!target) return;
    if (target.matches("input, textarea, select")) target.focus({ preventScroll: true });
    const reduceMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView?.({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
    // It is about what was there; once they type, it may no longer be true.
    const forget = () => {
      setError("");
      setErrorField(null);
    };
    target.addEventListener("input", forget, { once: true });
    return () => target.removeEventListener("input", forget);
  }, [error, errorField, rootRef]);

  return {
    error,
    errorField,
    /** Footer notice (save failures, issues on other steps). */
    fail(message: string) {
      setError(message);
      setErrorField(null);
    },
    showIssue(issue: StepIssue, inline: boolean) {
      setError(issue.message);
      setErrorField(inline ? issue.field : null);
    },
    clear() {
      setError("");
      setErrorField(null);
    },
    fieldError(field: string): string | null {
      return errorField === field && error ? error : null;
    },
  };
}

function scheduleSentence(scheduleStart: string, scheduleEnd: string): string | null {
  if (!scheduleStart && !scheduleEnd) return null;
  return `It runs${scheduleStart ? ` from ${formatScheduleInput(scheduleStart)}` : ""}${scheduleEnd ? ` until ${formatScheduleInput(scheduleEnd)}` : ""}.`;
}

/** The "how often and when" beat of a review story. */
function limitsSentences({ dailyLimit, scheduleStart, scheduleEnd, priority, oncePerPerson }: {
  dailyLimit: string;
  scheduleStart: string;
  scheduleEnd: string;
  priority: string;
  oncePerPerson?: boolean;
}): string[] {
  const sentences: string[] = [];
  if (oncePerPerson) sentences.push("Each person gets one reply, even if they comment again.");
  const parsedLimit = Number.parseInt(dailyLimit, 10);
  if (dailyLimit) sentences.push(`It stops for the day after ${Number.isFinite(parsedLimit) ? parsedLimit.toLocaleString("en-IN") : dailyLimit} ${parsedLimit === 1 ? "person" : "people"}.`);
  const schedule = scheduleSentence(scheduleStart, scheduleEnd);
  if (schedule) sentences.push(schedule);
  const parsedPriority = Number.parseInt(priority, 10);
  if (Number.isFinite(parsedPriority) && parsedPriority !== 0) {
    sentences.push(`If another automation also matches, the higher priority wins (this one is ${parsedPriority}).`);
  }
  if (sentences.length === (oncePerPerson ? 1 : 0)) sentences.push("No daily limit or end date. It keeps running until you turn it off.");
  return sentences;
}

const CLASSIC_STEP_LABELS: Record<string, string> = {
  trigger: "When it runs",
  condition: "Who gets it",
  action: "What it sends",
  email: "Ask for email",
  guardrails: "Limits",
  review: "Review",
};

function classicTriggerSentence(triggerType: ClassicTriggerType, isFacebook: boolean): string {
  if (triggerType === "comment") return isFacebook ? "Someone comments on a Page post" : "Someone comments on your post";
  if (triggerType === "message") return "Someone sends you a DM";
  if (triggerType === "first_contact") return "Someone messages you for the first time";
  if (triggerType === "story_reply") return "Someone replies to your Story";
  if (triggerType === "story_mention") return "Someone mentions you in their Story";
  if (triggerType === "referral") return "Someone opens your referral link";
  return "Someone taps your permission button";
}

function AutomationBuilderV1({
  automationId,
  templateTitle,
  initialName = "",
  initialDefinition = defaultDefinitionV1,
  initialInstagramAccountId = "",
  initialFacebookPageId = "",
  initialMediaIds = [],
  initialPriority = 0,
  initialStatus = "DRAFT",
  embedded = false,
  onSaved,
}: {
  automationId?: string;
  templateTitle?: string;
  initialName?: string;
  initialDefinition?: FlowDefinitionV1;
  initialInstagramAccountId?: string;
  initialFacebookPageId?: string;
  initialMediaIds?: string[];
  initialPriority?: number;
  initialStatus?: AutomationStatus;
  embedded?: boolean;
  onSaved?: AutomationBuilderProps["onSaved"];
}) {
  const [name, setName] = useState(initialName);
  const [instagramAccountId, setInstagramAccountId] = useState(initialInstagramAccountId);
  // Every save after the first PATCHes this id; without it each click POSTed a duplicate.
  const [savedAutomationId, setSavedAutomationId] = useState(automationId);
  // Sent with every create until the server returns an id, so a retried
  // first save finds the automation an earlier try made.
  const createKeyRef = useRef<string | null>(null);
  const [channel, setChannel] = useState<"INSTAGRAM" | "FACEBOOK">(
    initialFacebookPageId ? "FACEBOOK" : "INSTAGRAM",
  );
  const { pages: facebookPages, loaded: facebookPagesLoaded, failed: facebookPagesFailed, retry: retryFacebookPages } = useFacebookPages();
  const facebookOffer = useFacebookOffer(facebookPages.length > 0);
  // Default the channel off; once a Facebook page is selected the preview +
  // pin all use Facebook. If both fields are set on the server, the API will
  // return 400 so we clear the other channel when the user picks one.
  const [facebookPageId, setFacebookPageId] = useState(
    initialFacebookPageId || "",
  );
  const [triggerType, setTriggerType] = useState<ClassicTriggerType>(initialDefinition.trigger.type);
  const [triggerMatch, setTriggerMatch] = useState<"keyword" | "any">(
    initialDefinition.trigger.type === "comment" || initialDefinition.trigger.type === "message" || initialDefinition.trigger.type === "story_reply"
      ? initialDefinition.trigger.match
      : "keyword",
  );
  const [keywords, setKeywords] = useState(
    initialDefinition.trigger.type === "comment" || initialDefinition.trigger.type === "message" || initialDefinition.trigger.type === "story_reply"
      ? commaSeparated(initialDefinition.trigger.keywords)
      : "",
  );
  const [keywordMode, setKeywordMode] = useState<CommentKeywordMode>(
    initialDefinition.trigger.type !== "comment"
      ? "any"
      : initialDefinition.trigger.mode === "contains" && initialDefinition.trigger.phrase ? "phrase" : initialDefinition.trigger.mode ?? "any",
  );
  const [negativeKeywords, setNegativeKeywords] = useState(
    initialDefinition.trigger.type === "comment" ? commaSeparated(initialDefinition.trigger.negativeKeywords ?? []) : "",
  );
  const [replyOncePerUser, setReplyOncePerUser] = useState(
    initialDefinition.trigger.type === "comment" && Boolean(initialDefinition.trigger.replyOncePerUser),
  );
  const [mediaIds, setMediaIds] = useState(
    initialDefinition.trigger.type === "comment"
      ? commaSeparated([...new Set([...initialDefinition.trigger.mediaIds, ...initialMediaIds])])
      : "",
  );
  // "Any post" keeps the chosen ones for when someone goes back to them.
  const [limitPosts, setLimitPosts] = useState(mediaIds !== "");
  // Posts picked while another account was chosen, and the word about them being gone.
  const [otherAccounts, setOtherAccounts] = useState<Record<string, { mediaIds: string; condition: string }>>({});
  const [postsNotice, setPostsNotice] = useState({ trigger: "", condition: "" });
  const [conditionType, setConditionType] = useState<"" | FlowCondition["type"]>(
    initialDefinition.conditions[0]?.type ?? "",
  );
  const [conditionValue, setConditionValue] = useState(() => {
    const condition = initialDefinition.conditions[0];
    if (!condition) return "";
    return condition.type === "contains_keyword"
      ? commaSeparated(condition.keywords)
      : commaSeparated(condition.mediaIds);
  });
  const [actions, setActions] = useState<FlowAction[]>(() =>
    initialDefinition.actions.length > 0 ? initialDefinition.actions : [newClassicAction("private_reply")],
  );
  // A comment starts one private reply, every other trigger up to three
  // messages. The set not in use waits here while the other one is tried.
  const [otherActions, setOtherActions] = useState<FlowAction[] | null>(null);
  const [otherChannel, setOtherChannel] = useState<ChannelPart | null>(null);
  const [emailCaptureEnabled, setEmailCaptureEnabled] = useState(Boolean(initialDefinition.emailCapture));
  const [emailPrompt, setEmailPrompt] = useState(initialDefinition.emailCapture?.promptText ?? "");
  const [emailRetry, setEmailRetry] = useState(initialDefinition.emailCapture?.retryText ?? "");
  const [emailConfirmation, setEmailConfirmation] = useState(initialDefinition.emailCapture?.confirmationText ?? "");
  const [deliveryEnabled, setDeliveryEnabled] = useState(Boolean(initialDefinition.emailCapture?.delivery));
  const canSendEmail = useCanSendEmail();
  const canManage = useCanManage();
  const canExport = usePlanRefusal("exports") === null && canManage;
  const [deliverySubject, setDeliverySubject] = useState(initialDefinition.emailCapture?.delivery?.subject ?? "");
  const [deliveryMessage, setDeliveryMessage] = useState(initialDefinition.emailCapture?.delivery?.message ?? "");
  const [deliveryLinkUrl, setDeliveryLinkUrl] = useState(initialDefinition.emailCapture?.delivery?.linkUrl ?? "");
  const [deliveryLinkLabel, setDeliveryLinkLabel] = useState(initialDefinition.emailCapture?.delivery?.linkLabel ?? "");
  // An email that was saved without an address has none until somebody gives one.
  const answerAddress = useAnswerAddress(initialDefinition.emailCapture?.delivery?.replyTo ?? (automationId && initialDefinition.emailCapture?.delivery ? "" : null));
  const [notifyUrl, setNotifyUrl] = useState(initialDefinition.emailCapture?.notifyUrl ?? "");
  const [exitText, setExitText] = useState(initialDefinition.emailCapture?.exitText ?? "");
  type BuilderField = {
    id: string;
    question: string;
    kind: "text" | "email" | "phone" | "number";
    exitKeywords: string;
  };
  const [captureFields, setCaptureFields] = useState<BuilderField[]>(() =>
    (initialDefinition.emailCapture?.fields ?? []).map((field, index) => ({
      id: field.id || `field-${index + 1}`,
      question: field.question,
      kind: field.kind ?? "text",
      exitKeywords: commaSeparated(field.exitKeywords ?? []),
    })),
  );
  const [followUps, setFollowUps] = useState<{ delayMinutes: string; text: string; buttonLabel: string; url: string }[]>(
    () => (initialDefinition.followUps ?? []).map((followUp) => ({
      delayMinutes: String(followUp.delayMinutes),
      text: followUp.text,
      buttonLabel: followUp.buttonLabel ?? "",
      url: followUp.url ?? "",
    })),
  );
  const [scheduleStart, setScheduleStart] = useState(isoToLocalInput(initialDefinition.schedule?.startsAt));
  const [scheduleEnd, setScheduleEnd] = useState(isoToLocalInput(initialDefinition.schedule?.endsAt));
  const [dailyLimit, setDailyLimit] = useState(initialDefinition.dailySendLimit ? String(initialDefinition.dailySendLimit) : "");
  const [priority, setPriority] = useState(String(initialPriority));
  const [status, setStatus] = useState(initialStatus);
  const choices = saveChoices(status);
  const [pendingIntent, setPendingIntent] = useState<SaveIntent | null>(null);
  const [savedIntent, setSavedIntent] = useState<SaveIntent | null>(null);
  const rootRef = useRef<HTMLFormElement>(null);
  const errors = useStepErrors(rootRef);
  const { error, fieldError } = errors;
  const [activeStep, setActiveStep] = useState(0);
  const [highestUnlockedStep, setHighestUnlockedStep] = useState(automationId ? 99 : 0);
  const [previewView, setPreviewView] = useState<PreviewView>(initialDefinition.trigger.type === "comment" ? "post" : "dm");
  const [mobilePreviewOpen, setMobilePreviewOpen] = useState(false);
  const previewRef = useRef<HTMLElement>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);
  useFocusTrap(previewRef, {
    active: mobilePreviewOpen,
    onEscape: () => setMobilePreviewOpen(false),
    initialFocusRef: previewCloseRef,
  });
  // Its button is only there where the preview covers the page.
  useBackToClose(mobilePreviewOpen, () => setMobilePreviewOpen(false));
  const { connections, loaded: connectionsLoaded, failed: connectionsFailed, retry: retryConnections } = useInstagramConnections();
  // Same rule as the campaign builder: an unpicked account defaults to the
  // first connected one, because the API requires every automation to be pinned.
  const selectedInstagramAccountId = instagramAccountId || defaultInstagramAccountId(connections);
  const connection = connections.find((item) => item.igUserId === selectedInstagramAccountId) ?? null;
  // Disconnected since it was saved. The automation keeps the link, so connecting it again is enough.
  const accountGone = connectionsLoaded && Boolean(instagramAccountId) && !connection;
  const pageGone = facebookPagesLoaded && Boolean(facebookPageId) && !facebookPages.some((page) => page.pageId === facebookPageId);
  const postsOf = selectedInstagramAccountId || (connectionsLoaded || connectionsFailed ? "" : null);
  const connectedFacebookPageIds = new Set(
    facebookPages.filter((page) => page.status === "CONNECTED").map((page) => page.pageId),
  );
  // Thumbnails reported by the post picker so the phone preview can render
  // the real post. Display-only - never saved.
  const [mediaThumbs, setMediaThumbs] = useState<Record<string, { thumbnailUrl?: string; isReel?: boolean }>>({});
  const onMediaIndexChange = useCallback(
    (index: Record<string, { thumbnailUrl?: string; isReel?: boolean }>) => setMediaThumbs(index),
    [],
  );

  const usesTextTrigger = triggerType === "comment" || triggerType === "message" || triggerType === "story_reply";
  const chosenPosts = triggerType === "comment" && limitPosts ? parseCommaSeparated(mediaIds) : [];
  const isFacebook = channel === "FACEBOOK";
  const allowedActionTypes = classicActionOptions(triggerType, isFacebook);
  const hasEmailStep = triggerType !== "comment";

  // Keyword ideas from the workspace's own automations plus proven staples -
  // fetched once so the chips never flicker while typing.
  const [suggestions, setSuggestions] = useState<string[]>([]);
  useEffect(() => {
    if (!usesTextTrigger) return;
    let active = true;
    fetch("/api/automations/suggest-keywords")
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { data?: string[] } | null) => {
        if (active && Array.isArray(payload?.data)) setSuggestions(payload!.data);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [usesTextTrigger]);

  const wizardSteps = [
    "trigger",
    ...(usesTextTrigger ? ["condition"] : []),
    "action",
    ...(hasEmailStep ? ["email"] : []),
    "guardrails",
    "review",
  ] as const;
  const clampedStep = Math.min(activeStep, wizardSteps.length - 1);
  const stepIndex = (key: string) => wizardSteps.indexOf(key as (typeof wizardSteps)[number]);
  const isStepHidden = (key: string) => clampedStep !== stepIndex(key);

  function previewViewForStep(key: string): PreviewView {
    if (triggerType !== "comment") return "dm";
    return key === "trigger" || key === "condition" ? "post" : "dm";
  }

  /** Where the automation will run; checked on the first step so a missing
   * Page or account surfaces before the person writes the whole flow. */
  function targetError(): string | null {
    if (channel === "FACEBOOK") {
      if (facebookOffer.waiting) return "Choose Instagram for now.";
      if (facebookPageId) return null;
      if (facebookPagesFailed) return "Your Facebook Pages didn’t load, so none can be picked yet.";
      return facebookPagesLoaded && connectedFacebookPageIds.size === 0
        ? "Connect a Facebook Page in Settings before building a Page automation."
        : "Select a connected Facebook Page.";
    }
    if (connectionsLoaded && !selectedInstagramAccountId) {
      return "Connect an Instagram account in Settings before saving this automation.";
    }
    return null;
  }

  function validateStep(key: (typeof wizardSteps)[number]): StepIssue | null {
    if (key === "trigger") {
      if (!name.trim()) return { field: "name", message: "Give this automation a name first." };
      const target = targetError();
      if (target) return { field: "target", message: target };
      if (usesTextTrigger && triggerMatch === "keyword" && parseKeywords(keywords).length === 0) {
        return { field: "keywords", message: "Add at least one keyword." };
      }
      if (triggerType === "comment" && limitPosts && chosenPosts.length === 0) {
        return { field: "posts", message: "Choose at least one post, or pick Any post." };
      }
    }
    if (key === "condition" && conditionType !== "" && parseCommaSeparated(conditionValue).length === 0) {
      return { field: "condition", message: "Add at least one word or post, or choose No extra check." };
    }
    if (key === "action") {
      if (actions.some((action) => action.type !== "send_image" && !action.text.trim())) return { field: "actions", message: "Every message needs text." };
      if (actions.some((action) => action.type === "send_image" && !action.imageUrl.trim())) return { field: "actions", message: "Add a link to the photo." };
      if (actions.some((action) => (action.type === "send_link" || action.type === "send_button") && !action.url.trim())) {
        return { field: "actions", message: "Add the link to send." };
      }
      if (actions.some((action) => action.type === "quick_replies" && !action.replies.some((reply) => reply.trim()))) {
        return { field: "actions", message: "Add at least one answer button." };
      }
      if (triggerType === "comment") return null;
      if (followUps.some((followUp) => followUp.text.trim() && followUp.buttonLabel.trim() && !followUp.url.trim())) {
        return { field: "followUps", message: "A reminder button needs a link." };
      }
      const badDelay = followUps.findIndex((followUp) => reminderDelayProblem(followUp.delayMinutes));
      if (badDelay !== -1) return { field: reminderDelayField(badDelay), message: reminderDelayProblem(followUps[badDelay].delayMinutes)! };
    }
    if (key === "email") {
      if (emailCaptureEnabled && (!emailPrompt.trim() || !emailConfirmation.trim())) {
        return { field: "email", message: "Write the email question and the thank-you message." };
      }
      if (emailCaptureEnabled && deliveryEnabled && (!deliverySubject.trim() || !deliveryMessage.trim())) {
        return { field: "delivery", message: "The email needs a subject and a message." };
      }
      const badAddress = emailCaptureEnabled && deliveryEnabled ? answerAddressProblem(answerAddress.value) : null;
      if (badAddress) return { field: "replyTo", message: badAddress };
    }
    if (key === "guardrails") {
      return limitsIssue(rootRef.current, { dailyLimit, scheduleStart, scheduleEnd, priority });
    }
    return key === "action" || key === "email" ? tooLongOn(key) : null;
  }

  /** A text on this step that Instagram would refuse. The field itself says so, so this only stops the step. */
  function tooLongOn(key: "action" | "email"): StepIssue | null {
    const issue = isFacebook ? undefined : lengthIssues(buildDefinition()).find(({ field }) => (field === "email") === (key === "email"));
    return issue ? { field: "length", message: issue.message } : null;
  }

  function openIssue(step: number, issue: StepIssue) {
    setHighestUnlockedStep((current) => Math.max(current, step));
    setActiveStep(step);
    setPreviewView(previewViewForStep(wizardSteps[step]));
    errors.showIssue(issue, true);
  }

  /** Opens the first of these steps with something missing, its problem shown on the field. False when all are fine. */
  function openFirstIssue(from: number, to: number): boolean {
    for (let i = from; i < to; i++) {
      const issue = validateStep(wizardSteps[i]);
      if (!issue) continue;
      openIssue(i, issue);
      return true;
    }
    return false;
  }

  /** Posts belong to the account they were picked on: another one starts without them, and going back finds them again. */
  function changeAccount(next: string) {
    const checksPosts = conditionType === "media_is";
    const there = otherAccounts[next] ?? { mediaIds: "", condition: "" };
    const notice = (before: string, now: string) => now ? "" : leftBehind(parseCommaSeparated(before), connection, connections.find((item) => item.igUserId === next));
    setOtherAccounts({ ...otherAccounts, [selectedInstagramAccountId]: { mediaIds, condition: checksPosts ? conditionValue : "" } });
    setPostsNotice({ trigger: notice(mediaIds, there.mediaIds), condition: checksPosts ? notice(conditionValue, there.condition) : "" });
    setMediaIds(there.mediaIds);
    if (checksPosts) setConditionValue(there.condition);
    setInstagramAccountId(next);
    errors.clear();
  }

  function pickPosts(field: "trigger" | "condition", value: string) {
    (field === "trigger" ? setMediaIds : setConditionValue)(value);
    setPostsNotice((current) => ({ ...current, [field]: "" }));
    if (errors.errorField === (field === "trigger" ? "posts" : "condition")) errors.clear();
  }

  /** Posts the server found on another account come out, and the step they were on says why. */
  function takeOutPosts({ message, mediaIds: refused }: PostsRefusedError) {
    const without = (value: string) => commaSeparated(parseCommaSeparated(value).filter((id) => !refused.includes(id)));
    const inTrigger = chosenPosts.some((id) => refused.includes(id));
    setMediaIds(without);
    if (conditionType === "media_is") setConditionValue(without);
    openIssue(stepIndex(inTrigger ? "trigger" : "condition"), { field: inTrigger ? "posts" : "condition", message });
  }

  // Any step can be opened from the stepper. Jumping ahead checks the steps
  // in between; the first one that is not finished opens instead, with its
  // problem shown on the field, so a click never silently does nothing.
  function goToStep(next: number) {
    const clamped = Math.max(0, Math.min(wizardSteps.length - 1, next));
    if (clamped > clampedStep) {
      if (openFirstIssue(clampedStep, clamped)) return;
      setHighestUnlockedStep((current) => Math.max(current, clamped));
    }
    errors.clear();
    setActiveStep(clamped);
    setPreviewView(previewViewForStep(wizardSteps[clamped]));
  }

  function goToNextStep() {
    const issue = validateStep(wizardSteps[clampedStep]);
    if (issue) {
      errors.showIssue(issue, true);
      return;
    }
    const next = Math.min(wizardSteps.length - 1, clampedStep + 1);
    errors.clear();
    setHighestUnlockedStep((current) => Math.max(current, next));
    setActiveStep(next);
    setPreviewView(previewViewForStep(wizardSteps[next]));
  }

  function updateAction(index: number, patch: Partial<FlowAction>) {
    setActions((current) => current.map((action, actionIndex) => {
      if (actionIndex !== index) return action;
      return { ...action, ...patch } as FlowAction;
    }));
  }

  function changeActionType(index: number, type: FlowAction["type"]) {
    setActions((current) => current.map((action, actionIndex) => {
      if (actionIndex !== index) return action;
      const previous = action;
      if (type === previous.type) return previous;
      if (type === "send_image") {
        return {
          type,
          imageUrl: "url" in previous ? previous.url : "",
          caption: "text" in previous ? previous.text : "",
        };
      }
      const carriedText = "text" in previous && typeof previous.text === "string" ? previous.text : "";
      if (type === "send_link") return { type, text: carriedText, url: "" };
      if (type === "send_button") return { type, text: carriedText, url: "", buttonLabel: "Open link" };
      if (type === "quick_replies") return { type, text: carriedText, replies: ["Yes", "Not now"] };
      return { type, text: carriedText };
    }));
  }

  function startAtFirstStep(trigger: ClassicTriggerType) {
    setActiveStep(0);
    setHighestUnlockedStep(0);
    setPreviewView(trigger === "comment" ? "post" : "dm");
  }

  function changeTriggerType(value: ClassicTriggerType) {
    setTriggerType(value);
    startAtFirstStep(value);
    if ((value === "comment") === (triggerType === "comment")) return;
    setOtherActions(actions);
    setActions(otherActions ?? [newClassicAction(value === "comment" ? "private_reply" : "send_text")]);
  }

  function changeChannel(next: "INSTAGRAM" | "FACEBOOK") {
    if (next === channel) return;
    setOtherChannel({ triggerType, actions, otherActions, limitPosts, mediaIds, conditionType, conditionValue });
    // The first time, only the reply's text and the words carry over: the
    // posts are the other channel's, and so are a Page reply's versions.
    const reply = actions[0]?.type === "private_reply" ? actions[0].text : "";
    const part: ChannelPart = otherChannel ?? {
      triggerType: "comment",
      actions: [{ type: "private_reply", text: reply }],
      otherActions: null,
      limitPosts: false,
      mediaIds: "",
      ...(conditionType === "media_is" ? { conditionType: "", conditionValue: "" } : { conditionType, conditionValue }),
    };
    setChannel(next);
    setTriggerType(part.triggerType);
    setActions(part.actions);
    setOtherActions(part.otherActions);
    setLimitPosts(part.limitPosts);
    setMediaIds(part.mediaIds);
    setConditionType(part.conditionType);
    setConditionValue(part.conditionValue);
    startAtFirstStep(part.triggerType);
    // One connected Page is the only possible answer - pick it.
    if (next === "FACEBOOK" && !facebookPageId && connectedFacebookPageIds.size === 1) {
      setFacebookPageId([...connectedFacebookPageIds][0]);
    }
  }

  function buildDefinition(replyTo = answerAddress.value): FlowDefinitionV1 {
    const trigger: FlowDefinitionV1["trigger"] =
      triggerType === "comment"
        ? {
            type: "comment",
            match: triggerMatch,
            keywords: triggerMatch === "keyword" ? parseKeywords(keywords) : [],
            mediaIds: chosenPosts,
            ...(triggerMatch === "keyword" && keywordMode !== "any"
              ? keywordMode === "phrase" ? { mode: "contains" as const, phrase: true } : { mode: keywordMode }
              : {}),
            ...(parseKeywords(negativeKeywords).length > 0
              ? { negativeKeywords: parseKeywords(negativeKeywords) }
              : {}),
            ...(replyOncePerUser ? { replyOncePerUser: true } : {}),
          }
        : triggerType === "message" || triggerType === "story_reply"
          ? {
              type: triggerType,
              match: triggerMatch,
              keywords: triggerMatch === "keyword" ? parseKeywords(keywords) : [],
            }
          : { type: triggerType };

    const conditions: FlowCondition[] =
      !usesTextTrigger || conditionType === ""
        ? []
        : conditionType === "contains_keyword"
          ? [{ type: conditionType, keywords: parseKeywords(conditionValue) }]
          : [{ type: conditionType, mediaIds: parseCommaSeparated(conditionValue) }];

    const schedule: FlowDefinitionV1["schedule"] = {};
    const startsAt = localInputToIso(scheduleStart);
    const endsAt = localInputToIso(scheduleEnd);
    if (startsAt) schedule.startsAt = startsAt;
    if (endsAt) schedule.endsAt = endsAt;

    const parsedLimit = Number.parseInt(dailyLimit, 10);

    return {
      version: 1,
      trigger,
      conditions,
      actions: actions.map((action) =>
        action.type === "send_image"
          ? {
              type: action.type,
              imageUrl: action.imageUrl.trim(),
              ...(action.caption?.trim() ? { caption: action.caption.trim() } : {}),
            }
          : action.type === "private_reply"
            ? {
                type: action.type,
                text: action.text.trim(),
                ...(action.textVariants?.map((text) => text.trim()).filter(Boolean).length
                  ? { textVariants: action.textVariants.map((text) => text.trim()).filter(Boolean) }
                  : {}),
              }
            : { ...action, text: action.text.trim() },
      ),
      ...(Number.isFinite(parsedLimit) && parsedLimit > 0 ? { dailySendLimit: parsedLimit } : {}),
      ...(startsAt || endsAt ? { schedule } : {}),
      ...(emailCaptureEnabled && triggerType !== "comment" && emailPrompt.trim() && emailConfirmation.trim()
        ? {
            emailCapture: {
              promptText: emailPrompt.trim(),
              ...(emailRetry.trim() ? { retryText: emailRetry.trim() } : {}),
              confirmationText: emailConfirmation.trim(),
              ...(deliveryEnabled && deliverySubject.trim() && deliveryMessage.trim()
                ? {
                    delivery: {
                      subject: deliverySubject.trim(),
                      message: deliveryMessage.trim(),
                      ...(deliveryLinkUrl.trim() ? { linkUrl: deliveryLinkUrl.trim() } : {}),
                      ...(deliveryLinkLabel.trim() && deliveryLinkUrl.trim()
                        ? { linkLabel: deliveryLinkLabel.trim() }
                        : {}),
                      ...(replyTo.trim() ? { replyTo: replyTo.trim() } : {}),
                    },
                  }
                : {}),
              ...(notifyUrl.trim() ? { notifyUrl: notifyUrl.trim() } : {}),
              ...(captureFields.filter((field) => field.question.trim()).length > 0
                ? {
                    fields: captureFields
                      .filter((field) => field.question.trim())
                      .map((field, index) => ({
                        id: field.id || `field-${index + 1}`,
                        question: field.question.trim(),
                        ...(field.kind !== "text" ? { kind: field.kind } : {}),
                        ...(parseKeywords(field.exitKeywords).length > 0
                          ? { exitKeywords: parseKeywords(field.exitKeywords) }
                          : {}),
                      })),
                  }
                : {}),
              ...(exitText.trim() ? { exitText: exitText.trim() } : {}),
            },
          }
        : {}),
      // Nudges are offered by the editor for every non-comment trigger, so the
      // save gate has to match that exactly. Gating on `usesTextTrigger` instead
      // dropped them on first_contact/story_mention/referral/optin without a word.
      ...(triggerType === "comment"
        ? {}
        : followUps.length > 0
          ? {
              followUps: followUps
                .filter((followUp) => followUp.text.trim())
                .map((followUp) => ({
                  delayMinutes: Math.max(1, Math.min(10_080, Number.parseInt(followUp.delayMinutes, 10) || 60)),
                  text: followUp.text.trim(),
                  ...(followUp.buttonLabel.trim() && followUp.url.trim()
                    ? { buttonLabel: followUp.buttonLabel.trim(), url: followUp.url.trim() }
                    : {}),
                })),
            }
          : {}),
    };
  }

  /** Everything a save persists, for unsaved-changes tracking. Uses the raw
   * account pick rather than the defaulted one, so connections arriving after
   * mount don't read as an edit. The same goes for the answer address. */
  function dirtySnapshot(): string {
    return JSON.stringify({ name, channel, account: isFacebook ? facebookPageId : instagramAccountId, priority, definition: buildDefinition(answerAddress.edited) });
  }
  const [savedSnapshot, setSavedSnapshot] = useState(dirtySnapshot);
  const snapshotNow = dirtySnapshot();
  const newestSnapshot = useNewest(snapshotNow);
  const dirty = snapshotNow !== savedSnapshot;
  useUnsavedChangesGuard(dirty, UNSAVED_AUTOMATION_MESSAGE);
  useStepHistory(clampedStep, goToStep, savedAutomationId);

  /** Switches a live automation off and leaves what is being edited alone. */
  async function turnOff() {
    if (!savedAutomationId) return;
    setPendingIntent("off");
    try {
      const { data } = await sendAutomation(`/api/automations/${savedAutomationId}`, "PATCH", JSON.stringify({ status: "PAUSED" }));
      setStatus((current) => savedStatus(data, "off", current));
      setSavedIntent("off");
      if (data.id) onSaved?.(data as AutomationRecord, "off");
    } catch (caught) {
      errors.fail(toReadableApiError(caught instanceof Error ? caught.message : caught, "Could not turn this automation off"));
    } finally {
      setPendingIntent(null);
    }
  }

  async function save(intent: SaveIntent) {
    errors.clear();
    setSavedIntent(null);
    if (intent === "off") return turnOff();
    // Its messages can still be read; only a save needs a connected account or Page.
    if (isFacebook ? pageGone : accountGone) return openIssue(0, isFacebook ? { field: "target", message: "Select a connected Facebook Page." } : chooseAccountFirst(connections));
    if (openFirstIssue(0, wizardSteps.length)) return;
    setPendingIntent(intent);
    try {
      // Mutually exclusive: the API rejects dual-pinning, so the client only
      // sends the field that the user actually selected. The channel choice
      // is explicit so the saved payload never carries a pair of pins.
      const parsedPriority = Number.parseInt(priority, 10);
      const body: { provider: "INSTAGRAM" | "FACEBOOK"; name: string; definition: FlowDefinitionV1; priority?: number; status?: "DRAFT" | "ACTIVE"; instagramAccountId?: string | null; facebookPageId?: string | null } = {
        provider: channel,
        name,
        definition: buildDefinition(),
        priority: Number.isFinite(parsedPriority) ? parsedPriority : 0,
        ...statusToSave(intent),
      };
      if (channel === "FACEBOOK") {
        if (!facebookPageId) throw new Error(targetError() ?? "Select a connected Facebook Page before saving.");
        body.facebookPageId = facebookPageId;
        body.instagramAccountId = null;
      } else {
        body.instagramAccountId = await accountToSave(selectedInstagramAccountId);
        body.facebookPageId = null;
      }
      const snapshot = dirtySnapshot();
      const saved = await writeAutomation(
        savedAutomationId,
        status,
        () => (createKeyRef.current ??= newCreateKey()),
        body,
        (id) => {
          adoptEditUrl(id);
          setSavedAutomationId(id);
          // The server holds an earlier try's content until the PATCH lands:
          // matches no snapshot, so the builder reads unsaved until then.
          setSavedSnapshot(SERVER_HOLDS_EARLIER_TRY);
        },
      );
      if (saved.id) {
        if (!savedAutomationId) adoptEditUrl(saved.id);
        setSavedAutomationId(saved.id);
      }
      setSavedSnapshot(snapshot);
      answerAddress.saved();
      setStatus((current) => savedStatus(saved, intent, current));
      setSavedIntent(intent);
      // Once it is on, the page around opens the automation; not over what somebody wrote meanwhile.
      if (saved.id) onSaved?.(saved as AutomationRecord, intent === "activate" && newestSnapshot.current !== snapshot ? "keep" : intent);
    } catch (caught) {
      if (caught instanceof PostsRefusedError) takeOutPosts(caught);
      else if (caught instanceof StatusChangedError) {
        // The buttons and the page around follow what it does now; what was typed stays.
        setStatus(caught.automation.status);
        onSaved?.(caught.automation, "keep");
        errors.fail(caught.message);
      } else errors.fail(toReadableApiError(caught instanceof Error ? caught.message : caught, "Could not save this automation"));
    } finally {
      setPendingIntent(null);
    }
  }

  const previewVars = previewVariables({
    handle: triggerType === "comment" ? (isFacebook ? PREVIEW_PAGE_FAN : PREVIEW_HANDLE) : undefined,
    keyword: usesTextTrigger && triggerMatch === "keyword" ? parseKeywords(keywords)[0] : undefined,
    hasPost: triggerType === "comment",
  });
  const dmMessages: DmBubble[] = actions.flatMap((action, index) => {
    const bubbles: DmBubble[] = [];
    if (action.type === "send_image" && action.imageUrl.trim()) {
      bubbles.push({ id: `action-${index}`, from: "bot", imageUrl: action.imageUrl });
    } else if (action.type !== "send_image" && action.text.trim()) {
      const answers = action.type === "quick_replies" ? action.replies.map((reply) => renderTemplate(reply.trim(), previewVars)).filter(Boolean) : [];
      const limit = action.type === "send_link" || action.type === "send_button" ? "withButton" : "message";
      bubbles.push({ id: `action-${index}`, from: "bot", text: renderTemplate(action.text, previewVars), limit, ...(answers.length > 0 ? { actions: answers } : {}) });
    }
    if (action.type === "send_button" && action.buttonLabel.trim()) {
      bubbles.push({ id: `action-${index}-button`, from: "tap", button: renderTemplate(action.buttonLabel, previewVars) });
    }
    return bubbles;
  });

  // Covers every place a template can leave a placeholder behind: action links,
  // image sources, the thank-you message, the fulfillment email's link, and
  // follow-up nudge buttons.
  const hasPlaceholderLinks =
    actions.some((action) =>
      isPlaceholderUrl(action.type === "send_image" ? action.imageUrl : "url" in action ? action.url : undefined))
    || (triggerType !== "comment" && (
      (emailCaptureEnabled && mentionsPlaceholder(emailConfirmation))
      || (emailCaptureEnabled && deliveryEnabled && isPlaceholderUrl(deliveryLinkUrl))
      || followUps.some((followUp) => isPlaceholderUrl(followUp.url))
    ));

  const previewMediaId = chosenPosts[0];
  const previewThumb = previewMediaId ? mediaThumbs[previewMediaId] : undefined;
  // First non-empty reply text from the v1 action list. v2 stores replies in
  // `publicReplies`; v1 uses the `actions` array with a `private_reply` or
  // `send_text` action. We take any action's text to feed the FB preview.
  const firstReplyText = actions
    .map((a) => ("text" in a ? a.text.trim() : ""))
    .find((text) => Boolean(text));
  const selectedPage = facebookPages.find((page) => page.pageId === facebookPageId);

  const keywordList = parseKeywords(keywords);
  const textNoun = triggerType === "comment" ? "comment" : triggerType === "story_reply" ? "Story reply" : "message";
  const postCount = chosenPosts.length;
  const multiMessage = triggerType !== "comment";
  const activeFollowUps = multiMessage ? followUps.filter((followUp) => followUp.text.trim()) : [];

  function messageFields(action: FlowAction, index: number) {
    const replyLabel = isFacebook ? "Reply 1" : "Message text";
    return (
      <>
        {multiMessage && (
          <Field label="What to send">
            <select value={action.type} onChange={(event) => changeActionType(index, event.target.value as FlowAction["type"])}>
              {allowedActionTypes.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </Field>
        )}
        {action.type !== "send_image" && (
          <Field label={replyLabel} limit={isFacebook ? undefined : action.type === "send_link" || action.type === "send_button" ? "withButton" : "message"} hint={<PersonalizeButtons onInsert={(token) => updateAction(index, { text: appendToken(action.text, token) })} />}>
            <textarea
              value={action.text}
              onChange={(event) => updateAction(index, { text: event.target.value })}
              rows={3}
              placeholder={isFacebook ? "Thanks for asking! Here are the details…" : "Write the exact message to send"}
              maxLength={1_000}
            />
          </Field>
        )}
        {isFacebook && action.type === "private_reply" && (
          <PublicPageReplyVariants firstReply={action.text} variants={action.textVariants ?? []} onChange={(textVariants) => updateAction(index, { textVariants })} />
        )}
        {action.type === "send_image" && (
          <>
            <Field label="Photo link" hint="A public link to a .jpg or .png file.">
              <input
                value={action.imageUrl}
                onChange={(event) => updateAction(index, { imageUrl: event.target.value } as Partial<FlowAction>)}
                placeholder="https://your-site.com/photo.jpg"
                inputMode="url"
              />
            </Field>
            <Field label="Caption" optional limit="message" hint="Sent as its own message right after the photo.">
              <textarea
                value={action.caption ?? ""}
                onChange={(event) => updateAction(index, { caption: event.target.value } as Partial<FlowAction>)}
                rows={2}
                maxLength={1_000}
              />
            </Field>
          </>
        )}
        {(action.type === "send_link" || action.type === "send_button") && (
          <div className="builder-field-row">
            <Field label="Link">
              <input value={action.url} onChange={(event) => updateAction(index, { url: event.target.value } as Partial<FlowAction>)} placeholder="https://your-site.com/guide" inputMode="url" />
            </Field>
            {action.type === "send_button" && (
              <Field label="Button text" className="is-short" limit="button">
                <input value={action.buttonLabel} onChange={(event) => updateAction(index, { buttonLabel: event.target.value } as Partial<FlowAction>)} placeholder="Open guide" />
              </Field>
            )}
          </div>
        )}
        {action.type === "quick_replies" && (
          <div className="builder-subfields">
            <p className="builder-subfields-title">Answer buttons</p>
            <div className="builder-field-row">
              {[0, 1, 2, 3].map((chipIndex) => (
                <Field label={`Answer ${chipIndex + 1}`} optional={chipIndex > 1} key={chipIndex}>
                  <input
                    value={action.replies[chipIndex] ?? ""}
                    maxLength={QUICK_REPLY_LABEL_MAX_LENGTH}
                    placeholder={chipIndex === 0 ? "Sounds good" : chipIndex === 1 ? "Not now" : undefined}
                    onChange={(event) => {
                      const next = [...action.replies];
                      while (next.length < 4) next.push("");
                      next[chipIndex] = event.target.value;
                      updateAction(index, { replies: next } as Partial<FlowAction>);
                    }}
                  />
                </Field>
              ))}
            </div>
            <p className="builder-note">Up to four buttons, 20 characters each. When someone taps one, its text comes back to you as their reply.</p>
          </div>
        )}
      </>
    );
  }

  function reviewMessage(action: FlowAction, index: number) {
    if (action.type === "send_image") {
      return <ReviewQuote key={index} text={`Photo${action.caption?.trim() ? `, then “${action.caption.trim()}”` : ""}`} />;
    }
    const button = action.type === "send_button" ? action.buttonLabel.trim() || undefined : undefined;
    const tail = action.type === "send_link" && action.url.trim() ? ` ${action.url.trim()}` : "";
    const answers = action.type === "quick_replies" ? action.replies.filter((reply) => reply.trim()) : [];
    return (
      <span className="review-quote-group" key={index}>
        <ReviewQuote text={`${action.text.trim() || "(no text yet)"}${tail}`} button={button} />
        {answers.length > 0 ? <span className="review-answers">{answers.map((answer) => <span key={answer}>{answer}</span>)}</span> : null}
      </span>
    );
  }

  const triggerBeat = (() => {
    // Comments read "Someone comments “x” on any of your posts"; the other
    // triggers keep their own sentence and add the words after it.
    let sentence = triggerType === "comment" ? "Someone comments" : classicTriggerSentence(triggerType, isFacebook);
    if (usesTextTrigger && triggerMatch === "keyword") {
      sentence += keywordList.length
        ? `${triggerType === "comment" ? "" : " with"} ${quotedList(triggerType === "comment" && keywordMode === "phrase" ? keywordPhrases(keywordList) : keywordList)}`
        : " with a keyword (add one in step 1)";
    }
    if (triggerType === "comment") {
      sentence += postCount > 0
        ? ` on ${postCount} chosen post${postCount === 1 ? "" : "s"}`
        : isFacebook ? " on any of your Page’s posts" : " on any of your posts";
    }
    sentence += ".";
    if (usesTextTrigger && conditionType === "contains_keyword") {
      sentence += ` It only replies if the ${textNoun} also contains ${quotedList(parseKeywords(conditionValue))}.`;
    } else if (usesTextTrigger && conditionType === "media_is") {
      const count = parseCommaSeparated(conditionValue).length;
      sentence += ` It only replies on ${count} chosen post${count === 1 ? "" : "s"}.`;
    }
    return sentence;
  })();

  const actionLead = triggerType === "comment"
    ? isFacebook
      ? `Your Page replies under their comment${(actions[0]?.type === "private_reply" && (actions[0].textVariants ?? []).filter((text) => text.trim()).length > 0) ? ", taking turns between your versions, starting with" : ""}:`
      : "Linkar sends them a private DM:"
    : actions.length === 1
      ? "Linkar replies with:"
      : `Linkar replies with ${actions.length} messages, in order:`;

  const reminderNote = reminderReachProblem(...activeFollowUps.map((followUp) => Number.parseInt(followUp.delayMinutes, 10)));
  const reminderBeat = activeFollowUps.length > 0
    ? `Then ${activeFollowUps.length} reminder message${activeFollowUps.length === 1 ? " follows" : "s follow"}, ${activeFollowUps
      .map((followUp) => describeDelay(Math.max(1, Math.min(10_080, Number.parseInt(followUp.delayMinutes, 10) || 60))))
      .join(" and ")} later.${reminderNote ? ` ${reminderNote}` : ""}`
    : null;

  const notice = error && !errors.errorField
    ? <ActionNotice tone="error" message={error} onDismiss={errors.clear} />
    : !error && savedIntent
      ? (
        <ActionNotice
          tone="success"
          message={savedMessage(savedIntent, status, dirty)}
          onDismiss={() => setSavedIntent(null)}
        />
      )
      : null;

  return (
    // noValidate: the browser cannot show its own warning on a hidden step, so a
    // press would do nothing. Every step checks its fields itself.
    <form ref={rootRef} noValidate className="builder-layout" onSubmit={(event) => { event.preventDefault(); void save(choices.primary.intent); }}>
      <div className="builder-main">
        <BuilderHeader
          embedded={embedded}
          title={savedAutomationId ? "Edit automatic reply" : "New automatic reply"}
          description={templateLede("Choose when it runs and what it says. Nothing goes live until you turn it on.", templateTitle)}
          stepper={(
            <BuilderStepper
              steps={wizardSteps.map((key) => ({ label: CLASSIC_STEP_LABELS[key] }))}
              active={clampedStep}
              unlocked={highestUnlockedStep}
              onSelect={goToStep}
            />
          )}
        />

        <WizardStep
          hidden={isStepHidden("trigger")}
          title="When should this run?"
          description="Pick the account, then what someone does to start it."
        >
          <StepGroup title="Where should it run?">
            <ChannelSelector
              channel={channel}
              instagramAccountId={selectedInstagramAccountId}
              facebookPageId={facebookPageId}
              instagramConnections={connections}
              instagramLoaded={connectionsLoaded}
              instagramGone={accountGone}
              facebookPages={facebookPages}
              facebookLoaded={facebookPagesLoaded}
              onRetry={channel === "FACEBOOK" ? facebookPagesFailed && retryFacebookPages : connectionsFailed && retryConnections}
              error={fieldError("target")}
              onChannelChange={changeChannel}
              onInstagramAccountChange={changeAccount}
              onFacebookPageChange={setFacebookPageId}
            />
          </StepGroup>

          <StepGroup title="What starts it?">
            <div className="builder-field-row">
              <Field label="Starts when" hint={triggerType === "referral" ? "Someone new to you gets this after their first message. Instagram doesn’t tell Linkar sooner." : undefined}>
                <select value={triggerType} onChange={(event) => changeTriggerType(event.target.value as ClassicTriggerType)}>
                  <option value="comment">{classicTriggerSentence("comment", isFacebook)}</option>
                  {!isFacebook && <option value="message">{classicTriggerSentence("message", false)}</option>}
                  {!isFacebook && <option value="first_contact">{classicTriggerSentence("first_contact", false)}</option>}
                  {!isFacebook && <option value="story_reply">{classicTriggerSentence("story_reply", false)}</option>}
                  {!isFacebook && <option value="story_mention">{classicTriggerSentence("story_mention", false)}</option>}
                  {!isFacebook && <option value="referral">{classicTriggerSentence("referral", false)}</option>}
                  {!isFacebook && <option value="optin">{classicTriggerSentence("optin", false)}</option>}
                </select>
              </Field>
              {usesTextTrigger && (
                <Field label={`Which ${textNoun === "Story reply" ? "Story replies" : `${textNoun}s`} count?`}>
                  <select value={triggerMatch} onChange={(event) => setTriggerMatch(event.target.value as "keyword" | "any")}>
                    <option value="keyword">Only ones with certain words</option>
                    <option value="any">Every {textNoun}</option>
                  </select>
                </Field>
              )}
            </div>
            {usesTextTrigger && triggerMatch === "keyword" && (
              <KeywordInput
                label="Words to look for"
                value={keywords}
                onChange={setKeywords}
                placeholder="price, link, guide"
                hint="Press Enter after each word. Capital letters don’t matter."
                error={fieldError("keywords")}
                suggestions={suggestions}
              />
            )}
            {triggerType === "comment" && (
              <CommentPostsField
                limited={limitPosts}
                onLimitedChange={setLimitPosts}
                mediaIds={mediaIds}
                provider={channel}
                accountId={postsOf}
                notice={postsNotice.trigger}
                error={fieldError("posts")}
                onMediaIdsChange={(value) => pickPosts("trigger", value)}
                onMediaIndexChange={onMediaIndexChange}
              />
            )}
            {triggerType === "comment" && (
              <Disclosure
                summary="More matching options"
                initiallyOpen={keywordMode !== "any" || Boolean(negativeKeywords.trim()) || replyOncePerUser}
              >
                {triggerMatch === "keyword" && (
                  <CommentKeywordControls
                    mode={keywordMode}
                    negativeKeywords={negativeKeywords}
                    onModeChange={setKeywordMode}
                    onNegativeKeywordsChange={setNegativeKeywords}
                  />
                )}
                <ReplyOncePerPersonToggle checked={replyOncePerUser} onChange={setReplyOncePerUser} />
              </Disclosure>
            )}
          </StepGroup>

          <StepGroup title="Name it">
            <Field label="Automation name" hint="Only you see this. It helps you find it later." error={fieldError("name")}>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Send the price list"
                maxLength={120}
              />
            </Field>
          </StepGroup>
        </WizardStep>

        {usesTextTrigger && (
          <WizardStep
            hidden={isStepHidden("condition")}
            title="Who should it reply to?"
            optional
            description={`It replies to every ${textNoun} that matches step 1. Add a second check only if you need one.`}
          >
            <Field label="Only reply if">
              <select value={conditionType} onChange={(event) => setConditionType(event.target.value as "" | FlowCondition["type"])}>
                <option value="">No extra check</option>
                <option value="contains_keyword">The {textNoun} also contains certain words</option>
                <option value="media_is">It’s on one of certain posts</option>
              </select>
            </Field>
            {conditionType === "contains_keyword" && (
              <KeywordInput
                label="Words it must also contain"
                value={conditionValue}
                onChange={setConditionValue}
                placeholder="size, colour"
                hint="Press Enter after each word."
                error={fieldError("condition")}
              />
            )}
            {conditionType === "media_is" && isFacebook && (
              <Field label="Post IDs" hint="Separate several with commas." error={fieldError("condition")}>
                <input value={conditionValue} onChange={(event) => setConditionValue(event.target.value)} />
              </Field>
            )}
            {conditionType === "media_is" && !isFacebook && (
              <div className="builder-field">
                <p className="builder-subfields-title">Only these posts</p>
                <MediaPicker
                  accountId={postsOf}
                  selectedIds={parseCommaSeparated(conditionValue)}
                  onChange={(ids) => pickPosts("condition", commaSeparated(ids))}
                />
                {fieldError("condition") ? <FieldError message={fieldError("condition")} /> : <PostsNotice text={postsNotice.condition} />}
              </div>
            )}
          </WizardStep>
        )}

        <WizardStep
          hidden={isStepHidden("action")}
          title={isFacebook ? "What should it reply publicly?" : "What should it reply?"}
          description={
            triggerType === "comment"
              ? isFacebook
                ? "Your Page posts this under their comment, where everyone can see it."
                : "Linkar sends this privately to their DMs. It’s the only message a comment can start."
              : "Write the messages Linkar sends back, in order."
          }
        >
          {actions.map((action, index) => (
            multiMessage ? (
              <fieldset className="message-editor" key={index}>
                <legend>Message {index + 1}</legend>
                {actions.length > 1 && (
                  <button
                    className="icon-button message-editor-remove"
                    type="button"
                    aria-label={`Remove message ${index + 1}`}
                    onClick={() => setActions((current) => current.filter((_, actionIndex) => actionIndex !== index))}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
                {messageFields(action, index)}
              </fieldset>
            ) : (
              <div className="message-editor is-single" key={index}>{messageFields(action, index)}</div>
            )
          ))}
          <FieldError message={fieldError("actions")} />
          {/* Only comment flows are capped at a single action (the schema
              enforces one private reply); every DM-side trigger, keyword
              matched or not, can chain up to MAX_CLASSIC_ACTIONS messages. */}
          {multiMessage && actions.length < MAX_CLASSIC_ACTIONS && (
            <div className="builder-add-row">
              <button
                className="button button-secondary"
                type="button"
                onClick={() => setActions((current) => [...current, newClassicAction("send_text")])}
              >
                <Plus size={16} /> Add another message
              </button>
              <p>{actions.length > 1 ? "Messages send in order, one after another." : `Up to ${MAX_CLASSIC_ACTIONS} messages, sent in order.`}</p>
            </div>
          )}
          {multiMessage && (
            <StepGroup
              title="Send a reminder later?"
              description="For example “Still interested?” 20 hours later. Linkar drops it when the person replies or asks you to stop."
            >
              {followUps.map((followUp, index) => (
                <fieldset className="message-editor" key={index}>
                  <legend>Reminder {index + 1}</legend>
                  <button
                    className="icon-button message-editor-remove"
                    type="button"
                    aria-label={`Remove reminder ${index + 1}`}
                    onClick={() => setFollowUps((current) => current.filter((_, i) => i !== index))}
                  >
                    <Trash2 size={16} />
                  </button>
                  <Field
                    label="Wait before sending (minutes)"
                    className="is-short"
                    error={fieldError(reminderDelayField(index))}
                    hint={describeDelay(Number.parseInt(followUp.delayMinutes, 10)) ? `Sends ${describeDelay(Number.parseInt(followUp.delayMinutes, 10))} later.` : "60 is an hour, 1200 is 20 hours."}
                  >
                    <input
                      type="number"
                      min={1}
                      max={10_080}
                      value={followUp.delayMinutes}
                      onChange={(event) =>
                        setFollowUps((current) => current.map((f, i) => (i === index ? { ...f, delayMinutes: event.target.value } : f)))}
                    />
                  </Field>
                  {reminderReachProblem(Number.parseInt(followUp.delayMinutes, 10)) && (
                    <p className="builder-callout is-warning" role="status">
                      <AlertTriangle size={16} aria-hidden />
                      <span>{reminderReachProblem(Number.parseInt(followUp.delayMinutes, 10))}</span>
                    </p>
                  )}
                  <Field
                    label="Reminder message"
                    limit={followUp.buttonLabel.trim() && followUp.url.trim() ? "withButton" : "message"}
                    hint={<PersonalizeButtons onInsert={(token) => setFollowUps((current) => current.map((f, i) => (i === index ? { ...f, text: appendToken(f.text, token) } : f)))} />}
                  >
                    <textarea
                      value={followUp.text}
                      onChange={(event) =>
                        setFollowUps((current) => current.map((f, i) => (i === index ? { ...f, text: event.target.value } : f)))}
                      rows={2}
                      maxLength={1_000}
                      placeholder="Still interested? 👋 Your offer ends tonight."
                    />
                  </Field>
                  <div className="builder-field-row">
                    <Field label="Reminder button text" optional limit="button">
                      <input
                        value={followUp.buttonLabel}
                        onChange={(event) =>
                          setFollowUps((current) => current.map((f, i) => (i === index ? { ...f, buttonLabel: event.target.value } : f)))}
                        maxLength={80}
                        placeholder="Claim the offer"
                      />
                    </Field>
                    <Field label="Reminder button link" optional={!followUp.buttonLabel.trim()}>
                      <input
                        value={followUp.url}
                        onChange={(event) =>
                          setFollowUps((current) => current.map((f, i) => (i === index ? { ...f, url: event.target.value } : f)))}
                        placeholder="https://your-site.com/offer"
                        inputMode="url"
                      />
                    </Field>
                  </div>
                </fieldset>
              ))}
              <FieldError message={fieldError("followUps")} />
              {followUps.length < 2 && (
                <div className="builder-add-row">
                  <button
                    type="button"
                    className="button button-secondary"
                    onClick={() => setFollowUps((current) => [...current, { delayMinutes: String(DEFAULT_REMINDER_MINUTES), text: "", buttonLabel: "", url: "" }])}
                  >
                    <Plus size={16} /> Add a reminder message
                  </button>
                  <p>Up to two.</p>
                </div>
              )}
            </StepGroup>
          )}
        </WizardStep>

        {triggerType !== "comment" && (
          <WizardStep
            hidden={isStepHidden("email")}
            title="Ask for their email?"
            optional
            description="After it replies, Linkar can ask for an email address and save it to Contacts."
          >
            <ToggleRow
              label="Ask for the person’s email after replying"
              checked={emailCaptureEnabled}
              onChange={setEmailCaptureEnabled}
            />
            {emailCaptureEnabled && (
              <>
                <p className="builder-note">
                  Linkar checks the reply looks like a real address and asks again up to two times. If someone already
                  sent an email in their first message, it’s saved straight away.
                </p>
                <Field label="Question asking for their email" limit="message">
                  <textarea
                    value={emailPrompt}
                    onChange={(event) => setEmailPrompt(event.target.value)}
                    rows={2}
                    maxLength={500}
                    placeholder="What’s the best email to send it to?"
                  />
                </Field>
                <Field label="Thank-you message" limit="message" hint={`Emails are saved to Contacts.${canExport ? " You can export them as a CSV from there any time." : ""}`}>
                  <textarea
                    value={emailConfirmation}
                    onChange={(event) => setEmailConfirmation(event.target.value)}
                    rows={2}
                    maxLength={500}
                    placeholder="You’re in! ✅ Here’s your guide: https://yourshop.com/guide"
                  />
                </Field>
                <FieldError message={fieldError("email")} />
                <Field label="If their reply isn’t an email" optional limit="message">
                  <textarea
                    value={emailRetry}
                    onChange={(event) => setEmailRetry(event.target.value)}
                    rows={2}
                    maxLength={500}
                    placeholder="Hmm, that doesn’t look like an email. Could you check it?"
                  />
                </Field>

                <StepGroup title="Email them something right away?">
                  <ToggleRow
                    label="Send an email as soon as they share their address"
                    hint="It comes from Linkar’s email address."
                    checked={deliveryEnabled}
                    onChange={setDeliveryEnabled}
                  />
                  {deliveryEnabled && !canSendEmail ? <EmailNotReadyNote /> : null}
                  {deliveryEnabled && (
                    <>
                      <Field label="Email subject">
                        <input
                          value={deliverySubject}
                          onChange={(event) => setDeliverySubject(event.target.value)}
                          maxLength={200}
                          placeholder="Here’s your guide 🎁"
                        />
                      </Field>
                      <Field label="Email message">
                        <textarea
                          value={deliveryMessage}
                          onChange={(event) => setDeliveryMessage(event.target.value)}
                          rows={3}
                          maxLength={1000}
                          placeholder="Thanks for subscribing! Your guide is right here."
                        />
                      </Field>
                      <div className="builder-field-row">
                        <Field label="Link in the email" optional>
                          <input
                            value={deliveryLinkUrl}
                            onChange={(event) => setDeliveryLinkUrl(event.target.value)}
                            placeholder="https://your-site.com/guide.pdf"
                            inputMode="url"
                          />
                        </Field>
                        <Field label="Link text" optional>
                          <input
                            value={deliveryLinkLabel}
                            onChange={(event) => setDeliveryLinkLabel(event.target.value)}
                            maxLength={80}
                            placeholder="Download the guide"
                          />
                        </Field>
                      </div>
                      <AnswerAddressField value={answerAddress.value} onChange={answerAddress.set} error={fieldError("replyTo")} />
                      <FieldError message={fieldError("delivery")} />
                    </>
                  )}
                </StepGroup>

                <Disclosure
                  summary="Extra questions and other apps"
                  initiallyOpen={captureFields.length > 0 || Boolean(notifyUrl.trim()) || Boolean(exitText.trim())}
                  hasError={errors.errorField === "length"}
                >
                  <StepGroup
                    title="Extra questions"
                    description="Asked after their email, up to five. Answers are saved with the contact. Someone whose email you already have is asked only these."
                  >
                    {captureFields.map((field, index) => (
                      <fieldset className="message-editor" key={field.id}>
                        <legend>Question {index + 1}</legend>
                        <button
                          type="button"
                          className="icon-button message-editor-remove"
                          aria-label={`Remove question ${index + 1}`}
                          onClick={() => setCaptureFields((current) => current.filter((_, i) => i !== index))}
                        >
                          <Trash2 size={16} />
                        </button>
                        <Field label="Question" limit="message">
                          <input
                            value={field.question}
                            onChange={(event) =>
                              setCaptureFields((current) => current.map((f, i) => (i === index ? { ...f, question: event.target.value } : f)))
                            }
                            maxLength={300}
                            placeholder="e.g. What’s your name?"
                          />
                        </Field>
                        <div className="builder-field-row">
                          <Field label="Answer type">
                            <select
                              value={field.kind}
                              onChange={(event) =>
                                setCaptureFields((current) => current.map((f, i) => (i === index ? { ...f, kind: event.target.value as BuilderField["kind"] } : f)))}
                            >
                              <option value="text">Anything</option>
                              <option value="email">Email address</option>
                              <option value="phone">Phone number</option>
                              <option value="number">Number</option>
                            </select>
                          </Field>
                          <Field label="Words that end the questions" optional hint="e.g. no, not now">
                            <input
                              value={field.exitKeywords}
                              onChange={(event) =>
                                setCaptureFields((current) => current.map((f, i) => (i === index ? { ...f, exitKeywords: event.target.value } : f)))}
                            />
                          </Field>
                        </div>
                      </fieldset>
                    ))}
                    {captureFields.length < 5 && (
                      <div className="builder-add-row">
                        <button
                          type="button"
                          className="button button-secondary"
                          onClick={() => setCaptureFields((current) => [...current, { id: `field-${Date.now()}`, question: "", kind: "text", exitKeywords: "" }])}
                        >
                          <Plus size={16} /> Add question
                        </button>
                      </div>
                    )}
                    {captureFields.some((field) => parseKeywords(field.exitKeywords).length > 0) && (
                      <Field label="Message when they stop" limit="message" hint="The rest of the questions are skipped. Anything they already answered is kept.">
                        <textarea
                          value={exitText}
                          onChange={(event) => setExitText(event.target.value)}
                          rows={2}
                          maxLength={500}
                          placeholder="No problem! Thanks for your time."
                        />
                      </Field>
                    )}
                  </StepGroup>
                  <Field
                    label="Send new leads to another app"
                    optional
                    hint="For tools like Zapier. Linkar sends each new email, the automation name and the time to this address. Answers to your extra questions follow in a second message."
                  >
                    <input
                      value={notifyUrl}
                      onChange={(event) => setNotifyUrl(event.target.value)}
                      placeholder="https://hooks.zapier.com/…"
                      inputMode="url"
                    />
                  </Field>
                </Disclosure>
              </>
            )}
          </WizardStep>
        )}

        <WizardStep
          hidden={isStepHidden("guardrails")}
          title="Any limits on when or how often?"
          optional
          description="Most automations don’t need these. Leave them empty to run all the time."
        >
          <Field label="Daily limit" optional className="is-short" hint="The most people it replies to in a day. After that it pauses until tomorrow." error={fieldError("dailyLimit")}>
            <input
              type="number"
              name={DAILY_LIMIT_FIELD}
              min={1}
              max={1000}
              value={dailyLimit}
              onChange={(event) => setDailyLimit(event.target.value)}
              placeholder="No limit"
            />
          </Field>
          <div className="builder-field-row">
            <Field label="Run from" optional>
              <input
                type="datetime-local"
                value={scheduleStart}
                onChange={(event) => setScheduleStart(event.target.value)}
              />
            </Field>
            <Field label="Run until" optional>
              <input
                type="datetime-local"
                value={scheduleEnd}
                onChange={(event) => setScheduleEnd(event.target.value)}
              />
            </Field>
          </div>
          <p className="builder-note">Anything outside these dates is ignored. Handy for launches and limited offers.</p>
          <FieldError message={fieldError("schedule")} />
          <Disclosure summary="If another automation also matches" initiallyOpen={priority.trim() !== "" && priority.trim() !== "0"} hasError={fieldError("priority") !== null}>
            <AutomationPriorityField value={priority} onChange={setPriority} error={fieldError("priority")} />
          </Disclosure>
        </WizardStep>

        <WizardStep
          hidden={isStepHidden("review")}
          title={choices.title}
          description="Here’s what will happen. Go back to any step to change it."
          className="review-step"
        >
          <ReviewStory title={<>“{name.trim() || "Untitled"}” on {channelPhrase(channel, isFacebook ? selectedPage?.pageName : connection?.username)}</>}>
            <ReviewBeat icon={<MessageCircle size={17} />}>
              <p>{triggerBeat}</p>
            </ReviewBeat>
            <ReviewBeat icon={<Send size={17} />}>
              <p>{actionLead}</p>
              <div className="review-quotes">{actions.map(reviewMessage)}</div>
            </ReviewBeat>
            {triggerType !== "comment" && emailCaptureEnabled && (
              <ReviewBeat icon={<Mail size={17} />}>
                <p>
                  Then it asks for their email and saves it to Contacts.
                  {deliveryEnabled && canSendEmail && deliverySubject.trim() ? ` It emails them “${deliverySubject.trim()}” straight away.` : ""}
                </p>
                {deliveryEnabled && !canSendEmail ? <EmailNotReadyNote /> : null}
              </ReviewBeat>
            )}
            {reminderBeat && (
              <ReviewBeat icon={<Send size={17} />}>
                <p>{reminderBeat}</p>
              </ReviewBeat>
            )}
            <ReviewBeat icon={<CalendarClock size={17} />}>
              {limitsSentences({ dailyLimit, scheduleStart, scheduleEnd, priority, oncePerPerson: triggerType === "comment" && replyOncePerUser })
                .map((sentence) => <p key={sentence}>{sentence}</p>)}
            </ReviewBeat>
          </ReviewStory>
          {hasPlaceholderLinks && (
            <p className="builder-callout is-warning" role="status">
              <AlertTriangle size={16} aria-hidden />
              <span>A link here still points at example.com. Swap in your own before this goes live, or the people who reply will get a dead link.</span>
            </p>
          )}
          <p className="builder-note">{choices.note}</p>
        </WizardStep>

        <BuilderFooter
          notice={notice}
          status={<SaveState dirty={dirty} saved={Boolean(savedAutomationId)} />}
          isFirst={clampedStep === 0}
          isLast={clampedStep === wizardSteps.length - 1}
          pendingIntent={pendingIntent}
          choices={choices}
          submitsForm
          onBack={() => goToStep(clampedStep - 1)}
          onNext={goToNextStep}
          onSave={(intent) => void save(intent)}
          onPreview={() => { errors.clear(); setMobilePreviewOpen(true); }}
          previewOpen={mobilePreviewOpen}
        />
      </div>

      <PreviewPanel
        open={mobilePreviewOpen}
        onClose={() => setMobilePreviewOpen(false)}
        panelRef={previewRef}
        closeRef={previewCloseRef}
        hint="Updates as you type. Nothing is sent."
      >
        {isFacebook ? (
          <FacebookPagePreview
            pageName={selectedPage?.pageName ?? "Your Page"}
            pageAvatarUrl={selectedPage?.avatarUrl}
            posterName="Your brand"
            postBody=""
            commentAuthor={PREVIEW_PAGE_FAN}
            commentText={triggerMatch === "keyword" ? (keywordList[0] ? `“${keywordList[0]}”` : "any comment") : "any comment"}
            replyText={firstReplyText ? renderTemplate(firstReplyText, previewVars) : ""}
          />
        ) : (
          <InstagramPreview
            view={previewView}
            onViewChange={setPreviewView}
            showPost={triggerType === "comment"}
            showComments={false}
            username={connection?.username ?? "yourbrand"}
            avatarUrl={connection?.avatarUrl}
            postImageUrl={previewThumb?.thumbnailUrl}
            postIsReel={previewThumb?.isReel}
            messages={dmMessages}
          />
        )}
      </PreviewPanel>
    </form>
  );
}

type MediaSource = "specific_media" | "all_media" | "next_media";

const defaultDefinitionV2: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: [] },
  publicReplies: [""],
  openingMessage: { text: "", optInButtonLabel: "Get it" },
  // Off unless someone switches it on: Meta's spam rules speak against it.
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "I followed" },
  delivery: { text: "", url: "", buttonLabel: "" },
};

const WIZARD_STEPS = ["Choose posts", "Comments", "First DM", "Send link", "Limits", "Review"] as const;
const STEP_PREVIEW_VIEW: PreviewView[] = ["post", "comments", "dm", "dm", "dm", "dm"];

function isLocalDeliveryUrl(url: URL): boolean {
  return url.protocol === "http:" && url.hostname === "localhost";
}

function looksLikeTwoLinksPastedTogether(url: string): boolean {
  return (url.match(/https?:\/\//gi)?.length ?? 0) > 1;
}

function AutomationBuilderV2({
  automationId,
  templateTitle,
  initialName = "",
  initialDefinition = defaultDefinitionV2,
  initialInstagramAccountId = "",
  initialMediaIds = [],
  initialPriority = 0,
  initialStatus = "DRAFT",
  embedded = false,
  attachedToPost = false,
  onSaved,
}: {
  automationId?: string;
  templateTitle?: string;
  initialName?: string;
  initialDefinition?: FlowDefinitionV2;
  initialInstagramAccountId?: string;
  initialMediaIds?: string[];
  initialPriority?: number;
  initialStatus?: AutomationStatus;
  embedded?: boolean;
  attachedToPost?: boolean;
  onSaved?: AutomationBuilderProps["onSaved"];
}) {
  const [name, setName] = useState(initialName);
  const [instagramAccountId, setInstagramAccountId] = useState(initialInstagramAccountId);
  const [savedAutomationId, setSavedAutomationId] = useState(automationId);
  // Sent with every create until the server returns an id (see the classic builder).
  const createKeyRef = useRef<string | null>(null);
  const [source, setSource] = useState<MediaSource>(initialDefinition.trigger.source);
  const [mediaIds, setMediaIds] = useState<string[]>(
    [...new Set([...initialDefinition.trigger.mediaIds, ...initialMediaIds])],
  );
  const [mediaSnapshots, setMediaSnapshots] = useState<MediaSnapshot[]>(initialDefinition.trigger.mediaSnapshots);
  // Posts picked while another account was chosen, and the word about them being gone.
  const [otherAccounts, setOtherAccounts] = useState<Record<string, { mediaIds: string[]; mediaSnapshots: MediaSnapshot[] }>>({});
  const [postsNotice, setPostsNotice] = useState("");
  const [match, setMatch] = useState<"keyword" | "any">(initialDefinition.trigger.match);
  const [keywords, setKeywords] = useState(commaSeparated(initialDefinition.trigger.keywords));
  // On unless switched off, also for campaigns saved before the option existed.
  const [oncePerPerson, setOncePerPerson] = useState(initialDefinition.trigger.replyOncePerUser !== false);
  const [publicReplies, setPublicReplies] = useState<string[]>(
    initialDefinition.publicReplies.length > 0 ? initialDefinition.publicReplies : [""],
  );
  const [openingText, setOpeningText] = useState(initialDefinition.openingMessage.text);
  const [optInButtonLabel, setOptInButtonLabel] = useState(initialDefinition.openingMessage.optInButtonLabel);
  const [notFollowingMessage, setNotFollowingMessage] = useState(initialDefinition.followGate.notFollowingMessage);
  const [recheckButtonLabel, setRecheckButtonLabel] = useState(initialDefinition.followGate.recheckButtonLabel);
  const [followGateRequired, setFollowGateRequired] = useState(initialDefinition.followGate.required);
  const [openingVariants, setOpeningVariants] = useState((initialDefinition.openingMessage.textVariants ?? []).join("\n"));
  const [deliveryVariants, setDeliveryVariants] = useState((initialDefinition.delivery.textVariants ?? []).join("\n"));
  const [scheduleStart, setScheduleStart] = useState(isoToLocalInput(initialDefinition.schedule?.startsAt));
  const [scheduleEnd, setScheduleEnd] = useState(isoToLocalInput(initialDefinition.schedule?.endsAt));
  const [campaignDailyLimit, setCampaignDailyLimit] = useState(initialDefinition.dailySendLimit ? String(initialDefinition.dailySendLimit) : "");
  const [priority, setPriority] = useState(String(initialPriority));
  const [deliveryText, setDeliveryText] = useState(initialDefinition.delivery.text);
  const [deliveryUrl, setDeliveryUrl] = useState(initialDefinition.delivery.url);
  const [deliveryButtonLabel, setDeliveryButtonLabel] = useState(initialDefinition.delivery.buttonLabel ?? "");
  const [status, setStatus] = useState(initialStatus);
  const choices = saveChoices(status);
  const [pendingIntent, setPendingIntent] = useState<SaveIntent | null>(null);
  const [savedIntent, setSavedIntent] = useState<SaveIntent | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const errors = useStepErrors(rootRef);
  const { error, fieldError } = errors;
  const [activeStep, setActiveStep] = useState(0);
  const [highestUnlockedStep, setHighestUnlockedStep] = useState(automationId ? WIZARD_STEPS.length - 1 : 0);
  const [previewView, setPreviewView] = useState<PreviewView>("post");
  const [mobilePreviewOpen, setMobilePreviewOpen] = useState(false);
  const previewRef = useRef<HTMLElement>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);
  useFocusTrap(previewRef, {
    active: mobilePreviewOpen,
    onEscape: () => setMobilePreviewOpen(false),
    initialFocusRef: previewCloseRef,
  });
  // Its button is only there where the preview covers the page.
  useBackToClose(mobilePreviewOpen, () => setMobilePreviewOpen(false));
  const { connections, loaded: connectionsLoaded, failed: connectionsFailed, retry: retryConnections } = useInstagramConnections();
  const selectedInstagramAccountId = instagramAccountId || defaultInstagramAccountId(connections);
  const connection = connections.find((item) => item.igUserId === selectedInstagramAccountId) ?? null;
  const accountGone = connectionsLoaded && Boolean(instagramAccountId) && !connection;
  const [mediaIndex, setMediaIndex] = useState<Record<string, { thumbnailUrl?: string; isReel?: boolean }>>({});
  const onMediaIndexChange = useCallback(
    (index: Record<string, { thumbnailUrl?: string; isReel?: boolean }>) => setMediaIndex(index),
    [],
  );

  // Same rules for picked posts as in the classic builder.
  function changeAccount(next: string) {
    const there = otherAccounts[next] ?? { mediaIds: [], mediaSnapshots: [] };
    setOtherAccounts({ ...otherAccounts, [selectedInstagramAccountId]: { mediaIds, mediaSnapshots } });
    setPostsNotice(there.mediaIds.length > 0 ? "" : leftBehind(mediaIds, connection, connections.find((item) => item.igUserId === next)));
    setMediaIds(there.mediaIds);
    setMediaSnapshots(there.mediaSnapshots);
    setInstagramAccountId(next);
    errors.clear();
  }

  function takeOutPosts({ message, mediaIds: refused }: PostsRefusedError) {
    setMediaIds((current) => current.filter((id) => !refused.includes(id)));
    setMediaSnapshots((current) => current.filter(({ id }) => !refused.includes(id)));
    openIssue(0, { field: "media", message });
  }

  function updateReply(index: number, value: string) {
    setPublicReplies((current) => current.map((reply, replyIndex) => (replyIndex === index ? value : reply)));
  }

  function addReply() {
    setPublicReplies((current) => (current.length >= MAX_PUBLIC_REPLIES ? current : [...current, ""]));
  }

  function removeReply(index: number) {
    setPublicReplies((current) => current.filter((_, replyIndex) => replyIndex !== index));
  }

  function buildDefinition(): FlowDefinitionV2 {
    const schedule: FlowDefinitionV2["schedule"] = {};
    const startsAt = localInputToIso(scheduleStart);
    const endsAt = localInputToIso(scheduleEnd);
    if (startsAt) schedule.startsAt = startsAt;
    if (endsAt) schedule.endsAt = endsAt;
    const parsedLimit = Number.parseInt(campaignDailyLimit, 10);
    const splitVariants = (value: string) =>
      value.split("\n").map((variant) => variant.trim()).filter(Boolean);

    return {
      version: 2,
      trigger: {
        type: "comment",
        source,
        mediaIds: source === "specific_media" ? mediaIds : [],
        mediaSnapshots: source === "specific_media" ? mediaSnapshots : [],
        match,
        keywords: match === "keyword" ? parseKeywords(keywords) : [],
        ...(oncePerPerson ? {} : { replyOncePerUser: false }),
      },
      publicReplies: publicReplies.map((reply) => reply.trim()).filter(Boolean),
      openingMessage: {
        text: openingText.trim(),
        ...(splitVariants(openingVariants).length > 0 ? { textVariants: splitVariants(openingVariants) } : {}),
        optInButtonLabel: optInButtonLabel.trim(),
      },
      followGate: {
        required: followGateRequired,
        notFollowingMessage: followGateRequired ? notFollowingMessage.trim() : "",
        recheckButtonLabel: followGateRequired ? recheckButtonLabel.trim() : "",
      },
      delivery: {
        text: deliveryText.trim(),
        ...(splitVariants(deliveryVariants).length > 0 ? { textVariants: splitVariants(deliveryVariants) } : {}),
        url: deliveryUrl.trim(),
        ...(deliveryButtonLabel.trim() ? { buttonLabel: deliveryButtonLabel.trim() } : {}),
      },
      ...(Number.isFinite(parsedLimit) && parsedLimit > 0 ? { dailySendLimit: parsedLimit } : {}),
      ...(startsAt || endsAt ? { schedule } : {}),
    };
  }

  function validateStep(step: number): StepIssue | null {
    // Checked in the order the fields appear: the posts, then the name below them.
    if (step === 0) {
      if (source === "specific_media" && mediaIds.length === 0) return { field: "media", message: "Select at least one post or Reel to watch." };
      if (!name.trim()) return { field: "name", message: "Give this automation a name first." };
    }
    if (step === 1) {
      if (match === "keyword" && parseKeywords(keywords).length === 0) return { field: "keywords", message: "Add at least one keyword." };
      // A public reply is optional (the schema accepts none): replying under
      // every comment is the riskiest thing an account can automate, so a
      // private-only campaign must be savable without one.
      if (publicReplies.map((reply) => reply.trim()).filter(Boolean).length > MAX_PUBLIC_REPLIES) {
        return { field: "replies", message: `Use up to ${MAX_PUBLIC_REPLIES} replies.` };
      }
    }
    if (step === 2) {
      if (!openingText.trim()) return { field: "opening", message: "Write the first message." };
      if (!optInButtonLabel.trim()) return { field: "optIn", message: "Add the text for the button they tap." };
      if (optInButtonLabel.trim().length > QUICK_REPLY_LABEL_MAX_LENGTH) return { field: "optIn", message: "Button text must be 20 characters or fewer." };
      if (recheckButtonLabel.trim().length > QUICK_REPLY_LABEL_MAX_LENGTH) return { field: "recheck", message: "Button text must be 20 characters or fewer." };
      if (followGateRequired && !notFollowingMessage.trim()) return { field: "notFollowing", message: "Write the message for people who don’t follow you yet, or turn off the follower check." };
      if (followGateRequired && !recheckButtonLabel.trim()) return { field: "recheck", message: "Add the text for the button they tap after following." };
      if (openingVariants.split("\n").filter((variant) => variant.trim()).length > 5) return { field: "openingVariants", message: "Use up to 5 other versions of the first message." };
      const tooLong = lengthIssues(buildDefinition()).find((issue) => !issue.field.startsWith("delivery"));
      if (tooLong) return tooLong;
    }
    if (step === 3) {
      if (!deliveryText.trim()) return { field: "deliveryText", message: "Write the message to send with the link." };
      if (!deliveryUrl.trim()) return { field: "deliveryUrl", message: "Add the link to send." };
      if (deliveryVariants.split("\n").filter((variant) => variant.trim()).length > 5) return { field: "deliveryVariants", message: "Use up to 5 other versions of this message." };
      try {
        const url = new URL(deliveryUrl.trim());
        if (url.protocol !== "https:" && !isLocalDeliveryUrl(url)) return { field: "deliveryUrl", message: "The link must start with https://" };
      } catch {
        return { field: "deliveryUrl", message: "Enter a full link, starting with https://" };
      }
      const tooLong = lengthIssues(buildDefinition()).find((issue) => issue.field.startsWith("delivery"));
      if (tooLong) return tooLong;
    }
    if (step === 4) {
      return limitsIssue(rootRef.current, { dailyLimit: campaignDailyLimit, scheduleStart, scheduleEnd, priority });
    }
    return null;
  }

  /** Everything a save persists, for unsaved-changes tracking. Media is
   * compared by id: the picker hydrates snapshots after mount, which is not
   * an edit. */
  function dirtySnapshot(): string {
    const definition = buildDefinition();
    return JSON.stringify({
      name,
      instagramAccountId,
      priority,
      definition: { ...definition, trigger: { ...definition.trigger, mediaSnapshots: [] } },
    });
  }
  const [savedSnapshot, setSavedSnapshot] = useState(dirtySnapshot);
  const snapshotNow = dirtySnapshot();
  const newestSnapshot = useNewest(snapshotNow);
  const dirty = snapshotNow !== savedSnapshot;
  useUnsavedChangesGuard(dirty, UNSAVED_AUTOMATION_MESSAGE);
  useStepHistory(activeStep, goToStep, savedAutomationId);

  /** Switches a live automation off and leaves what is being edited alone. */
  async function turnOff() {
    if (!savedAutomationId) return;
    setPendingIntent("off");
    try {
      const { data } = await sendAutomation(`/api/automations/${savedAutomationId}`, "PATCH", JSON.stringify({ status: "PAUSED" }));
      setStatus((current) => savedStatus(data, "off", current));
      setSavedIntent("off");
      if (data.id) onSaved?.(data as AutomationRecord, "off");
    } catch (caught) {
      errors.fail(toReadableApiError(caught instanceof Error ? caught.message : caught, "Could not turn this automation off"));
    } finally {
      setPendingIntent(null);
    }
  }

  async function save(intent: SaveIntent) {
    errors.clear();
    setSavedIntent(null);
    if (intent === "off") return turnOff();
    if (accountGone) return openIssue(0, chooseAccountFirst(connections));
    if (openFirstIssue(0, WIZARD_STEPS.length)) return;
    setPendingIntent(intent);
    try {
      const parsedPriority = Number.parseInt(priority, 10);
      const snapshot = dirtySnapshot();
      const saved = await writeAutomation(
        savedAutomationId,
        status,
        () => (createKeyRef.current ??= newCreateKey()),
        {
          provider: "INSTAGRAM",
          name,
          ...statusToSave(intent),
          definition: buildDefinition(),
          priority: Number.isFinite(parsedPriority) ? parsedPriority : 0,
          instagramAccountId: await accountToSave(selectedInstagramAccountId),
        },
        (id) => {
          adoptEditUrl(id);
          setSavedAutomationId(id);
          // The server holds an earlier try's content until the PATCH lands:
          // matches no snapshot, so the builder reads unsaved until then.
          setSavedSnapshot(SERVER_HOLDS_EARLIER_TRY);
        },
      );
      if (saved.id) {
        if (!savedAutomationId) adoptEditUrl(saved.id);
        setSavedAutomationId(saved.id);
      }
      setSavedSnapshot(snapshot);
      setStatus((current) => savedStatus(saved, intent, current));
      setSavedIntent(intent);
      // Once it is on, the page around opens the automation; not over what somebody wrote meanwhile.
      if (saved.id) onSaved?.(saved as AutomationRecord, intent === "activate" && newestSnapshot.current !== snapshot ? "keep" : intent);
    } catch (caught) {
      if (caught instanceof PostsRefusedError) takeOutPosts(caught);
      else if (caught instanceof StatusChangedError) {
        // The buttons and the page around follow what it does now; what was typed stays.
        setStatus(caught.automation.status);
        onSaved?.(caught.automation, "keep");
        errors.fail(caught.message);
      } else errors.fail(toReadableApiError(caught instanceof Error ? caught.message : caught, "Could not save this automation"));
    } finally {
      setPendingIntent(null);
    }
  }

  const keywordList = parseKeywords(keywords);
  const nonEmptyReplies = publicReplies.map((reply) => reply.trim()).filter(Boolean);
  // The chosen posts are kept while another source is tried, but only count for their own.
  const previewPost = source === "specific_media" ? mediaSnapshots[0] : undefined;
  // Another account means another "next post", so the server lets the old one go.
  const keepsPost = attachedToPost && (!initialInstagramAccountId || selectedInstagramAccountId === initialInstagramAccountId);
  const sourceSummary =
    source === "specific_media"
      ? mediaIds.length > 0
        ? `${mediaIds.length} selected post${mediaIds.length === 1 ? "" : "s"}`
        : "no post selected yet"
      : source === "all_media"
        ? "all of your posts"
        : keepsPost ? "the post it’s on now" : "the next post you publish";

  function openIssue(step: number, issue: StepIssue) {
    setHighestUnlockedStep((current) => Math.max(current, step));
    setActiveStep(step);
    setPreviewView(STEP_PREVIEW_VIEW[step]);
    errors.showIssue(issue, true);
  }

  function openFirstIssue(from: number, to: number): boolean {
    for (let i = from; i < to; i++) {
      const issue = validateStep(i);
      if (!issue) continue;
      openIssue(i, issue);
      return true;
    }
    return false;
  }

  // Same rule as the classic builder: every step is reachable, and a jump
  // ahead stops at the first unfinished step with its problem shown inline.
  function goToStep(next: number) {
    const clamped = Math.max(0, Math.min(WIZARD_STEPS.length - 1, next));
    if (clamped > activeStep) {
      if (openFirstIssue(activeStep, clamped)) return;
      setHighestUnlockedStep((current) => Math.max(current, clamped));
    }
    errors.clear();
    setActiveStep(clamped);
    setPreviewView(STEP_PREVIEW_VIEW[clamped]);
  }

  function goToNextStep() {
    const issue = validateStep(activeStep);
    if (issue) {
      errors.showIssue(issue, true);
      return;
    }
    const next = Math.min(WIZARD_STEPS.length - 1, activeStep + 1);
    errors.clear();
    setHighestUnlockedStep((current) => Math.max(current, next));
    setActiveStep(next);
    setPreviewView(STEP_PREVIEW_VIEW[next]);
  }

  const previewVars = previewVariables({
    handle: PREVIEW_HANDLE,
    keyword: match === "keyword" ? keywordList[0] : undefined,
    hasPost: true,
  });
  const optInButton = renderTemplate(optInButtonLabel.trim(), previewVars) || "Get it";
  const dmMessages: DmBubble[] = [];
  if (openingText.trim()) {
    dmMessages.push({
      id: "opening",
      from: "bot",
      text: renderTemplate(openingText, previewVars),
      limit: "withButton",
      actions: [optInButton],
    });
    dmMessages.push({ id: "opt-in", from: "tap", button: optInButton });
  }
  if (followGateRequired && notFollowingMessage.trim()) {
    dmMessages.push({
      id: "not-following",
      from: "bot",
      text: renderTemplate(notFollowingMessage, previewVars),
      limit: "withButton",
      actions: ["Visit Profile", renderTemplate(recheckButtonLabel.trim(), previewVars) || "I followed"],
    });
  }
  if (deliveryText.trim()) {
    dmMessages.push({
      id: "delivery",
      from: "bot",
      text: renderTemplate(deliveryText, previewVars),
      limit: "withButton",
      ...(deliveryButtonLabel.trim() ? { actions: [renderTemplate(deliveryButtonLabel.trim(), previewVars)] } : {}),
    });
  }

  const notice = error && !errors.errorField
    ? <ActionNotice tone="error" message={error} onDismiss={errors.clear} />
    : !error && savedIntent
      ? (
        <ActionNotice
          tone="success"
          message={savedMessage(savedIntent, status, dirty)}
          onDismiss={() => setSavedIntent(null)}
        />
      )
      : null;

  return (
    <div ref={rootRef} className="builder-layout">
      <div className="builder-main">
        <BuilderHeader
          embedded={embedded}
          title={savedAutomationId
            ? "Edit comment reply"
            : followGateRequired ? "Send a link after someone follows you" : "Send a link when someone comments"}
          description={templateLede(
            followGateRequired
              ? "Reply to a comment, check they follow you, then send your link in a DM."
              : "Reply privately with a button, then send your link after they tap it.",
            templateTitle,
          )}
          stepper={<BuilderStepper steps={WIZARD_STEPS.map((label) => ({ label }))} active={activeStep} unlocked={highestUnlockedStep} onSelect={goToStep} />}
        />

        <WizardStep
          hidden={activeStep !== 0}
          title="Which posts should it watch?"
          description="Linkar watches the comments on these posts."
        >
          <InstagramAccountField accounts={connections} accountId={selectedInstagramAccountId} gone={accountGone} onChange={changeAccount} />
          <FieldError message={fieldError("target")} />
          {connectionsFailed && <AccountsFailed what="Instagram accounts" onRetry={retryConnections} />}
          <ChoiceCards
            legend="Posts to watch"
            name="campaign-source"
            value={source}
            onChange={setSource}
            options={[
              { value: "specific_media", label: "Posts I choose", description: "Pick posts or Reels below" },
              { value: "all_media", label: "All my posts", description: "Every post, old and new" },
              { value: "next_media", label: "My next post", description: "Whatever you publish next" },
            ]}
          />
          {source === "next_media" && keepsPost && (
            <p className="builder-note">It’s already on the post you published after turning it on, and saving keeps it there. To move on to a newer post, use “Wait for my next post” on its Overview.</p>
          )}
          {source === "specific_media" && (
            <div className="builder-field">
              <MediaPicker
                accountId={selectedInstagramAccountId || (connectionsLoaded || connectionsFailed ? "" : null)}
                selectedIds={mediaIds}
                initialSnapshots={mediaSnapshots}
                onIndexChange={onMediaIndexChange}
                onChange={(ids, snapshots) => {
                  setMediaIds(ids);
                  setMediaSnapshots(snapshots);
                  setPostsNotice("");
                  if (errors.errorField === "media") errors.clear();
                }}
              />
              {fieldError("media") ? <FieldError message={fieldError("media")} /> : <PostsNotice text={postsNotice} />}
            </div>
          )}
          <StepGroup title="Name it">
            <Field label="Automation name" hint="Only you see this. It helps you find it later." error={fieldError("name")}>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Reel giveaway link"
                maxLength={120}
              />
            </Field>
          </StepGroup>
        </WizardStep>

        <WizardStep
          hidden={activeStep !== 1}
          title="Which comments should it answer?"
          description="Choose the words that start it. A reply under their comment is optional."
        >
          <Field label="Which comments count?">
            <select value={match} onChange={(event) => setMatch(event.target.value as "keyword" | "any")}>
              <option value="keyword">Only ones with certain words</option>
              <option value="any">Every comment</option>
            </select>
          </Field>
          {match === "keyword" && (
            <KeywordInput
              label="Words to look for"
              value={keywords}
              onChange={setKeywords}
              placeholder="link, guide, price"
              hint="Press Enter after each word. Capital letters don’t matter."
              error={fieldError("keywords")}
            />
          )}

          <StepGroup
            title="What should it reply in the comments?"
            description="Optional. Everyone can see this reply, so keep it short and tell them to check their DMs. Leave it empty to reply only in their DMs."
          >
            {publicReplies.map((reply, index) => (
              <div className="reply-version" key={index}>
                <Field label={`Reply ${index + 1}`}>
                  <textarea
                    value={reply}
                    onChange={(event) => updateReply(index, event.target.value)}
                    rows={2}
                    maxLength={1_000}
                    placeholder={index === 0 ? "Sent! Check your DMs ✨" : "Another way to say it"}
                  />
                </Field>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Remove reply ${index + 1}`}
                  onClick={() => removeReply(index)}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
            <FieldError message={fieldError("replies")} />
            <ReplyVarietyHint replies={publicReplies} />
            <div className="builder-add-row">
              <button
                type="button"
                className="button button-secondary"
                onClick={addReply}
                disabled={publicReplies.length >= MAX_PUBLIC_REPLIES}
              >
                <Plus size={16} /> Add another version
              </button>
              <p>Up to five. Linkar takes turns so the same reply doesn’t repeat.</p>
            </div>
          </StepGroup>
        </WizardStep>

        <WizardStep
          hidden={activeStep !== 2}
          title="What should the first DM say?"
          description="Instagram only lets you send a link after they tap a button, so this message asks them to."
        >
          <Field label="First message" error={fieldError("opening")} limit="withButton">
            <textarea
              value={openingText}
              onChange={(event) => setOpeningText(event.target.value)}
              rows={3}
              maxLength={1_000}
              placeholder="Hey! Tap below and I’ll send you the link 👇"
            />
          </Field>
          <Field
            label="Button they tap"
            className="is-short"
            hint={`${optInButtonLabel.length} of ${QUICK_REPLY_LABEL_MAX_LENGTH} characters`}
            error={fieldError("optIn")}
          >
            <input
              value={optInButtonLabel}
              onChange={(event) => setOptInButtonLabel(event.target.value)}
              maxLength={QUICK_REPLY_LABEL_MAX_LENGTH}
              placeholder="Get it"
            />
          </Field>
          <Disclosure summary="Other ways to say the first message" initiallyOpen={Boolean(openingVariants.trim())} hasError={fieldError("openingVariants") !== null}>
            <Field
              label="Other versions of the first message"
              optional
              hint="One per line. Each person gets one at random; the button stays the same."
              error={fieldError("openingVariants")}
            >
              <textarea
                value={openingVariants}
                onChange={(event) => setOpeningVariants(event.target.value)}
                rows={3}
              />
            </Field>
          </Disclosure>

          <StepGroup title="Only send the link to followers?">
            <ToggleRow
              role="switch"
              label="Check whether they follow you"
              hint={followGateRequired
                ? "On. People who don’t follow you yet are asked to follow first."
                : "Off. The link goes out as soon as they tap the button."}
              checked={followGateRequired}
              onChange={setFollowGateRequired}
            />
            {followGateRequired && (
              <FollowGateFields
                notFollowingMessage={notFollowingMessage}
                onNotFollowingMessageChange={setNotFollowingMessage}
                recheckButtonLabel={recheckButtonLabel}
                onRecheckButtonLabelChange={setRecheckButtonLabel}
                notFollowingError={fieldError("notFollowing")}
                recheckError={fieldError("recheck")}
              />
            )}
          </StepGroup>
        </WizardStep>

        <WizardStep
          hidden={activeStep !== 3}
          title="What link should it send?"
          description={followGateRequired ? "Sent once they tap the button and follow you." : "Sent as soon as they tap the button."}
        >
          <Field label="Message to send with the link" error={fieldError("deliveryText")} limit="withButton">
            <textarea
              value={deliveryText}
              onChange={(event) => setDeliveryText(event.target.value)}
              rows={2}
              maxLength={1_000}
              placeholder="Here’s your link! Enjoy 🎉"
            />
          </Field>
          <div className="builder-field-row">
            <Field label="Link to send" hint="Must start with https://" error={fieldError("deliveryUrl")}>
              <input
                value={deliveryUrl}
                onChange={(event) => setDeliveryUrl(event.target.value)}
                placeholder="https://your-site.com/prize"
                inputMode="url"
              />
            </Field>
            <Field label="Link button text" optional className="is-short" error={fieldError("deliveryButton")} limit="button">
              <input
                value={deliveryButtonLabel}
                onChange={(event) => setDeliveryButtonLabel(event.target.value)}
                maxLength={80}
                placeholder="Open link"
              />
            </Field>
          </div>
          {looksLikeTwoLinksPastedTogether(deliveryUrl) && (
            <p className="builder-callout is-warning" role="status">
              <AlertTriangle size={16} aria-hidden />
              <span>This looks like two links pasted together. Double-check it before saving.</span>
            </p>
          )}
          <Disclosure summary="Other ways to say this message" initiallyOpen={Boolean(deliveryVariants.trim())} hasError={fieldError("deliveryVariants") !== null}>
            <Field
              label="Other versions of the link message"
              optional
              hint="One per line. Each person gets one at random."
              error={fieldError("deliveryVariants")}
            >
              <textarea
                value={deliveryVariants}
                onChange={(event) => setDeliveryVariants(event.target.value)}
                rows={3}
              />
            </Field>
          </Disclosure>
        </WizardStep>

        <WizardStep
          hidden={activeStep !== 4}
          title="Any limits on when or how often?"
          optional
          description="Most automations don’t need these. Leave them empty to run all the time."
        >
          <ReplyOncePerPersonToggle role="switch" checked={oncePerPerson} onChange={setOncePerPerson} />
          <Field label="Daily limit" optional className="is-short" hint="The most people it replies to in a day. After that it pauses until tomorrow." error={fieldError("dailyLimit")}>
            <input
              type="number"
              name={DAILY_LIMIT_FIELD}
              min={1}
              max={1000}
              value={campaignDailyLimit}
              onChange={(event) => setCampaignDailyLimit(event.target.value)}
              placeholder="No limit"
            />
          </Field>
          <div className="builder-field-row">
            <Field label="Run from" optional>
              <input
                type="datetime-local"
                value={scheduleStart}
                onChange={(event) => setScheduleStart(event.target.value)}
              />
            </Field>
            <Field label="Run until" optional>
              <input
                type="datetime-local"
                value={scheduleEnd}
                onChange={(event) => setScheduleEnd(event.target.value)}
              />
            </Field>
          </div>
          <p className="builder-note">Comments outside these dates are ignored. Handy for launches and limited drops.</p>
          <FieldError message={fieldError("schedule")} />
          <Disclosure summary="If another automation also matches" initiallyOpen={priority.trim() !== "" && priority.trim() !== "0"} hasError={fieldError("priority") !== null}>
            <AutomationPriorityField value={priority} onChange={setPriority} error={fieldError("priority")} />
          </Disclosure>
        </WizardStep>

        <WizardStep
          hidden={activeStep !== 5}
          title={choices.title}
          description="Here’s what will happen. Go back to any step to change it."
          className="review-step"
        >
          <ReviewStory title={<>“{name.trim() || "Untitled"}” on {channelPhrase("INSTAGRAM", connection?.username)}</>}>
            <ReviewBeat icon={<Film size={17} />}>
              <p>Linkar watches {sourceSummary}.</p>
            </ReviewBeat>
            <ReviewBeat icon={<MessageCircle size={17} />}>
              <p>
                When {match === "keyword" ? (keywordList.length ? `someone comments ${quotedList(keywordList)}` : "someone comments a chosen word") : "anyone comments"},
                {nonEmptyReplies.length
                  ? ` it replies under their comment${nonEmptyReplies.length > 1 ? `, taking turns between ${nonEmptyReplies.length} versions like` : ""}:`
                  : " it doesn’t reply in the comments."}
              </p>
              {nonEmptyReplies[0] ? <div className="review-quotes"><ReviewQuote text={nonEmptyReplies[0]} /></div> : null}
            </ReviewBeat>
            <ReviewBeat icon={<Send size={17} />}>
              <p>Then it sends them a DM with a button to tap:</p>
              <div className="review-quotes"><ReviewQuote text={openingText.trim() || "(no first message yet)"} button={optInButtonLabel.trim() || undefined} /></div>
            </ReviewBeat>
            <ReviewBeat icon={<UserCheck size={17} />}>
              {followGateRequired ? (
                <>
                  <p>If they don’t follow you yet, it asks them to follow first:</p>
                  <div className="review-quotes"><ReviewQuote text={notFollowingMessage.trim() || "(no message yet)"} button={recheckButtonLabel.trim() || "add a label"} /></div>
                </>
              ) : (
                <p>It doesn’t check whether they follow you, so the link goes out after they tap.</p>
              )}
            </ReviewBeat>
            <ReviewBeat icon={<Link2 size={17} />}>
              <p>{followGateRequired ? "Once they follow you, it sends your link:" : "Then it sends your link:"}</p>
              <div className="review-quotes">
                <ReviewQuote
                  text={deliveryText.trim() || "(no message yet)"}
                  link={deliveryUrl ? <a href={deliveryUrl} target="_blank" rel="noreferrer" className="text-link">{deliveryUrl}</a> : "No link yet"}
                  button={deliveryButtonLabel.trim() || undefined}
                />
              </div>
            </ReviewBeat>
            <ReviewBeat icon={<CalendarClock size={17} />}>
              {limitsSentences({ dailyLimit: campaignDailyLimit, scheduleStart, scheduleEnd, priority, oncePerPerson })
                .map((sentence) => <p key={sentence}>{sentence}</p>)}
            </ReviewBeat>
          </ReviewStory>
          <p className="builder-note">{choices.note}</p>
        </WizardStep>

        <BuilderFooter
          notice={notice}
          status={<SaveState dirty={dirty} saved={Boolean(savedAutomationId)} />}
          isFirst={activeStep === 0}
          isLast={activeStep === WIZARD_STEPS.length - 1}
          pendingIntent={pendingIntent}
          choices={choices}
          onBack={() => goToStep(activeStep - 1)}
          onNext={goToNextStep}
          onSave={(intent) => void save(intent)}
          onPreview={() => { errors.clear(); setMobilePreviewOpen(true); }}
          previewOpen={mobilePreviewOpen}
        />
      </div>

      <PreviewPanel
        open={mobilePreviewOpen}
        onClose={() => setMobilePreviewOpen(false)}
        panelRef={previewRef}
        closeRef={previewCloseRef}
        hint="Updates as you type. Nothing is sent."
      >
        <InstagramPreview
          view={previewView}
          onViewChange={setPreviewView}
          username={connection?.username ?? "yourbrand"}
          avatarUrl={connection?.avatarUrl}
          postCaption={previewPost?.caption}
          postImageUrl={previewPost ? mediaIndex[previewPost.id]?.thumbnailUrl : undefined}
          postIsReel={previewPost?.mediaProductType === "REELS"}
          commenter={PREVIEW_HANDLE}
          triggerComment={match === "keyword" ? (keywordList[0] ? `“${keywordList[0]}”` : undefined) : "any comment"}
          commentReply={nonEmptyReplies[0] ? renderTemplate(nonEmptyReplies[0], previewVars) : undefined}
          messages={dmMessages}
        />
      </PreviewPanel>
    </div>
  );
}

export function AutomationBuilder({
  automationId,
  templateTitle,
  initialName,
  initialDefinition,
  initialInstagramAccountId,
  initialFacebookPageId,
  initialMediaIds,
  initialPriority,
  initialStatus,
  embedded,
  attachedToPost,
  onSaved,
  variant,
}: AutomationBuilderProps & { variant?: "campaign" | "classic" }) {
  if (initialDefinition?.version === 1) {
    return (
      <AutomationBuilderV1
        automationId={automationId}
        templateTitle={templateTitle}
        initialName={initialName}
        initialDefinition={initialDefinition}
        initialInstagramAccountId={initialInstagramAccountId}
        initialFacebookPageId={initialFacebookPageId}
        initialMediaIds={initialMediaIds}
        initialPriority={initialPriority}
        initialStatus={initialStatus}
        embedded={embedded}
        onSaved={onSaved}
      />
    );
  }
  if (!initialDefinition && variant === "classic") {
    return (
      <AutomationBuilderV1
        automationId={automationId}
        templateTitle={templateTitle}
        initialName={initialName}
        initialInstagramAccountId={initialInstagramAccountId}
        initialFacebookPageId={initialFacebookPageId}
        initialMediaIds={initialMediaIds}
        initialPriority={initialPriority}
        initialStatus={initialStatus}
        embedded={embedded}
        onSaved={onSaved}
      />
    );
  }
  return (
    <AutomationBuilderV2
      automationId={automationId}
      templateTitle={templateTitle}
      initialName={initialName}
      initialDefinition={initialDefinition as FlowDefinitionV2 | undefined}
      initialInstagramAccountId={initialInstagramAccountId}
      initialMediaIds={initialMediaIds}
      initialPriority={initialPriority}
      initialStatus={initialStatus}
      embedded={embedded}
      attachedToPost={attachedToPost}
      onSaved={onSaved}
    />
  );
}
