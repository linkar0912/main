import type { AutomationParticipantRecord, ParticipantState } from "../repository";

/**
 * Wire shape returned by GET /api/automations/[id]/activity for a single
 * participant. Kept narrow (a `Pick` of the underlying record) so the
 * activity dashboard only sees the fields it actually renders.
 *
 * Both the API route (source of truth) and the activity dashboard
 * component import this type to keep the contract in one place.
 */
export type ParticipantActivitySummary = Pick<
  AutomationParticipantRecord,
  | "id"
  | "state"
  | "sourceMediaSnapshot"
  | "matchedKeyword"
  | "followStatus"
  | "followCheckedAt"
  | "publicReplyStatus"
  | "publicReplyError"
  | "openingStatus"
  | "openingError"
  | "finalDeliveryStatus"
  | "finalDeliveryError"
  | "finalDeliveredAt"
  | "deliveryClickedAt"
  | "variantLabel"
  | "createdAt"
> & {
  /** Public Instagram handle captured from the matching comment webhook. */
  instagramUsername?: string;
  /** Instagram gave no answer to whether they follow, which is where it stopped. */
  followCheckFailed?: boolean;
  /** They tapped the button, also when their 24 hours have ended since. */
  optedIn?: boolean;
};

/**
 * How far people got in a campaign: `comments` matched, by `commented`
 * different people, and how many of those people reached each later step.
 */
export type ParticipantFunnelSummary = {
  comments: number;
  commented: number;
  openingSent: number;
  optedIn: number;
  followed: number;
  linkSent: number;
  clicked: number;
};

// Funnel classification sets. These are the source of truth used by both the
// in-memory `computeFunnelSummary` here and the Prisma `countParticipantFunnel`
// query - sharing the constants keeps the two paths from drifting if a state
// (e.g. CANCELLED) is ever added to the enum.
export const OPTED_IN_OR_LATER_STATES = new Set<ParticipantState>([
  "OPTED_IN",
  "FOLLOW_REQUIRED",
  "FOLLOW_VERIFIED",
  "LINK_SENT",
]);
export const FOLLOWED_STATES = new Set<ParticipantState>(["FOLLOW_VERIFIED", "LINK_SENT"]);

type FunnelFacts = Pick<
  AutomationParticipantRecord,
  "state" | "openingStatus" | "messagingWindowExpiresAt" | "followStatus" | "finalDeliveryStatus" | "deliveryClickedAt"
>;

/**
 * The steps one person reached. The state alone does not tell: it moves on to
 * EXPIRED a day after they tapped. What is read here stays, and each step
 * includes the ones after it. `countParticipantFunnel` in prisma.ts has the
 * same rules in SQL.
 */
export function reachedSteps(participant: FunnelFacts) {
  const clicked = Boolean(participant.deliveryClickedAt);
  const linkSent = clicked || participant.finalDeliveryStatus === "SENT";
  const followed = linkSent || participant.followStatus === true || FOLLOWED_STATES.has(participant.state);
  // Their 24 hours start with the tap.
  const optedIn = followed || Boolean(participant.messagingWindowExpiresAt) || OPTED_IN_OR_LATER_STATES.has(participant.state);
  const openingSent = optedIn || participant.openingStatus === "SENT";
  return { openingSent, optedIn, followed, linkSent, clicked };
}

/** The funnel over a list of participants, counting each person once per step. */
export function computeFunnelSummary(
  participants: (FunnelFacts & Pick<AutomationParticipantRecord, "id" | "igScopedUserId">)[],
): ParticipantFunnelSummary {
  const steps = { commented: new Set(), openingSent: new Set(), optedIn: new Set(), followed: new Set(), linkSent: new Set(), clicked: new Set() };
  for (const participant of participants) {
    const reached = { commented: true, ...reachedSteps(participant) };
    for (const step of Object.keys(steps) as (keyof typeof steps)[]) {
      if (reached[step]) steps[step].add(participant.igScopedUserId ?? participant.id);
    }
  }
  return {
    comments: participants.length,
    commented: steps.commented.size,
    openingSent: steps.openingSent.size,
    optedIn: steps.optedIn.size,
    followed: steps.followed.size,
    linkSent: steps.linkSent.size,
    clicked: steps.clicked.size,
  };
}
