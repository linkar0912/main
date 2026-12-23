import { evaluateFlow, NO_MATCH_REASON } from "./engine";
import type { EmailCaptureField, EvaluationContext, ExecutionAction, FlowEmailCapture, NormalizedEvent } from "./types";
import type { EventStoredListener } from "./event-job";
import { unsealSecret } from "../security/secrets";
import type {
  AutomationContactRecord,
  AutomationParticipantRecord,
  AutomationRecord,
  AutomationRepository,
  ExecutionRecord,
  InstagramConnectionRecord,
  OutboundDeliveryRecord,
  RecordExecutionInput,
  WorkspaceStatus,
} from "../repository";
import { inTurnOrder, isDefaultReplyFlow, isWelcomeFlow, replyId } from "./turn-order";
import { cutText } from "./cut-text";
import { waitForClaim } from "./held-claim";
import { MetaApiError } from "../meta/client";
import type { MetaConnection, MetaMessage } from "../meta/types";
import { notifyManagersTogether } from "../notifications";
import type { OutboundEmail } from "../mailer";
import { logger } from "../logger";
import { enqueueLeadDelivery, enqueueFlowFollowUps, type FlowFollowUpJob, type LeadDeliveryJob } from "../queue";
import {
  releaseDailySendSlots,
  reserveDailySendSlots,
  renderTemplate,
  type SendLimitReservation,
} from "./send-limits";
import { checkSendRateLimit } from "./send-rate-limiter";
import { isOptIn, liftOwnOptOut, processOptIn } from "./opt-in";
import { findSendDeferral, SendDeferredError } from "./send-deferral";
import {
  isForCampaign,
  processCampaignEvent,
  processExistingCampaignParticipant,
  processPendingCampaignInteraction,
  tappedParticipantId,
  type CampaignRunnerClient,
  type CampaignRunnerOptions,
  type CampaignRunnerResult,
} from "./campaign-runner";
import {
  deliveryKeys,
  executeOutboundDelivery,
  prefetchDeliveryEntitlements,
  type DeliveryExecutionResult,
} from "./outbound-delivery";
import { processLeadDelivery } from "./lead-delivery";
import { contactAutomationsPaused } from "./manual-reply";
import { extractNumber, extractPhoneNumber } from "./form-answers";
import { leadFormKeys } from "./lead-form-keys";
import { isOnlyAKeyword, mentionsAnyPhrase } from "./match";
import { inboundEvent } from "./incoming-event";
import { recordNotice } from "./sent-notice";
import { underlyingRepository, type DeliveryTimingObserver } from "./delivery-timing";

export type AutomationRunnerClient = CampaignRunnerClient;

export type RunnerOptions = CampaignRunnerOptions & {
  campaignsEnabled?: boolean;
  /** When the webhook reached Linkar (epoch ms); recorded on the activity row. */
  receivedAt?: number;
  onEventStored?: EventStoredListener;
};

export type RunnerResult = {
  matched: number;
  sent: number;
  skipped: number;
  failed: number;
};

export class RetryableAutomationError extends Error {
  readonly retryable = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RetryableAutomationError";
  }
}

export function isRetryableAutomationError(error: unknown): error is RetryableAutomationError {
  return error instanceof RetryableAutomationError;
}

function retryableAutomationError(error: unknown): RetryableAutomationError {
  if (isRetryableAutomationError(error)) return error;
  return new RetryableAutomationError(
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

function metaConnection(connection: InstagramConnectionRecord, tokenEncryptionKey: string): MetaConnection {
  return {
    igUserId: connection.igUserId,
    accessToken: unsealSecret(connection.accessTokenEncrypted, tokenEncryptionKey),
  };
}

async function sendAction(
  client: AutomationRunnerClient,
  connection: MetaConnection,
  action: ExecutionAction,
): Promise<string | undefined> {
  if (action.type === "private_reply") {
    return (await client.sendPrivateReply(connection, action.commentId, action.text)).message_id;
  }

  if (action.type === "quick_replies") {
    return sendQuickRepliesAction(client, connection, action);
  }

  const message: MetaMessage =
    action.type === "send_text"
      ? { type: "text", text: action.text }
      : action.type === "send_link"
        ? { type: "link", text: action.text, url: action.url }
        : action.type === "send_image"
          ? { type: "image", imageUrl: action.imageUrl }
          : { type: "button", text: action.text, buttonLabel: action.buttonLabel, url: action.url };

  return (await client.sendDirectMessage(connection, action.recipientId, message)).message_id;
}

/** Sends one DM carrying tappable quick-reply chips (up to four). */
async function sendQuickRepliesAction(
  client: AutomationRunnerClient,
  connection: MetaConnection,
  action: Extract<ExecutionAction, { type: "quick_replies" }>,
): Promise<string | undefined> {
  if (!client.sendQuickReplies) {
    throw new Error("Meta client does not support quick replies");
  }
  return (await client.sendQuickReplies(connection, action.recipientId, action.text, action.replies)).message_id;
}

/**
 * Personalization variables for one inbound event. {username} comes from the
 * comment webhook when Meta provides it; DM-side events have no handle, so it
 * degrades to "there". {keyword} is only set for keyword triggers that matched,
 * and {media} only when the event carries a post - undefined variables leave
 * their token untouched rather than sending a broken sentence.
 */
function buildTemplateVars(event: NormalizedEvent, matchedKeyword?: string): Record<string, string | undefined> {
  return {
    username: event.senderUsername ?? "there",
    ...(matchedKeyword ? { keyword: matchedKeyword } : {}),
    ...(event.mediaId ? { media: "your post" } : {}),
  };
}

/** Renders personalization tokens across every text field of an outgoing action. */
function personalizeAction(action: ExecutionAction, vars: Record<string, string | undefined>): ExecutionAction {
  switch (action.type) {
    case "private_reply":
    case "send_text":
      return { ...action, text: renderTemplate(action.text, vars) };
    case "send_link":
      return { ...action, text: renderTemplate(action.text, vars) };
    case "send_button":
      return {
        ...action,
        text: renderTemplate(action.text, vars),
        buttonLabel: renderTemplate(action.buttonLabel, vars),
      };
    case "send_image":
      return action;
    case "quick_replies":
      return {
        ...action,
        text: renderTemplate(action.text, vars),
        replies: action.replies.map((reply) => renderTemplate(reply, vars)),
      };
  }
}

const DEFAULT_DELIVERY_CLAIM_LEASE_MS = 30_000;
const DAILY_LIMIT_ERROR = "daily_send_limit_reached";

/**
 * Meta only accepts a private reply within 7 days of the comment it answers
 * (docs: Instagram Platform > Private Replies). Past that the Graph call is
 * rejected outright, so attempting it burns retry budget and adds a failed
 * send against the account for no possible benefit. Webhooks are normally
 * near-real-time, but a drained queue backlog, a long outage, or an admin
 * replay can all surface a comment far older than that.
 */
const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
// Stored as the execution reason, which owners read in Activity.
const PRIVATE_REPLY_EXPIRED_ERROR = "Instagram only allows a private reply within 7 days of the comment";

/** They wrote STOP after the first message of this answer. */
class StoppedMeanwhileError extends Error {}

class DailySendLimitError extends Error {
  constructor() {
    super(DAILY_LIMIT_ERROR);
    this.name = "DailySendLimitError";
  }
}

/** Nothing has gone out yet, so a database that is away for a moment is a reason to try again, not to give up. */
async function beforeSending<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new MetaApiError(error instanceof Error ? error.message : String(error), 503);
  }
}

async function executeActionDelivery(
  repository: AutomationRepository,
  request: {
    deliveryKey: string;
    workspaceId: string;
    automationId: string;
    instagramAccountId: string;
    recipientId?: string;
    kind: "CLASSIC_ACTION" | "EMAIL_CAPTURE";
    action: ExecutionAction;
    claimLeaseMs: number;
    dailySendLimit?: number;
    timingObserver?: DeliveryTimingObserver;
    /** Timestamp of the event that triggered this action; gates private replies. */
    sourceEventTimestamp?: number;
    /** The ledger row, when the caller already started reading it. */
    existingDelivery?: Promise<Settled<OutboundDeliveryRecord | null>>;
  },
  client: AutomationRunnerClient,
  connection: MetaConnection,
): Promise<DeliveryExecutionResult> {
  const existing = await beforeSending(async () => request.existingDelivery
    ? unwrap(await request.existingDelivery)
    : repository.getOutboundDelivery(request.deliveryKey));
  const needsProviderAttempt = !existing
    || existing.state === "PENDING"
    || (existing.state === "FAILED" && existing.retryable);
  let reservation: SendLimitReservation | undefined;
  if (needsProviderAttempt) {
    reservation = await beforeSending(() => reserveDailySendSlots({
      repository,
      automationId: request.automationId,
      workspaceId: request.workspaceId,
      limit: request.dailySendLimit,
      lastReplyAt: async () => request.recipientId
        ? repository.lastClassicReplyAt(request.workspaceId, request.automationId, request.instagramAccountId, request.recipientId)
        : null,
    }, 1));
    if (!reservation.allowed) {
      return { status: "FAILED", retryable: false, error: DAILY_LIMIT_ERROR };
    }
  }

  try {
    // Comments-to-private-reply is the one Meta limit we have confirmed from
    // primary docs (750/hour per Instagram account). Checked here, before the
    // provider call, so a burst never spends its 3 retry attempts against a
    // ceiling we already know it will hit - see send-rate-limiter.ts.
    if (needsProviderAttempt && request.action.type === "private_reply") {
      // Terminal, not retryable: the window only ever gets further past due.
      if (
        request.sourceEventTimestamp !== undefined
        && Date.now() - request.sourceEventTimestamp > PRIVATE_REPLY_WINDOW_MS
      ) {
        await releaseDailySendSlots({ repository, automationId: request.automationId }, reservation!);
        return { status: "FAILED", retryable: false, error: PRIVATE_REPLY_EXPIRED_ERROR };
      }
      const rateLimit = await checkSendRateLimit(connection.igUserId, "private_reply");
      if (!rateLimit.allowed) {
        await releaseDailySendSlots({ repository, automationId: request.automationId }, reservation!);
        reservation = undefined;
        // Deferred until the window resets - the job is parked, not failed,
        // and the 7-day reply window is far longer than one rate window.
        throw new SendDeferredError("Send rate limit reached for this Instagram account", rateLimit.retryAfterMs);
      }
    } else if (needsProviderAttempt) {
      // Non-private-reply actions share the account's DM budget; a known ceiling
      // must not burn retry attempts either.
      const rateLimit = await checkSendRateLimit(connection.igUserId, "direct_message");
      if (!rateLimit.allowed) {
        await releaseDailySendSlots({ repository, automationId: request.automationId }, reservation!);
        reservation = undefined;
        throw new SendDeferredError("Send rate limit reached for this Instagram account", rateLimit.retryAfterMs);
      }
    }

    const result = await executeOutboundDelivery({
      deliveryKey: request.deliveryKey,
      workspaceId: request.workspaceId,
      automationId: request.automationId,
      instagramAccountId: request.instagramAccountId,
      recipientId: request.recipientId,
      kind: request.kind,
      payload: { ...request.action },
      claimLeaseMs: request.claimLeaseMs,
      repository,
      timingObserver: request.timingObserver,
    }, async (payload) => ({
      id: await sendAction(client, connection, payload as ExecutionAction),
    }));
    if (
      reservation
      && (result.status === "FAILED" || result.status === "BUSY"
        || (result.status === "SENT" && result.reused))
    ) {
      await releaseDailySendSlots({ repository, automationId: request.automationId }, reservation);
    }
    return result;
  } catch (error) {
    if (reservation) {
      await releaseDailySendSlots({ repository, automationId: request.automationId }, reservation);
    }
    throw error;
  }
}

function requireSentDelivery(
  result: DeliveryExecutionResult,
  finalAttempt: boolean | undefined,
): string | undefined {
  if (result.status === "SENT") {
    // SENT with no providerMessageId is unusual: the outbound ledger only
    // returns a message id when Meta actually replied with one. Replays of
    // a previously-sent delivery (SENT + reused) may not have a fresh id
    // because the original send happened earlier. Surface this as a warning
    // so an operator can correlate it with the deliverability metrics.
    if (!result.providerMessageId) {
      logger.warn("delivery SENT without a provider message id", {
        reused: result.reused,
      });
    }
    return result.providerMessageId;
  }
  if (result.status === "FAILED" && result.error === DAILY_LIMIT_ERROR) {
    throw new DailySendLimitError();
  }
  if (result.status === "BUSY") {
    throw new MetaApiError("Outbound delivery is already in progress", 503, true);
  }
  if (result.status === "FAILED" && result.retryable && !finalAttempt) {
    throw new MetaApiError(result.error, 503, true);
  }
  throw new Error(result.error);
}


/**
 * Invalid email replies tolerated before the collector stops asking: one prompt plus
 * this many retries keeps the exchange polite without looping forever.
 */
const MAX_EMAIL_CAPTURE_RETRIES = 2;

/** Pragmatic email shape: local@domain.tld, extracted out of freeform DM text. */
export function extractEmailAddress(text: string): string | undefined {
  const match = text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i)?.[0];
  if (!match || !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(match)) return undefined;
  return match.toLowerCase();
}

/** Validates one typed capture-field answer; returns the stored form or undefined when invalid. */
export function validateFieldAnswer(
  answer: string,
  kind: "text" | "email" | "phone" | "number" | undefined,
): string | undefined {
  switch (kind) {
    case "email":
      return extractEmailAddress(answer);
    case "phone":
      return extractPhoneNumber(answer);
    case "number":
      return extractNumber(answer);
    default:
      // Plain-text questions accept anything - even a blank reply is stored
      // rather than bounced, so an accidental Enter never traps the person.
      return answer.trim();
  }
}

/**
 * Opt-out recognition. The WHOLE message must be an opt-out request: "Stop!",
 * " STOP. ", "please stop", "band karo" and "मैसेज मत भेजो" all count, while
 * "where is the bus stop" or "dukaan kab band hoti hai" stay normal messages.
 * Suppression lasts until the person writes START, so every phrase below
 * is a clear request to stop messaging; vague replies such as "no", "cancel",
 * "not interested" or "stop it" are deliberately left out.
 *
 * Matching ignores case, Unicode width, punctuation, apostrophes and spacing,
 * and tolerates polite words on either side ("please", "now", "ji").
 *
 * Emoji only matter for the few short forms people also use as a joke: a bare
 * "stop", "band karo", "mat bhejo" or "roko", "bas karo" with a messages word,
 * "leave me alone", "don't bother me" and "pareshan mat karo". On those, a
 * laughing, winking or tongue face, a heart or kiss, a skull or 😭 (or a text
 * face such as ";)", ":P" or "^_^") means the person is joking, so "stop 😂"
 * and "bas karo bhai 😂" stay normal messages. Every other emoji, including smiles (🙂, 😊, ":)"), thumbs up, ticks,
 * warning signs and annoyed or angry faces (😤, 🙄, 😡, 💢), fits a sincere
 * request. Phrases that can only mean opt-out ("unsubscribe", "stop messaging
 * me", "remove me from your list", "मैसेज मत भेजो") count whatever the emoji.
 *
 * A question mark only cancels forms that really can be questions: "no more
 * messages?" and any Hindi phrase ("band karo?", "mat bhejo?"), since Hindi
 * marks a yes or no question by the "?" alone. English requests such as
 * "Please stop???" or "stop messaging me?!" still count.
 */
const OPT_OUT_MAX_LENGTH = 200;
const APOSTROPHES = /['‘’ʼ`´]/gu;
/** Zero-width joiners and other format characters, plus emoji variation selectors and keycaps. */
const INVISIBLE_CHARACTERS = /[\p{Cf}\u{fe00}-\u{fe0f}\u{20e3}\u{e0100}-\u{e01ef}]/gu;
const NON_WORD_CHARACTERS = /[^\p{L}\p{N}\p{M}]+/gu;
const EMOJI = /\p{Extended_Pictographic}/gu;
/**
 * Emoji that read as a joke on the forms that can be one. Skin tones, variation
 * selectors and joiners are not pictographs, so "❤️" and "🙈🏽" match too.
 */
const PLAYFUL_EMOJI = new Set([
  // Laughing and grinning faces
  "😀", "😃", "😄", "😁", "😆", "😅", "😂", "🤣", "😹", "😸", "🤭",
  // Winking, tongue and teasing faces
  "😉", "😜", "😝", "😛", "🤪", "😋", "😏", "🙃", "🙈",
  // Hearts and kisses
  "😍", "🥰", "😘", "😗", "😙", "😚", "😻", "😽", "💋", "🫶",
  "❤", "♥", "🧡", "💛", "💚", "💙", "💜", "🤎", "🖤", "🤍", "🩷", "🩵", "🩶",
  "💕", "💞", "💓", "💗", "💖", "💘", "💝", "💟", "❣",
  // Skulls ("I'm dead") and loud crying, both mostly used for laughing
  "💀", "☠", "😭",
]);
/**
 * Winking, laughing or tongue text faces such as ";)", ";-)", ":D", ":P" and
 * "^_^". A plain ":)" is a polite smile, like 🙂, so it does not count.
 */
const PLAYFUL_TEXT_FACE = /;['’-]?[)\]}]|[;:=]['’-]?[dDpP3](?![\p{L}\p{N}])|\^_*\^/u;

function hasPlayfulTone(text: string): boolean {
  if (PLAYFUL_TEXT_FACE.test(text)) return true;
  for (const [emoji] of text.matchAll(EMOJI)) {
    if (PLAYFUL_EMOJI.has(emoji)) return true;
  }
  return false;
}

function normalizeOptOutText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(INVISIBLE_CHARACTERS, "")
    .replace(APOSTROPHES, "")
    .replace(NON_WORD_CHARACTERS, " ")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One required word slot: any of the options. */
function anyOf(options: readonly string[]): string {
  return `(?:${options.map((option) => escapeRegExp(normalizeOptOutText(option))).join("|")})`;
}

/** One optional word slot, consuming its trailing space when present. */
function maybe(options: readonly string[]): string {
  return `(?:${anyOf(options)} )?`;
}

type OptOutPhrase = {
  pattern: RegExp;
  /** Also used as a joke, so a playful emoji or text face cancels it. */
  canBeJoke: boolean;
  /** Can be a genuine question, so any "?" cancels it. */
  canBeQuestion: boolean;
};

/** A request that can only mean opt-out: no emoji or "?" cancels it. */
function request(source: string): OptOutPhrase {
  return { pattern: wholeMessage(source), canBeJoke: false, canBeQuestion: false };
}

/** A short form people also say as a joke ("stop 😂", "leave me alone 😂"). */
function jokeable(source: string): OptOutPhrase {
  return { pattern: wholeMessage(source), canBeJoke: true, canBeQuestion: false };
}

/** A form that is also a question when it ends in "?" ("band karo?", "no more messages?"). */
function askable(source: string): OptOutPhrase {
  return { pattern: wholeMessage(source), canBeJoke: false, canBeQuestion: true };
}

/** A short form that can be both a joke and a question ("band karo", "mat bhejo"). */
function jokeableAskable(source: string): OptOutPhrase {
  return { pattern: wholeMessage(source), canBeJoke: true, canBeQuestion: true };
}

function wholeMessage(source: string): RegExp {
  return new RegExp(`^${source}$`, "u");
}

// English
const EN_MESSAGES = ["messages", "message", "msgs", "msg", "dms", "dm", "texts", "notifications", "spam"];
const EN_QUANTIFIER = ["the", "these", "this", "those", "all", "all the", "all these", "your", "any", "any more", "anymore", "more", "such", "automated"];
const EN_CONTACT_VERBS = ["message", "msg", "text", "dm", "contact", "spam", "ping"];
const EN_AGAIN = ["again", "anymore", "any more", "ever again"];

// Hindi in Latin script (Hinglish)
const HI_ME = ["mujhe", "mujhko", "muje", "mujhe ab", "hume", "humein", "hamein"];
const HI_THIS = ["ye", "yeh", "aur", "dobara", "dubara", "phir se", "fir se", "koi", "sab", "saare", "sare", "aise"];
const HI_MESSAGES = ["message", "messages", "msg", "msgs", "mssg", "mesage", "messege", "sms", "dm", "dms", "text", "texts", "spam", "messaging", "spamming"];
const HI_STOP = ["band", "bandh", "bnd", "stop"];
const HI_DO = ["karo", "kro", "kar do", "kardo", "kr do", "krdo", "kar dijiye", "kar dijie", "kijiye", "kijie", "kariye", "kare", "karen", "karein", "kar den", "kar dein", "kar dena"];
const HI_DONT_DO = ["karo", "kro", "karna", "krna", "kariye", "kijiye", "kijie", "kare", "karen", "karein", "kariyega"];
const HI_NOT = ["mat", "matt", "mt", "na"];
const HI_SEND = ["bhejo", "bhjo", "bhejna", "bhejiye", "bhejie", "bheje", "bhejen", "bhejein", "bhejiyega"];
const HI_FROM_LIST = ["list se", "yahan se", "yaha se"];
const HI_REMOVE = ["hatao", "htao", "hata do", "hta do", "hata dijiye", "hataiye", "hata dena", "nikalo", "nikal do"];
const HI_NOT_WANTED = ["nahi chahiye", "nahin chahiye", "nai chahiye", "nhi chahiye", "nahi chaiye", "nhi chaiye"];
const HI_BOTHER = ["pareshan", "pareshaan", "preshan", "tang", "tung", "disturb", "irritate", "bother"];
const HI_HALT = ["roko", "rok do", "rok dijiye", "rokiye", "rok dena"];

// Hindi in Devanagari
const DV_ME = ["मुझे", "मुझको", "हमें", "हमे"];
const DV_THIS = ["ये", "यह", "और", "दोबारा", "फिर से", "कोई", "सब", "सारे", "ऐसे"];
const DV_MESSAGES = ["मैसेज", "मेसेज", "मैसेजेस", "मेसेजेस", "मैसेजस", "संदेश", "एसएमएस"];
const DV_STOP = ["बंद", "बन्द", "स्टॉप", "स्टाप"];
const DV_DO = ["करो", "करें", "करे", "करिए", "करिये", "कीजिए", "कीजिये", "कर दो", "करदो", "कर दें", "कर दीजिए", "कर दीजिये", "कर देना"];
const DV_DONT_DO = ["करो", "करें", "करे", "करिए", "करिये", "कीजिए", "कीजिये", "करना"];
const DV_NOT = ["मत", "न", "ना"];
const DV_SEND = ["भेजो", "भेजें", "भेजे", "भेजिए", "भेजिये", "भेजना"];
const DV_FROM_LIST = ["लिस्ट से", "सूची से", "यहाँ से", "यहां से"];
const DV_REMOVE = ["हटाओ", "हटा दो", "हटा दीजिए", "हटा दीजिये", "हटाइए", "हटाइये", "निकालो", "निकाल दो"];
const DV_NOT_WANTED = ["नहीं चाहिए", "नहीं चाहिये", "नही चाहिए", "नही चाहिये"];
const DV_BOTHER = ["परेशान", "तंग", "डिस्टर्ब"];
const DV_HALT = ["रोको", "रोक दो", "रोक दीजिए", "रोकिए", "रोकिये"];
const DV_UNSUBSCRIBE = ["अनसब्सक्राइब", "अनसबस्क्राइब"];

const OPT_OUT_PHRASES: readonly OptOutPhrase[] = [
  // English keywords and short forms: "STOP", "stop stop", "STOP ALL". "stop
  // it", "stop that" and "stop this" are left out: on a story they are banter.
  jokeable(`stop(?: stop)*(?: all)?`),
  jokeable(`stopall`),
  jokeable(`leave me alone`),
  jokeable(`stop bothering(?: me)?`),
  jokeable(`${anyOf(["dont", "do not", "never"])} bother me(?: ${anyOf(EN_AGAIN)})?`),
  // English requests that can only mean opt-out
  request(`stop ${anyOf(["messaging", "msging", "texting", "dming", "spamming", "contacting", "pinging", "sending"])}(?: me)?`),
  request(`stop sending(?: me)? ${maybe(EN_QUANTIFIER)}${anyOf([...EN_MESSAGES, "stuff", "anything", "this", "these"])}`),
  request(`stop ${maybe(EN_QUANTIFIER)}${anyOf(EN_MESSAGES)}`),
  request(`${anyOf(["unsubscribe", "unsub"])}(?: me)?`),
  request(anyOf(["opt out", "optout", "opt me out"])),
  request(`${anyOf(["i want to", "i would like to", "id like to", "i wanna", "i wish to", "let me"])} ${anyOf(["unsubscribe", "opt out"])}`),
  request(`remove me(?: from ${anyOf(["your", "the", "this", "all", "my"])} ${anyOf(["list", "lists", "mailing list"])}| from ${anyOf(["here", "this"])})?`),
  request(`take me off ${anyOf(["your", "the", "this"])} list`),
  request(`${anyOf(["dont", "do not", "never"])} ${anyOf(EN_CONTACT_VERBS)} me(?: ${anyOf(EN_AGAIN)})?`),
  request(`${anyOf(["dont", "do not", "never"])} send me ${maybe(EN_QUANTIFIER)}${anyOf([...EN_MESSAGES, "anything", "stuff"])}(?: ${anyOf(EN_AGAIN)})?`),
  request(`i ${anyOf(["dont", "do not"])} want ${maybe(EN_QUANTIFIER)}${anyOf(EN_MESSAGES)}(?: ${anyOf(["anymore", "any more"])})?`),
  // "no more messages?" can also ask whether any are left.
  askable(`no more ${maybe(["of these", "of your", "of the"])}${anyOf(EN_MESSAGES)}`),

  // Hinglish. Every form is askable: Hindi turns a request into a question with
  // the "?" alone. Forms without a messages word can also be a joke.
  // "band karo", "messages band kar do", "message bhejna band karo"
  jokeableAskable(`${maybe(HI_ME)}${maybe(HI_THIS)}${anyOf(HI_STOP)} ${anyOf(HI_DO)}`),
  askable(`${maybe(HI_ME)}${maybe(HI_THIS)}${anyOf(HI_MESSAGES)} ${anyOf(HI_STOP)} ${anyOf(HI_DO)}`),
  askable(`${maybe(HI_ME)}${maybe(HI_THIS)}${maybe(HI_MESSAGES)}bhejna ${anyOf(HI_STOP)} ${anyOf(HI_DO)}`),
  // "mat bhejo", "mujhe message mat bhejo", "message mat karo"
  jokeableAskable(`${maybe(HI_ME)}${maybe(HI_THIS)}${anyOf(HI_NOT)} ${anyOf(HI_SEND)}`),
  askable(`${maybe(HI_ME)}${maybe(HI_THIS)}${anyOf(HI_MESSAGES)} ${anyOf(HI_NOT)} ${anyOf(HI_SEND)}`),
  askable(`${maybe(HI_ME)}${maybe(HI_THIS)}${anyOf(HI_MESSAGES)} ${anyOf(HI_NOT)} ${anyOf(HI_DONT_DO)}`),
  // "mujhe pareshan mat karo"; "bas karo" only with a messages word, since on
  // its own it is just as often a laugh at a joke.
  jokeableAskable(`${maybe(HI_ME)}${anyOf(HI_BOTHER)} ${anyOf(HI_NOT)} ${anyOf(HI_DONT_DO)}`),
  jokeableAskable(`${maybe(HI_ME)}${maybe(HI_THIS)}${anyOf(HI_MESSAGES)} ${anyOf(["bas", "bass"])} ${anyOf(HI_DO)}`),
  // "unsubscribe kar do", "mujhe list se hatao"
  askable(`${maybe(HI_ME)}${anyOf(["unsubscribe", "unsub", "opt out"])} ${anyOf(HI_DO)}`),
  askable(`(?:${anyOf(HI_ME)}(?: ${anyOf(HI_FROM_LIST)})?|${anyOf(HI_FROM_LIST)}) (?:remove ${anyOf(HI_DO)}|${anyOf(HI_REMOVE)})`),
  // "message nahi chahiye", "messages roko"
  askable(`${maybe(HI_ME)}${maybe(HI_THIS)}${anyOf(HI_MESSAGES)} ${anyOf(HI_NOT_WANTED)}`),
  jokeableAskable(`${maybe(HI_THIS)}${anyOf(HI_HALT)}`),
  askable(`${maybe(HI_THIS)}${anyOf(HI_MESSAGES)} ${anyOf(HI_HALT)}`),

  // Devanagari, with the same rules: "बंद करो", "मैसेज भेजना बंद करो", "मुझे मैसेज मत भेजो"
  jokeableAskable(`${maybe(DV_ME)}${maybe(DV_THIS)}${anyOf(DV_STOP)} ${anyOf(DV_DO)}`),
  askable(`${maybe(DV_ME)}${maybe(DV_THIS)}${anyOf(DV_MESSAGES)} ${anyOf(DV_STOP)} ${anyOf(DV_DO)}`),
  askable(`${maybe(DV_ME)}${maybe(DV_THIS)}${maybe(DV_MESSAGES)}भेजना ${anyOf(DV_STOP)} ${anyOf(DV_DO)}`),
  jokeableAskable(`${maybe(DV_ME)}${maybe(DV_THIS)}${anyOf(DV_NOT)} ${anyOf(DV_SEND)}`),
  askable(`${maybe(DV_ME)}${maybe(DV_THIS)}${anyOf(DV_MESSAGES)} ${anyOf(DV_NOT)} ${anyOf(DV_SEND)}`),
  askable(`${maybe(DV_ME)}${maybe(DV_THIS)}${anyOf(DV_MESSAGES)} ${anyOf(DV_NOT)} ${anyOf(DV_DONT_DO)}`),
  jokeableAskable(`${maybe(DV_ME)}${anyOf(DV_BOTHER)} ${anyOf(DV_NOT)} ${anyOf(DV_DONT_DO)}`),
  jokeableAskable(`${maybe(DV_ME)}${maybe(DV_THIS)}${anyOf(DV_MESSAGES)} बस ${anyOf(DV_DO)}`),
  // A bare "अनसब्सक्राइब" is the English keyword written in Devanagari.
  request(anyOf(DV_UNSUBSCRIBE)),
  askable(`${maybe(DV_ME)}${anyOf(DV_UNSUBSCRIBE)} ${anyOf(DV_DO)}`),
  askable(`(?:${anyOf(DV_ME)}(?: ${anyOf(DV_FROM_LIST)})?|${anyOf(DV_FROM_LIST)}) ${anyOf(DV_REMOVE)}`),
  askable(`${maybe(DV_ME)}${maybe(DV_THIS)}${anyOf(DV_MESSAGES)} ${anyOf(DV_NOT_WANTED)}`),
  jokeableAskable(`${maybe(DV_THIS)}${anyOf(DV_HALT)}`),
  askable(`${maybe(DV_THIS)}${anyOf(DV_MESSAGES)} ${anyOf(DV_HALT)}`),
];

const OPT_OUT_LEADING_POLITENESS = new RegExp(`^(?:${anyOf([
  "please", "pls", "plz", "plzz", "plss", "kindly", "kripya", "kripaya", "ab", "bhai", "bhaiya", "sir",
  "कृपया", "प्लीज", "प्लीज़", "अब", "भाई",
])} )+`, "u");
const OPT_OUT_TRAILING_POLITENESS = new RegExp(`(?: ${anyOf([
  "please", "pls", "plz", "plzz", "plss", "now", "already", "thanks", "thank you", "thankyou", "thx", "ty", "sir",
  "ji", "jee", "bhai", "bhaiya", "yaar", "yar", "na", "abhi", "ab",
  "जी", "भाई", "यार", "ना", "अभी", "अब", "प्लीज", "प्लीज़",
])})+$`, "u");

export function isOptOutCommand(text: string): boolean {
  if (!text || text.length > OPT_OUT_MAX_LENGTH) return false;
  const folded = text.normalize("NFKC");
  const normalized = normalizeOptOutText(folded);
  if (!normalized) return false;
  const playful = hasPlayfulTone(folded);
  const question = folded.includes("?");
  const withoutPoliteness = normalized.replace(OPT_OUT_LEADING_POLITENESS, "").replace(OPT_OUT_TRAILING_POLITENESS, "");
  const candidates = withoutPoliteness && withoutPoliteness !== normalized ? [normalized, withoutPoliteness] : [normalized];
  return OPT_OUT_PHRASES.some(
    (phrase) =>
      !(phrase.canBeJoke && playful) &&
      !(phrase.canBeQuestion && question) &&
      candidates.some((candidate) => phrase.pattern.test(candidate)),
  );
}

const OPT_OUT_CONFIRMATION = "Got it - you won't receive any more automated messages from us. Reply START if you change your mind. 🙏";

/**
 * Builds the fulfillment email for a freshly captured lead. The link (if any) is
 * appended as its own plain-text line so it survives every mail client.
 */
function buildLeadDeliveryEmail(
  to: string,
  delivery: NonNullable<import("./types").FlowEmailCapture["delivery"]>,
): OutboundEmail {
  const lines = [delivery.message];
  if (delivery.linkUrl) {
    lines.push("", `${delivery.linkLabel ?? "Your link"}: ${delivery.linkUrl}`);
  }
  lines.push(
    "",
    `-\nYou're receiving this because you messaged our Instagram and requested it. To stop automated messages, reply STOP to our DM.`,
  );
  return { to, ...(delivery.replyTo ? { replyTo: delivery.replyTo } : {}), subject: delivery.subject, body: lines.join("\n") };
}

/**
 * Enrolls a freshly captured lead into every ACTIVE sequence that sources from the
 * automation which captured them. Idempotent per (sequence, contact); failures are
 * logged and never break the capture flow.
 */
async function enrollNewLeadInSequences(
  repository: AutomationRepository,
  mapping: WorkspaceMapping,
  accountId: string,
  sourceAutomationId: string,
  senderId: string,
  options?: { onlyAgain?: boolean },
): Promise<void> {
  try {
    const contact = await repository.getContact(mapping.workspaceId, accountId, senderId);
    if (!contact || contact.suppressedAt) return;
    const sequences = await repository.listActiveSequencesForSource(mapping.workspaceId, sourceAutomationId);
    for (const sequence of sequences) {
      const result = await repository.enrollContactInSequence(
        mapping.workspaceId,
        sequence.id,
        contact.id,
        sequence.steps[0]?.delayHours ?? 0,
        new Date().toISOString(),
        options,
      );
      if (result.created) {
        logger.info("Contact enrolled in sequence", {
          workspaceId: mapping.workspaceId,
          sequenceId: sequence.id,
          automationId: sourceAutomationId,
        });
      }
    }
  } catch (error) {
    logger.warn("Sequence enrollment failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
type WorkspaceMapping = NonNullable<Awaited<ReturnType<AutomationRepository["findWorkspaceByInstagramAccount"]>>>;

async function queueOrDeliverLead(
  repository: AutomationRepository,
  mapping: WorkspaceMapping,
  automationId: string,
  automationName: string,
  contactId: string,
  leadEmail: string,
  capturedAt: string,
  options: {
    delivery?: { subject: string; message: string; linkUrl?: string; linkLabel?: string; replyTo?: string };
    notifyUrl?: string;
    fields?: Record<string, string>;
    /** "captured" goes out once per person and automation; any other stage is an update with later answers. */
    stage?: string;
  },
): Promise<void> {
  const stage = options.stage ?? "captured";
  const jobs: LeadDeliveryJob[] = [];
  if (options.delivery) {
    const deliveryKey = deliveryKeys.lead(contactId, automationId, "email", stage);
    await repository.ensureOutboundDelivery({
      deliveryKey,
      workspaceId: mapping.workspaceId,
      automationId,
      recipientId: leadEmail,
      kind: "LEAD_EMAIL",
      payload: buildLeadDeliveryEmail(leadEmail, options.delivery),
    });
    jobs.push({ deliveryKey, workspaceId: mapping.workspaceId, kind: "LEAD_EMAIL" });
  }
  if (options.notifyUrl) {
    const deliveryKey = deliveryKeys.lead(contactId, automationId, "webhook", stage);
    await repository.ensureOutboundDelivery({
      deliveryKey,
      workspaceId: mapping.workspaceId,
      automationId,
      recipientId: leadEmail,
      kind: "LEAD_WEBHOOK",
      payload: {
        url: options.notifyUrl,
        body: {
          event: stage === "captured" ? "lead.captured" : "lead.updated",
          email: leadEmail,
          automationId,
          automationName,
          capturedAt,
          ...(options.fields ? { fields: options.fields } : {}),
        },
      },
    });
    jobs.push({ deliveryKey, workspaceId: mapping.workspaceId, kind: "LEAD_WEBHOOK" });
  }
  for (const job of jobs) {
    const queued = await enqueueLeadDelivery(job);
    if (queued) continue;
    const result = await processLeadDelivery(job, repository);
    if (result.status !== "SENT") {
      logger.warn("Lead delivery did not complete", {
        deliveryKey: job.deliveryKey,
        status: result.status,
        ...("error" in result ? { error: result.error } : {}),
      });
    }
  }
}

/** A STOP-style message; the same word in a comment is not a request to stop messages. */
function isOptOut(event: NormalizedEvent): boolean {
  return (event.type === "message.received" || event.type === "quick_reply.received") && isOptOutCommand(event.text);
}

async function suppressSender(workspaceId: string, event: NormalizedEvent, repository: AutomationRepository): Promise<void> {
  await repository.suppressContact(workspaceId, event.accountId, event.recipientId!, new Date(event.timestamp).toISOString());
}

/**
 * A STOP or a START that comes in while nobody is answered counts all the same,
 * so that it holds once the account or its workspace is back.
 */
async function keepTheirWord(knownWorkspaceId: string | undefined, event: NormalizedEvent, repository: AutomationRepository): Promise<void> {
  const stop = isOptOut(event);
  if (!event.recipientId || !(stop || isOptIn(event))) return;
  const workspaceId = knownWorkspaceId ?? await repository.findConversationWorkspace(event.accountId, true);
  if (!workspaceId) return;
  if (stop) await suppressSender(workspaceId, event, repository);
  else await liftOwnOptOut(workspaceId, event, repository);
}

type Lead = {
  contactId: string;
  accountId: string;
  senderId: string;
  email?: string;
  atIso: string;
  /** Answers that are already in, for a form begun before the lead went out with the address. */
  answers?: Record<string, string>;
  /** The address was on file already; this automation did not ask for it. */
  known?: boolean;
};

/**
 * Passes a lead on: the promised email, the owner's webhook, the sequences and
 * one note to the team. Runs as soon as the address is known. Every part
 * happens once per person and automation, so a retried event may repeat it.
 */
async function handOverLead(
  repository: AutomationRepository,
  mapping: WorkspaceMapping,
  automation: AutomationRecord,
  capture: FlowEmailCapture,
  lead: Lead,
): Promise<void> {
  if (lead.email) {
    await queueOrDeliverLead(repository, mapping, automation.id, automation.name, lead.contactId, lead.email, lead.atIso, {
      delivery: capture.delivery,
      notifyUrl: capture.notifyUrl,
      fields: lead.answers,
    });
  }
  await enrollNewLeadInSequences(repository, mapping, lead.accountId, automation.id, lead.senderId);
  if (lead.answers) {
    tellTeamTheAnswers(mapping, automation, lead.contactId, lead.email, lead.answers);
    return;
  }
  void notifyManagersTogether(
    mapping.workspaceId,
    `lead:email:${lead.contactId}:${automation.id}`,
    lead.known ? "New lead captured" : "New email captured",
    lead.known
      ? `${lead.email} asked for “${automation.name}”. You already had their email.`
      : `${lead.email} shared their email with your “${automation.name}” automation.`,
  ).catch(() => undefined);
}

function tellTeamTheAnswers(
  mapping: WorkspaceMapping,
  automation: AutomationRecord,
  contactId: string,
  email: string | undefined,
  answers: Record<string, string>,
): void {
  const given = Object.values(answers).join(", ");
  void notifyManagersTogether(
    mapping.workspaceId,
    `lead:answers:${contactId}:${automation.id}`,
    "New lead captured",
    `${email ?? "Someone"} completed “${automation.name}”${given ? ` (${given})` : ""}.`,
  ).catch(() => undefined);
}

/**
 * Ends a lead form, whatever ended it: the last answer, a stop word, too many
 * wrong answers, a day without one, or another form. The owner gets the
 * answers. The lead itself went out when the address came in; a form begun
 * before that was so passes it on here, once, with its answers.
 */
async function closeLeadForm(
  repository: AutomationRepository,
  mapping: WorkspaceMapping,
  automation: AutomationRecord,
  capture: FlowEmailCapture,
  contact: AutomationContactRecord,
  /** Questions without an answer. */
  open: { id: string }[],
  atIso: string,
): Promise<void> {
  const answers = Object.fromEntries((capture.fields ?? []).flatMap(({ id }) => {
    const answer = open.some((field) => field.id === id) ? undefined : contact.fields?.[id];
    return answer ? [[id, answer]] : [];
  }));
  const passedOn = (await Promise.all(
    leadFormKeys(automation.id, contact.id, contact.igScopedUserId).map((key) => repository.getOutboundDelivery(key)),
  )).filter((delivery) => delivery !== null);
  if (passedOn.length === 0) {
    await handOverLead(repository, mapping, automation, capture, {
      contactId: contact.id,
      accountId: contact.instagramAccountId,
      senderId: contact.igScopedUserId,
      email: contact.email,
      atIso,
      answers,
    });
    return;
  }
  if (!contact.email || Object.keys(answers).length === 0) return;
  if (!capture.notifyUrl) {
    // Without a webhook nothing else tells the owner that answers came in.
    tellTeamTheAnswers(mapping, automation, contact.id, contact.email, answers);
    return;
  }
  const captured = passedOn.map((delivery) => (delivery.payload as { body?: { capturedAt?: unknown } }).body?.capturedAt)
    .find((at): at is string => typeof at === "string");
  await queueOrDeliverLead(repository, mapping, automation.id, automation.name, contact.id, contact.email, captured ?? atIso, {
    notifyUrl: capture.notifyUrl,
    fields: answers,
    // One update per run of the form: a retry, or two answers at once, find the same row.
    stage: `answers:${Date.parse(contact.awaitingSince ?? atIso)}`,
  });
}

/** How long an open question takes any message for its answer. Later ones are mostly about something else. */
const OPEN_QUESTION_MS = 24 * 60 * 60 * 1_000;

/** Answers to "By the window?", also when another automation waits for the same word. */
const YES_OR_NO = ["yes", "yeah", "yep", "no", "nope", "ok", "okay", "sure", "haan", "han", "nahi", "nahin", "हाँ", "जी", "नहीं"];

/**
 * Whether a message can hardly be anything but the answer to the open question.
 * An address or a phone number is one whenever it comes. A number is one when
 * it stands alone, for in a sentence it can be about anything.
 */
function isPlainAnswer({ state, awaitingFields }: AutomationContactRecord, text: string, late: boolean): boolean {
  if (state === "AWAITING_EMAIL") return extractEmailAddress(text) !== undefined;
  const kind = awaitingFields?.[0]?.kind ?? "text";
  if (kind === "text") return !late && isOnlyAKeyword(text, YES_OR_NO);
  return validateFieldAnswer(text, kind) !== undefined && !(kind === "number" && /\p{L}{2}/u.test(text));
}

/** The form an open question belongs to, while its automation still runs. */
function runningForm(
  contact: AutomationContactRecord | null,
  automations: AutomationRecord[],
): { automation: AutomationRecord; capture: FlowEmailCapture } | null {
  const automation = automations.find((item) => item.id === contact?.awaitingAutomationId);
  if (!automation || automation.status !== "ACTIVE" || automation.definition.version !== 1) return null;
  const capture = automation.definition.emailCapture;
  return capture ? { automation, capture } : null;
}

/**
 * Whether this very message made Linkar ask the question that is open now: a
 * retried job then finds its own question, not an answer to it.
 */
async function askedOpenQuestion(
  repository: AutomationRepository,
  event: NormalizedEvent,
  contact: AutomationContactRecord,
  { automation, capture }: { automation: AutomationRecord; capture: FlowEmailCapture },
): Promise<"trigger" | "reply" | null> {
  // An answer is written after the question went out, so nearly every reply skips the look-up.
  if (!contact.awaitingSince || event.timestamp > Date.parse(contact.awaitingSince)) return null;
  const question = contact.state === "AWAITING_FIELD" ? contact.awaitingFields?.[0]?.id : undefined;
  const stages = question
    ? [
      `question:${question}`,
      `field-retry:${question}:${contact.attempts}`,
      ...(capture.fields ?? []).map((field) => `field:${field.id}:question:${question}`),
    ]
    : [`retry:${contact.attempts}`];
  const read = (keys: string[]) => Promise.all(keys.map((key) => repository.getOutboundDelivery(key)));
  const [openings, replies] = await Promise.all([
    read([...new Set([event.id, replyId(automation, event, contact.id)])].map((id) => deliveryKeys.classicAction(automation.id, id, 0))),
    read(stages.map((stage) => deliveryKeys.emailCapture(automation.id, event.id, stage))),
  ]);
  return openings.some(Boolean) ? "trigger" : replies.some(Boolean) ? "reply" : null;
}

/**
 * Remembers the question that was just sent, so the next message counts as its
 * answer. `questions` is null for the email question itself.
 */
async function openFormQuestion(
  repository: AutomationRepository,
  mapping: WorkspaceMapping,
  automation: AutomationRecord,
  contact: AutomationContactRecord | null,
  event: NormalizedEvent,
  questions: EmailCaptureField[] | null,
): Promise<void> {
  const senderId = event.recipientId!;
  const atIso = new Date().toISOString();
  // A retried job finds the question it asked, perhaps with some of the answers.
  if (contact?.awaitingAutomationId === automation.id && Date.parse(contact.awaitingSince ?? "") >= event.timestamp) return;
  if (!questions) {
    await repository.setContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId, automation.id, atIso);
  } else if (questions.length > 0) {
    // The whole queue, including the question just sent: processFieldAnswer
    // treats queue[0] as the outstanding question.
    await repository.beginContactFieldCollection(mapping.workspaceId, event.accountId, senderId, questions, automation.id, atIso);
  } else if (contact?.state === "AWAITING_EMAIL") {
    // Another form was still waiting for the address, which is known now.
    await repository.clearContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId);
  }
}

/** Whether somebody finished this form before this message; its keyword then gets the opening message alone. */
async function finishedFormBefore(
  repository: AutomationRepository,
  automation: AutomationRecord,
  capture: FlowEmailCapture,
  contact: AutomationContactRecord,
  event: NormalizedEvent,
): Promise<boolean> {
  const before = new Date(event.timestamp).toISOString();
  const asksMore = Boolean(capture.fields?.length);
  if (!asksMore && contact.emailCapturedBy === automation.id && (contact.emailCapturedAt ?? before) < before) return true;
  return repository.hasFinishedLeadForm({
    workspaceId: contact.workspaceId,
    automationId: automation.id,
    instagramAccountId: contact.instagramAccountId,
    igScopedUserId: contact.igScopedUserId,
    // A form with more questions ends with its closing message, not with the address.
    leadKeys: asksMore ? [] : leadFormKeys(automation.id, contact.id, contact.igScopedUserId),
    beforeIso: before,
  });
}

/**
 * Honors opt-outs before anything else runs: a STOP-style reply permanently
 * suppresses the sender (no automated send of any kind afterwards), clears any
 * pending email prompt, and gets one final confirmation. Returns the handled
 * result when the event was consumed by this phase.
 */
async function processOptOut(
  event: NormalizedEvent,
  mapping: WorkspaceMapping,
  optedOut: boolean,
  repository: AutomationRepository,
  options: RunnerOptions,
): Promise<RunnerResult | null> {
  if (!event.recipientId || !isOptOut(event)) return null;

  // Said again, it only moves the time on, so that a START from before no longer counts.
  await suppressSender(mapping.workspaceId, event, repository);
  if (optedOut) return { matched: 0, sent: 0, skipped: 0, failed: 0 }; // already opted out - stay silent

  if (options.client && options.tokenEncryptionKey) {
    try {
      const connection = metaConnection(mapping.connection, options.tokenEncryptionKey);
      const providerMessageId = await sendAction(options.client, connection, {
        type: "send_text",
        recipientId: event.recipientId,
        text: OPT_OUT_CONFIRMATION,
      });
      await recordNotice(repository, {
        deliveryKey: `opt-out:${mapping.workspaceId}:${event.id}`,
        workspaceId: mapping.workspaceId,
        instagramAccountId: event.accountId,
        recipientId: event.recipientId,
        kind: "CLASSIC_ACTION",
        payload: { type: "text", text: OPT_OUT_CONFIRMATION },
        providerMessageId,
      });
    } catch (error) {
      // Suppression itself already persisted - never undo an opt-out over a failed send.
      logger.error("Opt-out confirmation DM failed", {
        accountId: event.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  logger.info("Contact opted out", { workspaceId: mapping.workspaceId, accountId: event.accountId });
  return { matched: 1, sent: options.client ? 1 : 0, skipped: 0, failed: 0 };
}

/**
 * Whether a form is asking this person for their email address at this moment,
 * or has done so since `contact` was read. The question is on their phone before
 * Linkar has written down that it waits for the answer, so a quick address is no
 * ordinary message. Only a message with an address from somebody without one
 * costs the look-up.
 */
async function isBeingAskedForEmail(
  repository: AutomationRepository,
  workspaceId: string,
  event: NormalizedEvent,
  contact: AutomationContactRecord | null,
  automations: AutomationRecord[],
): Promise<boolean> {
  if (contact?.email || !extractEmailAddress(event.text)) return false;
  const forms = automations.filter(({ definition }) => definition.version === 1 && definition.trigger.type !== "comment" && definition.emailCapture);
  if (forms.length === 0) return false;
  const latest = await repository.listOutboundDeliveriesForRecipient(workspaceId, event.accountId, event.recipientId!, 5);
  let wasAnswered = false;
  for (const { id } of forms) {
    const reply = latest.find(({ kind, automationId }) => kind === "CLASSIC_ACTION" && automationId === id);
    const turn = reply && /:event:(.+):action:\d+$/.exec(reply.deliveryKey)?.[1];
    const run = turn ? await repository.getExecution(workspaceId, `${id}:${turn}`) : null;
    if (!run || run.externalEventId === event.id) continue;
    if (run.status === "PROCESSING") return true;
    wasAnswered = true;
  }
  return wasAnswered && Boolean((await repository.getContact(workspaceId, event.accountId, event.recipientId!))?.awaitingAutomationId);
}

/**
 * Whether an earlier message has answered the question that is open in `contact`.
 * What Linkar says to an answer (the next question, or that all is saved) is on
 * their phone before Linkar has written down that the form moved on, so what
 * they write then is no second answer to the question before.
 */
async function isAnsweredAlready(
  repository: AutomationRepository,
  event: NormalizedEvent,
  contact: AutomationContactRecord,
  automationId: string,
): Promise<boolean> {
  const question = contact.state === "AWAITING_FIELD" ? contact.awaitingFields?.[0]?.id : undefined;
  const movesOn = question ? [`field:${question}:`] : ["question:", "confirmation"];
  const latest = await repository.listOutboundDeliveriesForRecipient(contact.workspaceId, event.accountId, event.recipientId!, 5);
  for (const delivery of latest) {
    const [, answer, stage] = (delivery.automationId === automationId && /:event:(.+):capture:(.+)$/.exec(delivery.deliveryKey)) || [];
    if (!stage || answer === event.id || !movesOn.some((start) => stage.startsWith(start))) continue;
    const run = await repository.getExecution(contact.workspaceId, answerKey(automationId, answer, contact));
    if (run?.status === "PROCESSING") return true;
    // Either it was written down since `contact` was read, or it is from an earlier round of this form.
    const now = await repository.getContact(contact.workspaceId, event.accountId, event.recipientId!);
    return now?.awaitingAutomationId !== automationId || now.state !== contact.state || now.awaitingFields?.[0]?.id !== question;
  }
  return false;
}

/** The run in which a message is taken as the answer to the question that is open in `contact`. */
function answerKey(automationId: string, eventId: string, contact: AutomationContactRecord): string {
  return `${automationId}:${eventId}:${contact.state === "AWAITING_FIELD" ? "field-answer" : "email-reply"}`;
}

/** Puts a message back that came before Linkar had written down what it is about: a second or so, or minutes when the worker stopped in between. */
function notWrittenDownYet(event: NormalizedEvent): SendDeferredError {
  const waitMs = Math.min(Math.max(1_500, (Date.now() - event.timestamp) / 2), 30_000);
  return new SendDeferredError("The question this answers is still being written down", waitMs, undefined, waitMs);
}

/** Takes a message as the answer to the open question. False when that was done before. */
async function claimAnswer(
  repository: AutomationRepository,
  event: NormalizedEvent,
  contact: AutomationContactRecord,
  automationId: string,
): Promise<boolean> {
  const dedupeKey = answerKey(automationId, event.id, contact);
  const [claimed, answered] = await Promise.all([
    repository.claimExecution({ workspaceId: contact.workspaceId, automationId, externalEventId: event.id, dedupeKey }),
    isAnsweredAlready(repository, event, contact, automationId).catch(() => false),
  ]);
  if (!claimed || !answered) return claimed;
  await repository.releaseExecutionClaim(contact.workspaceId, dedupeKey);
  throw notWrittenDownYet(event);
}

/**
 * Intercepts DMs from people who are mid email capture: validates their reply, stores
 * the address, and confirms (or asks again within a small retry budget). Returns a
 * result when the event was fully handled by the capture flow - the normal automation
 * loop must not also fire on the same message. After a day a question no longer takes every
 * message for its answer, only one that clearly is. "closed" means that such a question, or
 * one whose automation is off, is gone, and the message gets its normal answer.
 */
async function processEmailCaptureReply(
  event: NormalizedEvent,
  mapping: WorkspaceMapping,
  contact: AutomationContactRecord | null,
  automations: AutomationRecord[],
  repository: AutomationRepository,
  options: RunnerOptions,
  /** Whether the message is exactly the keyword of an automation other than this one. */
  isKeywordOfAnother: (automationId: string) => boolean,
): Promise<RunnerResult | "closed" | null> {
  if (!options.client || !options.tokenEncryptionKey) return null;
  if (event.type !== "message.received" && event.type !== "quick_reply.received") return null;
  if (!event.recipientId) return null;
  const senderId = event.recipientId;

  if (!contact?.awaitingAutomationId) {
    if (!await isBeingAskedForEmail(repository, mapping.workspaceId, event, contact, automations)) return null;
    throw notWrittenDownYet(event);
  }
  if (contact.state !== "AWAITING_FIELD" && contact.state !== "AWAITING_EMAIL") return null;

  const form = runningForm(contact, automations);
  if (!form) {
    // The flow was deleted, paused, or its collector removed mid-conversation -
    // stop asking instead of leaving the person stuck in a prompt loop.
    await repository.clearContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId);
    return "closed";
  }
  const late = Boolean(contact.awaitingSince) && event.timestamp - Date.parse(contact.awaitingSince!) > OPEN_QUESTION_MS;
  if (late && !isPlainAnswer(contact, event.text, late)) {
    // The address is the lead: that question stays, silently, for when it comes after all.
    if (contact.state === "AWAITING_EMAIL") return null;
    await closeLeadForm(repository, mapping, form.automation, form.capture, contact, contact.awaitingFields ?? [], new Date().toISOString());
    await repository.clearContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId);
    return "closed";
  }
  const askedHere = await askedOpenQuestion(repository, event, contact, form);
  if (askedHere) return askedHere === "trigger" ? null : { matched: 1, sent: 1, skipped: 0, failed: 0 };
  if (isKeywordOfAnother(form.automation.id) && !isPlainAnswer(contact, event.text, late)) return null;
  if (contact.state === "AWAITING_FIELD") {
    return processFieldAnswer(event, mapping, contact, form.automation, form.capture, repository, options);
  }

  const { automation, capture: emailCapture } = form;
  const dedupeKey = answerKey(automation.id, event.id, contact);
  if (!await claimAnswer(repository, event, contact, automation.id)) return answerTakenBefore(repository, mapping.workspaceId, dedupeKey);

  let followUpDelivered = false;
  let handover: Promise<Settled<void>> | undefined;
  try {
    const candidate = extractEmailAddress(event.text);
    const connection = metaConnection(mapping.connection, options.tokenEncryptionKey);
    const vars = buildTemplateVars(event);

    if (candidate) {
      const capturedAt = new Date(event.timestamp).toISOString();
      // Nothing is sent yet: an address that could not be stored is tried again.
      followUpDelivered = true;
      await repository.captureContactEmail(
        mapping.workspaceId,
        event.accountId,
        senderId,
        candidate,
        capturedAt,
        automation.id,
      );
      followUpDelivered = false;
      // Runs next to the message below, and has to be done before the open
      // question moves on: a retry then finds the person where they were.
      handover = settle(handOverLead(repository, mapping, automation, emailCapture, {
        contactId: contact.id,
        accountId: event.accountId,
        senderId,
        email: candidate,
        atIso: capturedAt,
      }));
      const fieldQueue = emailCapture.fields ?? [];
      if (fieldQueue.length > 0) {
        const delivery = await executeActionDelivery(repository, {
          deliveryKey: deliveryKeys.emailCapture(
            automation.id,
            event.id,
            `question:${fieldQueue[0].id}`,
          ),
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          instagramAccountId: event.accountId,
          recipientId: senderId,
          kind: "EMAIL_CAPTURE",
          action: { type: "send_text", recipientId: senderId, text: renderTemplate(fieldQueue[0].question, vars) },
          claimLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
          timingObserver: options.timingObserver,
        }, options.client, connection);
        const providerMessageId = requireSentDelivery(delivery, options.finalAttempt);
        followUpDelivered = true;
        unwrap(await handover);
        // Advance only after the question is durably SENT. A retry reuses the ledger
        // row and then performs this state transition without calling Meta again.
        await repository.beginContactFieldCollection(
          mapping.workspaceId,
          event.accountId,
          senderId,
          fieldQueue,
          automation.id,
          new Date().toISOString(),
        );
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SENT",
          reason: `email_captured;field_asked:${fieldQueue[0].id}`,
          providerMessageId,
        });
        return { matched: 1, sent: 1, skipped: 0, failed: 0 };
      }
      const delivery = await executeActionDelivery(repository, {
        deliveryKey: deliveryKeys.emailCapture(automation.id, event.id, "confirmation"),
        workspaceId: mapping.workspaceId,
        automationId: automation.id,
        instagramAccountId: event.accountId,
        recipientId: senderId,
          kind: "EMAIL_CAPTURE",
          action: { type: "send_text", recipientId: senderId, text: renderTemplate(emailCapture.confirmationText, vars) },
        claimLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
        timingObserver: options.timingObserver,
      }, options.client, connection);
      const providerMessageId = requireSentDelivery(delivery, options.finalAttempt);
      followUpDelivered = true;
      unwrap(await handover);
      await repository.clearContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId);
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "SENT",
        reason: "email_captured",
        providerMessageId,
      });
      return { matched: 1, sent: 1, skipped: 0, failed: 0 };
    }

    const nextAttempt = contact.attempts + 1;
    if (nextAttempt > MAX_EMAIL_CAPTURE_RETRIES) {
      await repository.clearContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId);
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "SKIPPED",
        reason: "email_capture_gave_up",
      });
      return { matched: 0, sent: 0, skipped: 1, failed: 0 };
    }

    const delivery = await executeActionDelivery(repository, {
      deliveryKey: deliveryKeys.emailCapture(automation.id, event.id, `retry:${nextAttempt}`),
      workspaceId: mapping.workspaceId,
      automationId: automation.id,
      instagramAccountId: event.accountId,
      recipientId: senderId,
      kind: "EMAIL_CAPTURE",
      action: {
        type: "send_text",
        recipientId: senderId,
        text: renderTemplate(emailCapture.retryText ?? emailCapture.promptText, vars),
      },
      claimLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
      timingObserver: options.timingObserver,
    }, options.client, connection);
    const providerMessageId = requireSentDelivery(delivery, options.finalAttempt);
    followUpDelivered = true;
    const attempts = await repository.bumpContactEmailAttempt(
      mapping.workspaceId,
      event.accountId,
      senderId,
      new Date().toISOString(),
    );
    await repository.completeExecution(mapping.workspaceId, dedupeKey, {
      status: "SENT",
      reason: `email_retry:${attempts}`,
      providerMessageId,
    });
    return { matched: 1, sent: 1, skipped: 0, failed: 0 };
  } catch (error) {
    // Work started next to the message ends with the job.
    await handover;
    if (followUpDelivered || findSendDeferral(error)) {
      // A deferral parks the whole event until it may send; it never fails it.
      await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
      throw findSendDeferral(error) ?? retryableAutomationError(error);
    }
    if (error instanceof MetaApiError && error.retryable && !options.finalAttempt) {
      await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
      throw retryableAutomationError(error);
    }
    await repository.completeExecution(mapping.workspaceId, dedupeKey, {
      status: "FAILED",
      reason: error instanceof Error ? error.message : "Meta delivery failed",
    });
    return { matched: 0, sent: 0, skipped: 0, failed: 1 };
  }
}

/** This message was taken as an answer to a form before, so no other automation answers it either. */
async function answerTakenBefore(repository: AutomationRepository, workspaceId: string, dedupeKey: string): Promise<RunnerResult> {
  const taken = await repository.getExecution(workspaceId, dedupeKey);
  if (taken?.status === "PROCESSING") throw waitForClaim(taken);
  return { matched: 0, sent: 0, skipped: 0, failed: 0 };
}

/**
 * Handles one conversational-field answer: stores it, asks the next question, and -
 * after the final answer - sends the confirmation DM and passes the answers on. The
 * lead itself went out as soon as its address was known (handOverLead).
 */
async function processFieldAnswer(
  event: NormalizedEvent,
  mapping: WorkspaceMapping,
  contact: AutomationContactRecord,
  automation: AutomationRecord,
  emailCapture: FlowEmailCapture,
  repository: AutomationRepository,
  options: RunnerOptions,
): Promise<RunnerResult> {
  const senderId = event.recipientId!;
  const dedupeKey = answerKey(automation.id, event.id, contact);
  if (!await claimAnswer(repository, event, contact, automation.id)) return answerTakenBefore(repository, mapping.workspaceId, dedupeKey);

  let followUpDelivered = false;
  try {
    const queue = contact.awaitingFields ?? [];
    const current: (typeof queue)[number] | undefined = queue[0];
    const rest = queue.slice(1);
    if (!current) {
      await repository.clearContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId);
      await repository.completeExecution(mapping.workspaceId, dedupeKey, { status: "SKIPPED", reason: "field_queue_empty" });
      return { matched: 0, sent: 0, skipped: 1, failed: 0 };
    }

    const answer = cutText(event.text.trim(), 200);
    const atIso = new Date().toISOString();
    const vars = buildTemplateVars(event);

    if (!options.client || !options.tokenEncryptionKey) {
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "SKIPPED",
        reason: "Meta delivery is disabled in demo mode",
      });
      return { matched: 1, sent: 0, skipped: 1, failed: 0 };
    }

    // An answer containing an exit keyword ("no thanks") politely ends the
    // question queue early - checked before validation so an exit phrase that
    // fails the field's validator (e.g. "no thanks" on an email field) still
    // ends the queue instead of re-asking. The lead keeps what was collected.
    const exitKeywords = current.exitKeywords ?? [];
    const exitHit = mentionsAnyPhrase(answer, exitKeywords);

    // Typed answers are validated before anything is stored or asked next; an
    // invalid reply re-asks the same question within the shared retry budget.
    // A photo or voice note without words is no answer to any question.
    const checked = !answer && event.attachmentType ? undefined : validateFieldAnswer(answer, current.kind);
    const validated = exitHit ? (isOnlyAKeyword(answer, exitKeywords) ? "" : checked ?? "") : checked;
    if (validated === undefined) {
      const nextAttempt = contact.attempts + 1;
      if (nextAttempt > MAX_EMAIL_CAPTURE_RETRIES) {
        await closeLeadForm(repository, mapping, automation, emailCapture, contact, queue, atIso);
        await repository.clearContactAwaitingEmail(mapping.workspaceId, event.accountId, senderId);
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SKIPPED",
          reason: `field_gave_up:${current.id}`,
        });
        return { matched: 0, sent: 0, skipped: 1, failed: 0 };
      }
      const connection = metaConnection(mapping.connection, options.tokenEncryptionKey);
      const delivery = await executeActionDelivery(repository, {
        deliveryKey: deliveryKeys.emailCapture(automation.id, event.id, `field-retry:${current.id}:${nextAttempt}`),
        workspaceId: mapping.workspaceId,
        automationId: automation.id,
        instagramAccountId: event.accountId,
        recipientId: senderId,
        kind: "EMAIL_CAPTURE",
        action: { type: "send_text", recipientId: senderId, text: renderTemplate(current.question, vars) },
        claimLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
        timingObserver: options.timingObserver,
      }, options.client, connection);
      const providerMessageId = requireSentDelivery(delivery, options.finalAttempt);
      followUpDelivered = true;
      const attempts = await repository.bumpContactEmailAttempt(
        mapping.workspaceId,
        event.accountId,
        senderId,
        new Date().toISOString(),
      );
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "SENT",
        reason: `field_retry:${current.id}:${attempts}`,
        providerMessageId,
      });
      return { matched: 1, sent: 1, skipped: 0, failed: 0 };
    }

    const remainingAfter = exitHit ? [] : rest;
    const connection = metaConnection(mapping.connection, options.tokenEncryptionKey);
    const outgoing = exitHit
      ? renderTemplate(emailCapture.exitText ?? emailCapture.confirmationText, vars)
      : remainingAfter.length > 0
        ? renderTemplate(remainingAfter[0].question, vars)
        : renderTemplate(emailCapture.confirmationText, vars);
    const delivery = await executeActionDelivery(repository, {
      deliveryKey: deliveryKeys.emailCapture(
        automation.id,
        event.id,
        `field:${current.id}:${exitHit ? "exit" : remainingAfter.length > 0 ? `question:${remainingAfter[0].id}` : "confirmation"}`,
      ),
      workspaceId: mapping.workspaceId,
      automationId: automation.id,
      instagramAccountId: event.accountId,
      recipientId: senderId,
      kind: "EMAIL_CAPTURE",
      action: { type: "send_text", recipientId: senderId, text: outgoing },
      claimLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
      timingObserver: options.timingObserver,
    }, options.client, connection);
    const providerMessageId = requireSentDelivery(delivery, options.finalAttempt);
    followUpDelivered = true;
    if (remainingAfter.length === 0) {
      // Before the form counts as finished: a retry still finds it open.
      const answered = { ...contact, fields: { ...contact.fields, [current.id]: validated } };
      await closeLeadForm(repository, mapping, automation, emailCapture, answered, exitHit ? rest : [], atIso);
    }

    // Persist the answer transition only after the next prompt/confirmation is
    // durably SENT. If this write fails, the same event reuses SENT and retries it.
    const updated = await repository.recordContactFieldAnswer(
      mapping.workspaceId,
      event.accountId,
      senderId,
      current.id,
      validated,
      remainingAfter,
      atIso,
    );
    if (!updated) {
      // Another reply from this person, processed concurrently, already
      // answered this question; keep its answer instead of overwriting it.
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "SKIPPED",
        reason: `field_already_answered:${current.id}`,
        providerMessageId,
      });
      return { matched: 1, sent: 1, skipped: 0, failed: 0 };
    }

    await repository.completeExecution(mapping.workspaceId, dedupeKey, {
      status: "SENT",
      reason: updated.state !== "CAPTURED"
        ? `field_answered:${current.id}`
        : updated.email ? "lead_complete" : "lead_complete:no-email",
      providerMessageId,
    });
    return { matched: 1, sent: 1, skipped: 0, failed: 0 };
  } catch (error) {
    if (followUpDelivered || findSendDeferral(error)) {
      // A deferral parks the whole event until it may send; it never fails it.
      await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
      throw findSendDeferral(error) ?? retryableAutomationError(error);
    }
    if (error instanceof MetaApiError && error.retryable && !options.finalAttempt) {
      await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
      throw retryableAutomationError(error);
    }
    await repository.completeExecution(mapping.workspaceId, dedupeKey, {
      status: "FAILED",
      reason: error instanceof Error ? error.message : "Meta delivery failed",
    });
    return { matched: 0, sent: 0, skipped: 0, failed: 1 };
  }
}

/**
 * Which workspace each Instagram account belonged to when last seen, per
 * repository (database). Only a hint for reading ahead (see processEvent):
 * every value it steers is still read fresh, and a stale hint just costs a
 * re-read.
 */
const workspaceHintsByRepository = new WeakMap<AutomationRepository, Map<string, string>>();
const WORKSPACE_HINT_LIMIT = 10_000;

function workspaceHintsFor(repository: AutomationRepository): Map<string, string> {
  const base = underlyingRepository(repository);
  let hints = workspaceHintsByRepository.get(base);
  if (!hints) {
    hints = new Map();
    workspaceHintsByRepository.set(base, hints);
  }
  return hints;
}

function rememberWorkspaceHint(workspaceHints: Map<string, string>, accountId: string, workspaceId: string): void {
  if (workspaceHints.get(accountId) === workspaceId) return;
  workspaceHints.delete(accountId);
  if (workspaceHints.size >= WORKSPACE_HINT_LIMIT) {
    const oldest = workspaceHints.keys().next().value;
    if (oldest !== undefined) workspaceHints.delete(oldest);
  }
  workspaceHints.set(accountId, workspaceId);
}

type EventGatekeeping = {
  workspaceStatus: WorkspaceStatus | null;
  automations: AutomationRecord[];
  contact: AutomationContactRecord | null;
  isPaused: boolean;
  /** They said STOP; holds also when their contact was deleted since. */
  optedOut: boolean;
  /** Campaign participant already created for this comment (comment events with campaigns on). */
  sourceParticipant?: AutomationParticipantRecord | null;
  /** The commenter's other participants whose first message went out (same events). */
  reachedBefore?: AutomationParticipantRecord[];
  /** The campaign participant that the button of a tap names. */
  tapped?: AutomationParticipantRecord | null;
};

/**
 * Everything the gatekeeping below needs is a read keyed only by the workspace
 * and the sender, so it is fetched in one parallel round - this sits directly
 * in front of the first Meta send.
 */
async function readEventGatekeeping(
  repository: AutomationRepository,
  workspaceId: string,
  event: NormalizedEvent,
  campaignsEnabled: boolean,
): Promise<EventGatekeeping> {
  const tappedId = campaignsEnabled ? tappedParticipantId(event) : undefined;
  const [workspaceStatus, automations, contact, holds, participants, tapped] = await Promise.all([
    repository.getWorkspaceStatus(workspaceId),
    repository.listActiveAutomationsForInstagramAccount(workspaceId, event.accountId),
    event.recipientId
      ? repository.getContact(workspaceId, event.accountId, event.recipientId)
      : Promise.resolve(null),
    event.recipientId
      ? repository.getPersonHolds(workspaceId, event.accountId, event.recipientId)
      : Promise.resolve(null),
    campaignsEnabled && event.type === "comment.created" && event.commentId
      ? repository.listCommenterParticipants(workspaceId, event.accountId, event.commentId, event.recipientId)
      : Promise.resolve(undefined),
    tappedId ? repository.getParticipant(workspaceId, event.accountId, tappedId) : Promise.resolve(undefined),
  ]);
  return {
    workspaceStatus,
    automations,
    contact,
    isPaused: holds?.paused === true,
    optedOut: Boolean(contact?.suppressedAt) || holds?.optedOut === true,
    ...(participants
      ? {
          sourceParticipant: participants.find(({ sourceCommentId }) => sourceCommentId === event.commentId) ?? null,
          reachedBefore: participants.filter(({ openingStatus }) => openingStatus === "SENT"),
        }
      : {}),
    tapped,
  };
}

const COMMENT_ANSWERED_REASON = "another automation already replied to this comment (Meta allows one private reply per comment)";

/** Whether a message is with the person, or may be: sent, on its way, or sent without a clear answer from Meta. */
function mayHaveReachedThem(delivery: OutboundDeliveryRecord | null): boolean {
  return delivery !== null && ["SENT", "CLAIMED", "UNKNOWN"].includes(delivery.state);
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
}

function unwrap<T>(settled: Settled<T>): T {
  if (!settled.ok) throw settled.error;
  return settled.value;
}

/** Work the runner started early and only needs settled before the job ends. */
type DeferredWrites = { alongside: Promise<Settled<unknown>>[] };

export async function processNormalizedEvent(
  event: NormalizedEvent,
  repository: AutomationRepository,
  options: RunnerOptions = {},
): Promise<RunnerResult | CampaignRunnerResult> {
  const deferred: DeferredWrites = { alongside: [] };
  try {
    return await processEvent(event, repository, options, deferred);
  } finally {
    await Promise.all(deferred.alongside);
  }
}

async function processEvent(
  event: NormalizedEvent,
  repository: AutomationRepository,
  options: RunnerOptions,
  deferred: DeferredWrites,
): Promise<RunnerResult | CampaignRunnerResult> {
  // The workspace lookup and the gatekeeping reads used to be two serial
  // rounds. The account's workspace almost never changes, so the reads start
  // alongside the lookup using the last workspace seen for this account; they
  // are only used when the fresh lookup confirms it (otherwise discarded and
  // read again), so nothing below ever acts on stale data.
  const campaignsEnabled = options.campaignsEnabled === true;
  const workspaceHints = workspaceHintsFor(repository);
  const hint = workspaceHints.get(event.accountId);
  if (hint) void prefetchDeliveryEntitlements(hint);
  // The event is stored in the same round, so that costs the person no wait and
  // nothing is ever answered that is not in the inbox: a failed write fails the
  // job before anything went out, and the retry starts from the beginning.
  const [incoming, mapping, speculative] = await Promise.all([
    repository.recordInboundEvent(inboundEvent(event, options.receivedAt ?? Date.now()))
      .catch((error: unknown) => { throw retryableAutomationError(error); }),
    repository.findWorkspaceByInstagramAccount(event.accountId),
    hint ? settle(readEventGatekeeping(repository, hint, event, campaignsEnabled)) : undefined,
  ]);
  if (incoming) options.onEventStored?.(incoming.workspaceId, Promise.resolve());
  if (!mapping || !incoming) {
    workspaceHints.delete(event.accountId);
    // An account that has to be connected again keeps its messages, but nobody
    // is answered, now or once it is back. A workspace that is switched off
    // does not even keep them.
    await keepTheirWord(incoming?.workspaceId ?? mapping?.workspaceId, event, repository);
    return { matched: 0, sent: 0, skipped: 0, failed: 0 };
  }
  rememberWorkspaceHint(workspaceHints, event.accountId, mapping.workspaceId);
  if (hint !== mapping.workspaceId) void prefetchDeliveryEntitlements(mapping.workspaceId);
  const gatekeeping = speculative && hint === mapping.workspaceId
    ? unwrap(speculative)
    : await readEventGatekeeping(repository, mapping.workspaceId, event, campaignsEnabled);
  const { workspaceStatus, automations, isPaused, optedOut, sourceParticipant, reachedBefore, tapped } = gatekeeping;
  let { contact } = gatekeeping;
  if (workspaceStatus !== "ACTIVE") {
    await keepTheirWord(mapping.workspaceId, event, repository);
    return { matched: 0, sent: 0, skipped: 0, failed: 0 };
  }

  // Taken back before it got here: there is nothing left to answer.
  if (incoming.unsent) return { matched: 0, sent: 0, skipped: 0, failed: 0 };

  // Opt-outs win over everything: a STOP-style reply permanently suppresses the
  // sender and is answered once. Suppressed senders are invisible to every engine
  // (classic, campaign, capture, comments) from here on.
  if (event.recipientId) {
    const optOut = await processOptOut(event, mapping, optedOut, repository, options);
    if (optOut) return optOut;
    const optIn = await processOptIn(event, mapping, optedOut, repository, options);
    if (optIn) return optIn;
  }

  // A contact's createdAt is the timestamp of the earliest event seen from them,
  // so this event is their first contact exactly when nothing earlier exists.
  // Unlike `created`, that still holds when the job is retried.
  let evaluationContext: EvaluationContext = incoming.contact
    ? {
      isNewContact: incoming.contact.created || Date.parse(incoming.contact.record.createdAt) >= event.timestamp,
      contactId: incoming.contact.record.id,
    }
    : {};
  // More accounts than the plan allows: this one still collects messages and
  // stop words, but nothing answers until the plan has room for it.
  if (mapping.connection.planLimitedAt) return { matched: 0, sent: 0, skipped: 0, failed: 0 };
  // A reply to a Story belongs to a matching story-reply flow when one exists;
  // generic DM flows then stay quiet so the person gets a single answer.
  if (event.storyId) {
    const storyContext = evaluationContext;
    const storyReplyClaimed = automations.some((automation) =>
      automation.definition.version === 1
      && automation.definition.trigger.type === "story_reply"
      && evaluateFlow(automation.definition, event, { ...storyContext, automationId: automation.id }).status !== "skipped");
    evaluationContext = { ...evaluationContext, storyReplyClaimed };
  }

  if (event.recipientId) {
    if (optedOut) return { matched: 0, sent: 0, skipped: 0, failed: 0 };
    // Human handoff: if any active participant for this sender is paused, the
    // runner stays silent. The teammate can resume from the contact modal.
    if (isPaused) return { matched: 0, sent: 0, skipped: 1, failed: 0 };
    // A teammate replied to this person by hand (Instagram app or Linkar
    // inbox): automations stay out of the conversation until the pause ends.
    if (contactAutomationsPaused(contact, event.timestamp)) return { matched: 0, sent: 0, skipped: 1, failed: 0 };
  }

  // Email-capture conversations take precedence over everything else: a DM carrying
  // someone's email address must never also fire a keyword autoresponder or campaign.
  // A message that is exactly another automation's keyword is a request, not an answer.
  if (options.client && options.tokenEncryptionKey) {
    const captured = await processEmailCaptureReply(
      event,
      mapping,
      contact,
      automations,
      repository,
      options,
      (ownId) => automations.some((automation) =>
        automation.id !== ownId
        && automation.definition.version === 1
        && (automation.definition.trigger.type === "message" || automation.definition.trigger.type === "story_reply")
        && automation.definition.trigger.match === "keyword"
        && automation.definition.trigger.mode !== "regex"
        && isOnlyAKeyword(event.text, automation.definition.trigger.keywords)
        && evaluateFlow(automation.definition, event, { ...evaluationContext, automationId: automation.id }).status === "matched"),
    );
    if (captured === "closed") {
      contact = contact && { ...contact, state: contact.email ? "CAPTURED" : "NONE", awaitingAutomationId: undefined, awaitingFields: undefined };
    } else if (captured) {
      return captured;
    }
  }

  if (options.campaignsEnabled === true) {
    const campaignOptions = { ...options, activeAutomations: automations, reachedBefore, tapped };
    const interaction = await processPendingCampaignInteraction(
      event,
      mapping,
      repository,
      campaignOptions,
    );
    if (interaction.handled) return interaction.result;

    if (event.type === "comment.created" && event.commentId) {
      // Read in the gatekeeping round above.
      const participant = sourceParticipant !== undefined
        ? sourceParticipant
        : await repository.findParticipantBySource(
          mapping.workspaceId,
          event.accountId,
          event.commentId,
        );
      if (participant) {
        // The comment's own time, so a retry still sees a comment that has
        // crossed Meta's 7-day private reply window since the first attempt.
        // A replayed or parked comment whose campaign the owner has paused
        // since sends nothing; the participant still consumes the comment.
        return processExistingCampaignParticipant(
          participant,
          mapping,
          repository,
          { ...campaignOptions, sourceCommentTimestamp: event.timestamp, requireActiveAutomation: true },
        );
      }
    }

  }

  const result: RunnerResult = { matched: 0, sent: 0, skipped: 0, failed: 0 };
  const skippedExecutions: RecordExecutionInput[] = [];
  // A reply to this event that another worker began and has not finished.
  let held: ExecutionRecord | undefined;

  try {
    // One comment or message gets one answer, whichever kind of automation
    // gives it: the first in turn order that has something to say. For a
    // comment Meta permits nothing else ("Only one message can be sent to the
    // commenter"); the Facebook runner works the same way.
    let commentWinnerSelected = false;
    let messageAnswered = false;
    // A welcome greets the person, it does not answer the message: it goes out
    // next to the answer, once, whichever of them comes first.
    let welcomed = false;
    // They were welcomed for another message: this one gets its answer alone.
    let welcomedBefore = false;
    const ordered = inTurnOrder(automations);
    const matching = (automation: AutomationRecord) => automation.definition.version === 1
      && evaluateFlow(automation.definition, event, { ...evaluationContext, automationId: automation.id }).status === "matched";
    const campaignOptions: CampaignRunnerOptions = {
      ...options,
      activeAutomations: automations,
      reachedBefore,
      // The comment's participant lookup just ran above, so no campaign needs
      // to repeat it - that was one serial round trip per campaign.
      sourceParticipantChecked: true,
      // A comment that comes in twice stays with the automation that answered
      // it, also when a campaign ahead of it could not read the post back then.
      answeredElsewhere: async () => {
        const replies = await Promise.all(ordered.filter(matching).map((automation) =>
          repository.getOutboundDelivery(deliveryKeys.classicAction(automation.id, event.id, 0))));
        return replies.some(mayHaveReachedThem);
      },
      runAlongside: (work) => { deferred.alongside.push(settle(work)); },
    };

    for (const automation of ordered) {
      if (automation.definition.version === 2) {
        if (options.campaignsEnabled !== true || event.type !== "comment.created") continue;
        if (commentWinnerSelected) {
          if (isForCampaign(automation, event)) {
            skippedExecutions.push({
              workspaceId: mapping.workspaceId,
              automationId: automation.id,
              externalEventId: event.id,
              dedupeKey: `${automation.id}:${event.id}`,
              status: "SKIPPED",
              reason: COMMENT_ANSWERED_REASON,
            });
          }
          continue;
        }
        const campaignResult = await processCampaignEvent(event, automation, mapping, repository, campaignOptions);
        if (campaignResult.handled) return campaignResult;
        result.skipped += campaignResult.skipped;
        result.failed += campaignResult.failed;
        continue;
      }

      const skippedKey = `${automation.id}:${event.id}`;
      const isWelcome = isWelcomeFlow(automation);
      // The id lets the once-per-automation warning for a regex keyword that no
      // longer compiles name the automation, as the Facebook runner's does.
      const evaluation = evaluateFlow(automation.definition, event, { ...evaluationContext, automationId: automation.id });
      if (evaluation.status === "skipped" && evaluation.reason === NO_MATCH_REASON) continue;
      const someoneElseAnswered = isWelcome
        ? welcomed || welcomedBefore
        : messageAnswered || (welcomed && isDefaultReplyFlow(automation));
      if (evaluation.status === "matched" && someoneElseAnswered) {
        skippedExecutions.push({
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          externalEventId: event.id,
          dedupeKey: skippedKey,
          status: "SKIPPED",
          reason: "another automation answered this message",
        });
        continue;
      }
      if (evaluation.status === "skipped") {
        skippedExecutions.push({
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          externalEventId: event.id,
          dedupeKey: skippedKey,
          status: "SKIPPED",
          reason: evaluation.reason,
        });
        continue;
      }

      if (event.type === "comment.created" && commentWinnerSelected) {
        skippedExecutions.push({
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          externalEventId: event.id,
          dedupeKey: skippedKey,
          status: "SKIPPED",
          reason: COMMENT_ANSWERED_REASON,
        });
        continue;
      }

      // The version before this one filed a welcome under the message as well; a
      // retry goes on with what that one began.
      const turn = isWelcome && !(contact && await repository.getOutboundDelivery(deliveryKeys.classicAction(automation.id, event.id, 0)))
        ? replyId(automation, event, evaluationContext.contactId)
        : event.id;
      const dedupeKey = `${automation.id}:${turn}`;
      // The first action's ledger row is read alongside the claim instead of
      // after it. A ledger row only ever moves forward, so reading it early can
      // at worst reserve a daily slot that executeOutboundDelivery - which
      // stays authoritative - hands back.
      const firstDelivery = options.client && options.tokenEncryptionKey
        ? settle(repository.getOutboundDelivery(deliveryKeys.classicAction(automation.id, turn, 0)))
        : undefined;
      const claimed = await repository.claimExecution({
        workspaceId: mapping.workspaceId,
        automationId: automation.id,
        externalEventId: event.id,
        dedupeKey,
      });
      if (!claimed) {
        // Lost the claim: if that execution already replied (SENT) or is
        // replying right now (PROCESSING under a live lease), it owns the
        // comment's one private reply - lower-priority flows must stay quiet.
        // A SKIPPED/FAILED execution never replied, so the slot stays open,
        // unless its message may have arrived all the same.
        const [existing, first] = await Promise.all([
          repository.getExecution(mapping.workspaceId, dedupeKey),
          firstDelivery,
        ]);
        if (existing?.status === "PROCESSING" && existing.externalEventId === event.id) held = existing;
        if (
          existing?.status === "SENT"
          || existing?.status === "PROCESSING"
          || (first?.ok && mayHaveReachedThem(first.value))
        ) {
          if (event.type === "comment.created") commentWinnerSelected = true;
          else if (!isWelcome) messageAnswered = true;
          else if (existing?.externalEventId === event.id) welcomed = true;
          else welcomedBefore = true;
        }
        continue;
      }
      // Claimed, so this automation owns the comment. A message is answered
      // once something went out (below): an automation at its daily limit, or
      // whose message Meta refuses, leaves it to the next one.
      if (event.type === "comment.created") commentWinnerSelected = true;

      result.matched += 1;

      // "Reply once per person" short-circuit. The claimed execution row is
      // completed as SKIPPED so the activity inbox explains why nothing went out.
      if (
        automation.definition.trigger.type === "comment"
        && automation.definition.trigger.replyOncePerUser
        && event.recipientId
      ) {
        // Classic flows reply through the outbound ledger (v2 campaigns are
        // the ones with participants), so count replies this automation
        // already sent - or is sending - to the person, excluding this
        // event's own rows so a retry of the first reply is not skipped.
        const prior = await repository.countClassicRepliesToRecipient(
          mapping.workspaceId,
          automation.id,
          event.accountId,
          event.recipientId,
          event.id,
        );
        if (prior > 0) {
          await repository.completeExecution(mapping.workspaceId, dedupeKey, {
            status: "SKIPPED",
            reason: "replyOncePerUser is set and this sender already triggered this flow",
          });
          result.skipped += 1;
          continue;
        }
      }

      if (!options.client) {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SKIPPED",
          reason: "Meta delivery is disabled in demo mode",
        });
        result.skipped += 1;
        continue;
      }

      if (!options.tokenEncryptionKey) {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "FAILED",
          reason: "Token encryption key is not configured",
        });
        result.failed += 1;
        continue;
      }

      const templateVars = buildTemplateVars(event, evaluation.matchedKeyword);
    const actionsToSend: ExecutionAction[] = evaluation.actions.map((action) => personalizeAction(action, templateVars));
    const senderId = event.recipientId;
    // One message starts one lead form. When the answer to the message asks
    // for the email, the welcome next to it only says hello.
    const answerAsks = isWelcome && ordered.some((other) =>
      other.definition.version === 1
      && other.definition.emailCapture
      && !isWelcomeFlow(other)
      && !isDefaultReplyFlow(other)
      && matching(other));
    // Email-collection follow-up, after this flow's own actions: the prompt, or
    // with an address in the message or on file the first of the other questions,
    // or the confirmation when there are none. Comment flows are excluded - they
    // may only send a single private reply.
    const capture = automation.definition.trigger.type !== "comment" && senderId && !answerAsks
      ? automation.definition.emailCapture
      : undefined;
    const typedEmail = capture ? extractEmailAddress(event.text) : undefined;
    const leadEmail = capture ? typedEmail ?? contact?.email : undefined;
    // Read while the opening message goes out.
    const finishedBefore = capture && contact?.email
      ? settle(finishedFormBefore(repository, automation, capture, contact, event))
      : undefined;
    let handover: Promise<Settled<void>> | undefined;
    const passLeadOn = async (form: FlowEmailCapture, email: string) => {
      const atIso = new Date().toISOString();
      const person = contact && email === contact.email
        ? contact
        : await repository.captureContactEmail(mapping.workspaceId, event.accountId, senderId!, email, atIso, automation.id);
      handover = settle(handOverLead(repository, mapping, automation, form, {
        contactId: person.id,
        accountId: event.accountId,
        senderId: senderId!,
        email,
        atIso,
        known: !typedEmail,
      }));
    };

    let allActionsDelivered = false;
    let providerMessageId: string | undefined;
    try {
      const { client } = options;
      const connection = metaConnection(mapping.connection, options.tokenEncryptionKey);
      const send = async (index: number, action: ExecutionAction) => {
        const deliveryKey = deliveryKeys.classicAction(automation.id, turn, index);
        let existingDelivery = index === 0 ? firstDelivery : undefined;
        if (index > 0 && senderId) {
          existingDelivery = settle(repository.getOutboundDelivery(deliveryKey));
          if ((await repository.getPersonHolds(mapping.workspaceId, event.accountId, senderId)).optedOut) throw new StoppedMeanwhileError();
        }
        const delivery = await executeActionDelivery(repository, {
          deliveryKey,
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          instagramAccountId: event.accountId,
          recipientId: event.recipientId,
          kind: "CLASSIC_ACTION",
          action,
          claimLeaseMs: options.dispatchLeaseMs ?? DEFAULT_DELIVERY_CLAIM_LEASE_MS,
          timingObserver: options.timingObserver,
          sourceEventTimestamp: event.timestamp,
          // The limit counts people, at their first message: the rest of this
          // reply, and a form somebody started, always go through.
          ...(index === 0 ? { dailySendLimit: automation.definition.dailySendLimit } : {}),
          ...(existingDelivery ? { existingDelivery } : {}),
        }, client, connection);
        if (delivery.status === "SENT" || delivery.status === "UNKNOWN" || delivery.status === "BUSY") {
          if (isWelcome) welcomed = true;
          else messageAnswered = true;
        }
        providerMessageId = requireSentDelivery(delivery, options.finalAttempt) ?? providerMessageId;
      };
      const begun = await firstDelivery;
      const answeredAt = Math.max(event.timestamp, begun?.ok && begun.value?.sentAt ? Date.parse(begun.value.sentAt) : Date.now());
      for (const [index, action] of actionsToSend.entries()) await send(index, action);
      // From here a failure is Linkar's own, and the event is tried again.
      allActionsDelivered = true;
      if (capture && senderId && !(finishedBefore && unwrap(await finishedBefore))) {
        const questions = capture.fields ?? [];
        const replaced = contact?.state === "AWAITING_FIELD" && contact.awaitingAutomationId !== automation.id
          && (!leadEmail || typedEmail || questions.length > 0)
          ? runningForm(contact, automations)
          : null;
        if (contact && replaced) {
          // One form at a time: this one takes over, and the other's owner gets the answers so far.
          await closeLeadForm(repository, mapping, replaced.automation, replaced.capture, contact, contact.awaitingFields ?? [], new Date().toISOString());
        }
        // The lead goes out next to the message below, not after its answer.
        if (leadEmail) await passLeadOn(capture, leadEmail);
        allActionsDelivered = false;
        await send(actionsToSend.length, {
          type: "send_text",
          recipientId: senderId,
          text: renderTemplate(leadEmail ? questions[0]?.question ?? capture.confirmationText : capture.promptText, templateVars),
        });
        allActionsDelivered = true;
        if (handover) unwrap(await handover);
        await openFormQuestion(repository, mapping, automation, contact, event, leadEmail ? questions : null);
      } else if (capture && senderId) {
        // They finished this form before. A sequence that ended early for them, by the 24 hours or a STOP, starts again.
        await enrollNewLeadInSequences(repository, mapping, event.accountId, automation.id, senderId, { onlyAgain: true });
      }
      // Scheduled nudges: rendered now (tokens baked in), delivered later by the
      // worker, which re-checks opt-outs and the 24-hour window. Enqueued before
      // the execution is completed so a queue hiccup retries the whole event -
      // ledger rows and deterministic job IDs make every step idempotent.
      const followUps = automation.definition.version === 1 ? automation.definition.followUps ?? [] : [];
      if (followUps.length > 0 && senderId && automation.definition.trigger.type !== "comment") {
        const followUpJobs: FlowFollowUpJob[] = followUps.map((followUp, index) => ({
          deliveryKey: deliveryKeys.followUp(automation.id, turn, index),
          workspaceId: mapping.workspaceId,
          automationId: automation.id,
          instagramAccountId: event.accountId,
          recipientId: senderId,
          delayMinutes: followUp.delayMinutes,
          reminders: followUps,
          variables: templateVars,
          answeredAt,
          message:
            followUp.buttonLabel && followUp.url
              ? {
                  type: "button" as const,
                  text: renderTemplate(followUp.text, templateVars),
                  buttonLabel: renderTemplate(followUp.buttonLabel!, templateVars),
                  url: followUp.url!,
                }
              : { type: "text" as const, text: renderTemplate(followUp.text, templateVars) },
        }));
        await enqueueFlowFollowUps(followUpJobs);
      }
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "SENT",
        providerMessageId,
      });
      result.sent += 1;
    } catch (error) {
      // Work started next to the messages ends with the job.
      await handover;
      if (error instanceof StoppedMeanwhileError) {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SENT",
          providerMessageId,
          reason: "They asked for no more messages before the whole answer had gone out",
        });
        result.sent += 1;
        continue;
      }
      if (error instanceof DailySendLimitError) {
        await repository.completeExecution(mapping.workspaceId, dedupeKey, {
          status: "SKIPPED",
          reason: DAILY_LIMIT_ERROR,
        });
        result.skipped += 1;
        continue;
      }
      if (allActionsDelivered || findSendDeferral(error)) {
        // A deferral parks the whole event until it may send; it never fails it.
        await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
        throw findSendDeferral(error) ?? retryableAutomationError(error);
      }
      if (error instanceof MetaApiError && error.retryable && !options.finalAttempt) {
        await repository.releaseExecutionClaim(mapping.workspaceId, dedupeKey);
        throw retryableAutomationError(error);
      }
      // Meta would not take the messages, but the address in this one still counts.
      if (capture && typedEmail && !handover) {
        await passLeadOn(capture, typedEmail);
        await handover;
      }
      await repository.completeExecution(mapping.workspaceId, dedupeKey, {
        status: "FAILED",
        reason: error instanceof Error ? error.message : "Meta delivery failed",
      });
      result.failed += 1;
    }
    }
    if (held) throw waitForClaim(held);
  } finally {
    // Who else was left out is known once that reply is.
    if (skippedExecutions.length > 0 && !held) {
      try {
        result.skipped += await repository.recordExecutions(skippedExecutions);
      } catch (error) {
        logger.warn("Failed to persist skipped automation outcomes", {
          eventId: event.id,
          count: skippedExecutions.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return result;
}
