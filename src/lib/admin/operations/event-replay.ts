import "server-only";

import type { Prisma, WebhookEvent } from "@prisma/client";

import { isWithoutFirstMessage } from "@/src/lib/automation/campaign-person";
import { ledgerKeysFor, MAX_CLASSIC_ACTIONS } from "@/src/lib/automation/execution-reconciliation";
import { contactAutomationsPaused } from "@/src/lib/automation/manual-reply";
import { deliveryKeys } from "@/src/lib/automation/outbound-delivery";
import { decodeInteractionPayloadShape } from "@/src/lib/automation/postback";
import { isOptOutCommand } from "@/src/lib/automation/runner";
import { replyIdOf } from "@/src/lib/automation/turn-order";
import type { NormalizedEvent } from "@/src/lib/automation/types";
import { facebookReplyDeliveryKey } from "@/src/lib/facebook/runner";
import type { FacebookNormalizedEvent } from "@/src/lib/facebook/types";
import { MESSAGING_WINDOW_MS } from "@/src/lib/messaging-window";
import { prisma } from "@/src/lib/prisma";
import type { AdminEventStep } from "./types";

/**
 * "Replay event": Linkar handles a stored event again. Only what certainly
 * never reached the person is repeated: the send ledger says Meta refused it,
 * or Linkar never tried. What was sent, or may have been, is left alone.
 */

export const MAX_EVENT_REPLAYS = 3;

type ParticipantStep = "opening" | "public_reply" | "final" | "opt_in" | "recheck";

/**
 * The very rows a replay takes away, chosen when the owner asked for it. The
 * worker removes them right before it handles the event, so nothing is lost
 * when the job never runs, and a second attempt of the job finds nothing left
 * to remove.
 */
export type ReplayRows = {
  runIds: string[];
  deliveryIds: string[];
  participants: Array<{ id: string; step: ParticipantStep }>;
};

const CAMPAIGN_RUN = /^campaign:([^:]+):(.+)$/;
/** Reasons that leave open whether the message arrived. */
const MAY_HAVE_ARRIVED = /ambiguous|may have gone out/i;
/** What a classic automation and a campaign say when the day was full; campaigns used to say the first one too. */
const DAILY_LIMIT = /^daily_send_limit|reached its limit for the day$/;
const COMMENT_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** A tap is the first one, or one of at most ten times that somebody asks again. */
const TAPS = ["opt_in", ...Array.from({ length: 10 }, (_, index) => `recheck:${index + 1}`)];

type StoredEvent = Pick<WebhookEvent, "workspaceId" | "providerEventId" | "eventType" | "payload" | "adminReprocessCount">;

/** The step as the owner reads it, plus what a replay needs to know about it. */
type Step = AdminEventStep & {
  automationId: string;
  /** One event gets one answer; a welcome goes out next to it and does not count. */
  answers: boolean;
  /** Switched on, or a step that runs whether the automation is on or not. */
  live: boolean;
  /** Missing on a step that can't be repeated. */
  redo?: ReplayRows;
};

export type ReplayPlan =
  | { refused: { code: string; message: string } }
  | { refused?: undefined; repeat: Step[]; leave: Step[]; rows: ReplayRows };

const participantFields = {
  id: true, automationId: true, igScopedUserId: true, state: true, openingStatus: true, openingError: true, publicReplyStatus: true, publicReplyError: true,
  finalDeliveryStatus: true, finalDeliveryError: true, followCheckError: true, followCheckedAt: true,
  automation: { select: { name: true, status: true, archivedAt: true, definition: true } },
} satisfies Prisma.AutomationParticipantSelect;
type Participant = Prisma.AutomationParticipantGetPayload<{ select: typeof participantFields }>;

function payloadOf(event: { payload: unknown }): Record<string, unknown> {
  return event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload as Record<string, unknown> : {};
}

const INSTAGRAM_EVENTS = ["comment.created", "message.received", "quick_reply.received", "postback.received", "optin.received", "referral.received", "story_mention.received"];

/** The stored event as the worker takes it, or why it can't be handled again. */
export function storedEvent(record: Pick<StoredEvent, "providerEventId" | "eventType"> & { payload: unknown }):
  | { channel: "facebook"; event: FacebookNormalizedEvent }
  | { channel: "instagram"; event: NormalizedEvent }
  | { refused: { code: string; message: string } } {
  const payload = payloadOf(record);
  // Historical inbox summaries omitted fields and truncated text. Replaying
  // those summaries could change matching or reopen an expired messaging window.
  if (payload.replayVersion !== 1 || typeof payload.timestamp !== "number" || !Number.isFinite(payload.timestamp)) {
    return { refused: { code: "webhook_payload_incomplete", message: "Only a summary of this event was kept, so it can't be replayed." } };
  }
  const text = typeof payload.text === "string" ? payload.text : "";
  const optional = (key: string) => typeof payload[key] === "string" ? payload[key] as string : undefined;
  if (record.eventType === "facebook.comment.created" && typeof payload.pageId === "string" && typeof payload.commentId === "string" && typeof payload.postId === "string") {
    return { channel: "facebook", event: { id: record.providerEventId, pageId: payload.pageId, commentId: payload.commentId, postId: payload.postId, text, senderId: optional("senderId"), senderName: optional("senderName"), timestamp: payload.timestamp } };
  }
  if (typeof payload.accountId === "string" && INSTAGRAM_EVENTS.includes(record.eventType)) {
    return { channel: "instagram", event: { id: record.providerEventId, type: record.eventType as NormalizedEvent["type"], accountId: payload.accountId, text, recipientId: optional("recipientId"), senderUsername: optional("senderUsername"), mediaId: optional("mediaId"), adMediaId: optional("adMediaId"), commentId: optional("commentId"), storyId: optional("storyId"), interactionPayload: optional("interactionPayload"), referral: optional("referral"), attachmentType: optional("attachmentType"), attachmentUrl: optional("attachmentUrl"), timestamp: payload.timestamp } };
  }
  return { refused: { code: "unsupported_webhook_event", message: "This kind of event can't be replayed." } };
}

type Send = { id: string; state: string };

function certainlyNotSent(send: Send): boolean {
  return send.state === "FAILED";
}

function canBeRepeated(step: Pick<Step, "outcome">): boolean {
  return step.outcome === "FAILED" || step.outcome === "PENDING";
}

function outcomeOf(status: string, reason: string | null, sends: Send[]): AdminEventStep["outcome"] {
  if (status === "PROCESSING") return "RUNNING";
  if (sends.some((send) => send.state === "UNKNOWN" || send.state === "CLAIMED")) return "UNKNOWN";
  if (status === "SENT") return "SENT";
  if (status === "FAILED") return MAY_HAVE_ARRIVED.test(reason ?? "") ? "UNKNOWN" : "FAILED";
  // Every other skip was a decision about this event; a full day was not.
  if (status === "SKIPPED") return DAILY_LIMIT.test(reason ?? "") ? "FAILED" : "SKIPPED";
  return "PENDING";
}

/** The button of a campaign message, when the event is a tap on one. */
function campaignButton(payload: Record<string, unknown>) {
  return typeof payload.interactionPayload === "string" ? decodeInteractionPayloadShape(payload.interactionPayload.split(".")[0]) : null;
}

function isLive(automation: { status: string; archivedAt: Date | null }): boolean {
  return automation.status === "ACTIVE" && !automation.archivedAt;
}

/** Whether a campaign answers a tap on this button now (processPendingCampaignInteraction). */
function answersTap(participant: Participant, action: "opt_in" | "recheck"): boolean {
  if (participant.state === "OPENING_SENT") return action === "opt_in";
  if (["OPTED_IN", "FOLLOW_REQUIRED", "FOLLOW_VERIFIED"].includes(participant.state)) return true;
  // The tap itself says that the first message arrived, when nobody wrote that down.
  if (action === "opt_in" && isWithoutFirstMessage(participant)) return participant.state !== "EXPIRED" || isLive(participant.automation);
  // A conversation that ended opens again, as long as the link never went out.
  if (participant.openingStatus !== "SENT" || participant.finalDeliveryStatus === "SENT") return false;
  return participant.state === "FAILED" || (participant.state === "EXPIRED" && isLive(participant.automation));
}

/**
 * A campaign writes to a person once, unless it is set to answer every comment
 * (campaign-person.ts). When their turn went to another comment, a replay of
 * this one would be a second message.
 */
async function turnWentElsewhere(client: typeof prisma, record: StoredEvent, participant: Participant): Promise<string | null> {
  const { accountId, recipientId } = payloadOf(record);
  const definition = participant.automation.definition as { trigger?: { replyOncePerUser?: boolean } } | null;
  if (participant.openingStatus === "SENT" || definition?.trigger?.replyOncePerUser === false || typeof recipientId !== "string") return null;
  const others = await client.automationParticipant.findMany({
    where: {
      automationId: participant.automationId, id: { not: participant.id },
      OR: [
        { oncePerPersonKey: `${participant.automationId}:${recipientId}` },
        { instagramAccountId: String(accountId), igScopedUserId: recipientId, openingStatus: "SENT" },
      ],
    },
    select: { openingStatus: true },
  });
  if (!others.length) return null;
  return `${quoted(participant.automation.name)} writes to each person once, and this person ${others.some((other) => other.openingStatus === "SENT")
    ? "has its message already, for another comment."
    : "has commented again since. Replay that comment instead."}`;
}

/** What every automation did with the event so far. */
async function readSteps(client: typeof prisma, record: StoredEvent): Promise<{ steps: Step[]; deadButton: boolean; elsewhere: string | null }> {
  const payload = payloadOf(record);
  const eventId = record.providerEventId;
  const isComment = typeof payload.commentId === "string" && typeof payload.accountId === "string";
  const tapped = campaignButton(payload);
  const person = typeof payload.recipientId === "string" ? payload.recipientId : null;
  const [automations, participant, contact] = await Promise.all([
    client.automation.findMany({ where: { workspaceId: record.workspaceId }, select: { id: true } }),
    isComment
      ? client.automationParticipant.findUnique({ where: { workspaceId_instagramAccountId_sourceCommentId: { workspaceId: record.workspaceId, instagramAccountId: String(payload.accountId), sourceCommentId: String(payload.commentId) } }, select: participantFields })
      : tapped ? client.automationParticipant.findFirst({ where: { id: tapped.participantId, workspaceId: record.workspaceId }, select: participantFields }) : null,
    person && !isComment
      ? client.automationContact.findUnique({ where: { workspaceId_instagramAccountId_igScopedUserId: { workspaceId: record.workspaceId, instagramAccountId: String(payload.accountId), igScopedUserId: person } }, select: { id: true } })
      : null,
  ]);
  const followPrompt = `follow_prompt:${eventId}`;
  const notice = `cooldown_notice:${eventId}`;
  const campaignActions = ["opening_reply", "public_reply", "final_delivery", followPrompt, notice, ...["follow_check", "direct_delivery"].flatMap((kind) => TAPS.map((tap) => `${kind}:${tap}`))];
  // By key: only that index finds the runs of one event in a busy workspace.
  const runs = await client.automationExecution.findMany({
    where: {
      workspaceId: record.workspaceId,
      externalEventId: eventId,
      dedupeKey: { in: [
        ...automations.flatMap(({ id }) => [
          ...["", ":email-reply", ":field-answer", ":campaign:configuration"].map((step) => `${id}:${eventId}${step}`),
          // A welcome is filed under the person (replyId in turn-order.ts).
          ...[contact?.id, person].flatMap((who) => who && !isComment ? [`${id}:first-contact:${who}`] : []),
        ]),
        ...(participant ? campaignActions.map((action) => `campaign:${participant.id}:${action}`) : []),
      ] },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, automationId: true, externalEventId: true, dedupeKey: true, status: true, reason: true, automation: { select: { name: true, status: true, archivedAt: true, definition: true } } },
  });

  const keysOf = (run: (typeof runs)[number]): string[] => {
    const keyAt = ledgerKeysFor(run);
    const keys = keyAt ? Array.from({ length: MAX_CLASSIC_ACTIONS }, (_, index) => keyAt(index)).filter((key) => key !== null) : [];
    return run.dedupeKey === `${run.automationId}:${eventId}` ? [...keys, facebookReplyDeliveryKey(run.automationId, eventId)] : keys;
  };
  const participantKey = (action: string) => deliveryKeys.campaignAction(participant?.id ?? "", action);
  const keys = [
    ...runs.flatMap(keysOf),
    ...(participant ? ["opening_reply", "public_reply", "final_delivery", followPrompt].map(participantKey) : []),
  ];
  const ledger = new Map((keys.length
    ? await client.outboundDelivery.findMany({ where: { workspaceId: record.workspaceId, deliveryKey: { in: keys } }, select: { id: true, deliveryKey: true, state: true } })
    : []).map((send) => [send.deliveryKey, send]));

  const steps: Step[] = [];
  for (const run of runs) {
    // A campaign's steps are read from the person's own record, below.
    if (CAMPAIGN_RUN.test(run.dedupeKey)) continue;
    const sends = keysOf(run).flatMap((key) => ledger.get(key) ?? []);
    const setup = run.dedupeKey === `${run.automationId}:${eventId}:campaign:configuration`;
    const reply = replyIdOf(run) !== null;
    const outcome = outcomeOf(run.status, run.reason, sends);
    const definition = run.automation.definition as { version?: number; trigger?: { type?: string } } | null;
    steps.push({
      automationId: run.automationId,
      automation: run.automation.name,
      step: reply ? "Reply" : setup ? "Campaign" : "Form",
      outcome,
      reason: outcome === "SENT" ? null : run.reason,
      answers: definition?.trigger?.type !== "first_contact",
      live: isLive(run.automation),
      ...(reply || setup ? { redo: { runIds: [run.id], deliveryIds: sends.filter(certainlyNotSent).map((send) => send.id), participants: [] } } : {}),
    });
  }
  if (!participant) return { steps, deadButton: Boolean(tapped), elsewhere: null };

  const campaignRuns = runs.filter((run) => run.dedupeKey.startsWith(`campaign:${participant.id}:`));
  const runOf = (action: string) => campaignRuns.find((run) => run.dedupeKey === `campaign:${participant.id}:${action}`);
  const campaignStep = (step: string, action: string, status: string, reason: string | null, undo: ParticipantStep, runIds?: string[]): Step => {
    const run = runOf(action);
    const send = ledger.get(participantKey(action));
    const outcome = outcomeOf(run?.status === "PROCESSING" ? "PROCESSING" : status, reason, send ? [send] : []);
    return {
      automationId: participant.automationId,
      automation: participant.automation.name,
      step,
      outcome,
      reason: outcome === "SENT" ? null : reason,
      answers: true,
      // A tap is answered also when the campaign was paused after the first message.
      live: !isComment || isLive(participant.automation),
      redo: { runIds: runIds ?? (run ? [run.id] : []), deliveryIds: send && certainlyNotSent(send) ? [send.id] : [], participants: [{ id: participant.id, step: undo }] },
    };
  };

  if (isComment) {
    const failedEarly = participant.state === "FAILED" && participant.openingStatus === "PENDING";
    const opening = campaignStep("First message", "opening_reply", failedEarly ? "FAILED" : participant.openingStatus, participant.openingError, "opening");
    steps.push(opening);
    if (participant.publicReplyStatus !== "SKIPPED" || participant.publicReplyError) {
      const publicReply = campaignStep("Public reply", "public_reply", participant.publicReplyStatus, participant.publicReplyError, "public_reply");
      // Once the conversation is over, the campaign no longer posts under the comment.
      const over = ["LINK_SENT", "EXPIRED", "FAILED"].includes(participant.state) && !canBeRepeated(opening);
      steps.push(over ? { ...publicReply, redo: undefined } : publicReply);
    }
    return { steps, deadButton: false, elsewhere: opening.outcome === "UNKNOWN" ? null : await turnWentElsewhere(client, record, participant) };
  }

  if (participant.followCheckedAt?.getTime() === payload.timestamp && participant.state !== "FOLLOW_REQUIRED") {
    steps.push(campaignStep("Message with the link", "final_delivery", participant.finalDeliveryStatus, participant.finalDeliveryError, "final"));
    return { steps, deadButton: false, elsewhere: null };
  }
  const actionOf = (run: (typeof runs)[number]) => CAMPAIGN_RUN.exec(run.dedupeKey)?.[2] ?? "";
  // Without a follower check the link goes out right after the tap. This run
  // counts as sent whatever became of the link, so only an unfinished one tells.
  const cutShort = campaignRuns.find((run) => actionOf(run).startsWith("direct_delivery:") && run.status !== "SENT");
  if (cutShort) steps.push(campaignStep("Message with the link", actionOf(cutShort), cutShort.status, cutShort.reason, "opt_in"));
  const check = campaignRuns.find((run) => actionOf(run).startsWith("follow_check:"));
  if (check) {
    const prompt = runOf(followPrompt);
    steps.push(campaignStep(
      "Follower check", followPrompt,
      prompt?.status ?? check.status, prompt?.reason ?? participant.followCheckError ?? participant.finalDeliveryError,
      check.dedupeKey.endsWith(":opt_in") ? "opt_in" : "recheck",
      [check.id, ...(prompt ? [prompt.id] : [])],
    ));
  }
  const waited = runOf(notice);
  if (waited) steps.push({ ...campaignStep("Notice to wait a moment", notice, waited.status, waited.reason, "recheck"), redo: undefined });
  return { steps, deadButton: !check && !waited && !cutShort && !(tapped && answersTap(participant, tapped.action)), elsewhere: null };
}

function quoted(name: string): string {
  return `“${name}”`;
}

/** Things that would make the worker stay silent: said now, instead of "done" with nothing sent. */
async function whatStopsIt(client: typeof prisma, record: StoredEvent): Promise<{ code: string; message: string } | null> {
  const workspace = await client.workspace.findUnique({ where: { id: record.workspaceId }, select: { status: true } });
  if (workspace?.status !== "ACTIVE") return { code: "workspace_inactive", message: "This workspace is not active, so nothing would be sent." };
  if (record.adminReprocessCount >= MAX_EVENT_REPLAYS) return { code: "reprocess_limit_reached", message: `This event was replayed ${MAX_EVENT_REPLAYS} times already.` };
  const stored = storedEvent(record);
  if ("refused" in stored) return stored.refused;
  const connected = stored.channel === "facebook"
    ? await client.facebookPageConnection.findFirst({ where: { workspaceId: record.workspaceId, pageId: stored.event.pageId, status: "CONNECTED" }, select: { planLimitedAt: true } })
    : await client.instagramConnection.findFirst({ where: { workspaceId: record.workspaceId, igUserId: stored.event.accountId, status: "CONNECTED" }, select: { planLimitedAt: true } });
  if (!connected) return { code: "account_not_connected", message: "The account this event came to is not connected. Reconnect it first, then replay." };
  if (connected.planLimitedAt) return { code: "account_over_limit", message: "The customer's plan has no room for this account, so nothing is answered there. Make room for it first, then replay." };
  if (stored.channel === "facebook") return null;

  const { event } = stored;
  const person = event.recipientId ? { workspaceId: record.workspaceId, instagramAccountId: event.accountId, igScopedUserId: event.recipientId } : null;
  const [contact, optOut] = person ? await Promise.all([
    client.automationContact.findUnique({ where: { workspaceId_instagramAccountId_igScopedUserId: person }, select: { suppressedAt: true, automationsPausedUntil: true, state: true, lastInboundAt: true } }),
    client.messagingOptOut.findUnique({ where: { workspaceId_instagramAccountId_igScopedUserId: person }, select: { optedOutAt: true } }),
  ]) : [null, null];
  const typed = event.type === "message.received" || event.type === "quick_reply.received";
  if (contact?.suppressedAt || optOut || (typed && isOptOutCommand(event.text))) return { code: "contact_opted_out", message: "This person asked not to be messaged." };
  const comment = event.type === "comment.created";
  const until = comment ? event.timestamp + COMMENT_WINDOW_MS : Math.max(event.timestamp, contact?.lastInboundAt?.getTime() ?? 0) + MESSAGING_WINDOW_MS;
  if (Date.now() > until) {
    return { code: "reply_window_closed", message: `Instagram only allows an answer within ${comment ? "7 days of a comment" : "24 hours of the person's last message"}. That time is over.` };
  }
  const takenOver = contactAutomationsPaused(contact ? { automationsPausedUntil: contact.automationsPausedUntil?.toISOString() } : null, event.timestamp)
    || (person !== null && await client.automationParticipant.count({ where: { ...person, pausedAt: { not: null } }, take: 1 }) > 0);
  if (takenOver) return { code: "conversation_paused", message: "Someone on the customer's team has taken over this conversation, so automations stay silent." };
  if (typed && (contact?.state === "AWAITING_EMAIL" || contact?.state === "AWAITING_FIELD")) {
    return { code: "contact_in_form", message: "This person is answering the questions of a form right now, and an older message would count as their answer." };
  }
  return null;
}

/** What a replay of this event would repeat and leave alone, or why there is nothing to replay. */
export async function planEventReplay(record: StoredEvent, client: typeof prisma = prisma): Promise<{ plan: ReplayPlan; steps: AdminEventStep[] }> {
  const [{ steps: all, deadButton, elsewhere }, stopped] = await Promise.all([readSteps(client, record), whatStopsIt(client, record)]);
  const steps = all.map(({ automation, step, outcome, reason }) => ({ automation, step, outcome, reason }));
  const refuse = (code: string, message: string) => ({ plan: { refused: { code, message } }, steps });
  if (stopped) return refuse(stopped.code, stopped.message);
  if (all.some((step) => step.outcome === "RUNNING")) return refuse("event_in_progress", "This event is being handled right now. Look again in half an hour.");
  if (elsewhere) return refuse("answered_elsewhere", elsewhere);

  const answered = all.filter((step) => step.answers && (step.outcome === "SENT" || step.outcome === "UNKNOWN"));
  const open = all.filter(canBeRepeated);
  const byAnother = (step: Step) => answered.find((other) => other.automationId !== step.automationId);
  const repeat = open.filter((step) => step.redo && step.live && !(step.answers && byAnother(step)));
  if (!repeat.length) {
    const unknown = answered.find((step) => step.outcome === "UNKNOWN");
    if (unknown) return refuse("outcome_unknown", `Meta never confirmed whether the message of ${quoted(unknown.automation)} arrived. It may have, so it is not sent again.`);
    if (answered[0]) return refuse("already_answered", `${quoted(answered[0].automation)} answered this event already, so nothing is sent again.`);
    const off = open.find((step) => step.redo && !step.live);
    if (off) return refuse("automation_off", `${quoted(off.automation)} is switched off. Turn it on first, then replay.`);
    if (open[0]) return refuse("step_not_repeatable", `${quoted(open[0].automation)} was past this step, or took the message as an answer to its form. That can't be replayed.`);
    if (deadButton) return refuse("conversation_over", "The campaign conversation this button belongs to is over, so nothing would be sent.");
  }
  // Nobody was answered: automations that passed on the event are asked again too.
  const redo = (repeat.length ? repeat : all.filter((step) => step.outcome === "SKIPPED")).flatMap((step) => step.redo ?? []);
  return {
    plan: {
      repeat,
      leave: all.filter((step) => !repeat.includes(step)),
      rows: { runIds: redo.flatMap((rows) => rows.runIds), deliveryIds: redo.flatMap((rows) => rows.deliveryIds), participants: redo.flatMap((rows) => rows.participants) },
    },
    steps,
  };
}

/** The plan in plain sentences, for the dialog and the answer. */
export function replaySentences(plan: Exclude<ReplayPlan, { refused: object }>): string[] {
  const words = (step: Step) => `${quoted(step.automation)}, ${step.step.toLowerCase()}`;
  const list = (steps: Step[]) => steps.map(words).join("; ");
  const sent = plan.leave.filter((step) => step.outcome === "SENT");
  const unknown = plan.leave.filter((step) => step.outcome === "UNKNOWN");
  return [
    plan.repeat.length ? `Tried again: ${list(plan.repeat)}.` : "No automation has answered this event. The ones that are on now get their turn.",
    ...(sent.length ? [`Left alone, already sent: ${list(sent)}.`] : []),
    ...(unknown.length ? [`Left alone, may have arrived: ${list(unknown)}.`] : []),
  ];
}

/** Where a conversation goes back to, and only from a state in which nothing was sent. */
const SET_BACK: Record<ParticipantStep, { from: Prisma.AutomationParticipantWhereInput; to: Prisma.AutomationParticipantUpdateManyMutationInput }> = {
  opening: { from: { state: { in: ["FAILED", "COMMENT_MATCHED", "EXPIRED"] }, openingStatus: { not: "SENT" } }, to: { state: "COMMENT_MATCHED", openingStatus: "PENDING", openingError: null, finalDeliveryError: null } },
  public_reply: { from: { publicReplyStatus: { not: "SENT" } }, to: { publicReplyStatus: "PENDING", publicReplyError: null } },
  final: { from: { state: { in: ["FAILED", "FOLLOW_VERIFIED", "EXPIRED"] }, finalDeliveryStatus: { not: "SENT" } }, to: { state: "FOLLOW_VERIFIED", finalDeliveryStatus: "PENDING", finalDeliveryError: null } },
  opt_in: { from: { state: "FAILED" }, to: { state: "OPTED_IN", followCheckError: null, finalDeliveryError: null } },
  recheck: { from: { state: "FAILED" }, to: { state: "FOLLOW_REQUIRED", followCheckError: null, finalDeliveryError: null } },
};

/**
 * Makes room for the steps a replay repeats, in the worker, right before the
 * event is handled. The send ledger decides: a row goes only while it still
 * says that nothing was sent, and a row that stays stops a second send.
 */
export async function reopenForReplay(rows: ReplayRows, client: typeof prisma = prisma): Promise<void> {
  await client.$transaction([
    client.outboundDelivery.deleteMany({ where: { id: { in: rows.deliveryIds }, state: "FAILED", providerMessageId: null } }),
    client.automationExecution.deleteMany({ where: { id: { in: rows.runIds }, status: { not: "PROCESSING" }, providerMessageId: null } }),
    ...rows.participants.map(({ id, step }) => client.automationParticipant.updateMany({
      where: { id, ...SET_BACK[step].from },
      data: SET_BACK[step].to,
    })),
  ]);
}
