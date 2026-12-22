import type { SeoTopic } from "./types";

export type MetaRule = { text: string; sources: readonly { label: string; href: string }[] };

/** The day the rules below were last compared with Meta's own pages. Do that again before changing it. */
export const META_RULES_CHECKED = "2026-12-23";

/** The pages of Meta's that state the rules. */
export const metaRuleSources = {
  privateReplies: {
    label: "Meta’s page on private replies",
    href: "https://developers.facebook.com/docs/instagram-platform/private-replies/",
  },
  messaging: {
    label: "Meta’s page on sending messages",
    href: "https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api/",
  },
  spam: {
    label: "Meta’s spam rules",
    href: "https://transparency.meta.com/policies/community-standards/spam/",
  },
} as const;
const { privateReplies, messaging, spam } = metaRuleSources;

/**
 * What Instagram itself allows, per kind of conversation, in numbers. The
 * Facebook guides answer in public, where no time limit applies, and the
 * insights guides are about reading results, so neither has a rule here.
 */
export const metaRules: Partial<Record<SeoTopic, MetaRule>> = {
  comments: {
    text: "One private reply per comment, sent within seven days of it. During a live video it has to go out before the broadcast ends. If the person writes back, you may keep messaging them for 24 hours after their answer.",
    sources: [privateReplies],
  },
  messages: {
    text: "A business may only message people who wrote to it first, as a rule for 24 hours after their latest message. Each new message from them starts the time again. Linkar checks this before every later message and skips the ones that would come too late.",
    sources: [messaging],
  },
  stories: {
    text: "The person has to come to you first. Linkar treats a reply to your Story and a mention of your account like a message from them, and writes to them only within 24 hours of their latest one. If they answer, the time starts again.",
    sources: [messaging],
  },
  leads: {
    text: "Your questions have to fit into Instagram’s time limit: 24 hours after the person’s latest message, and every answer starts it again. A form somebody left halfway cannot be picked up by a reminder two days later, so ask the most useful question first.",
    sources: [messaging],
  },
  followers: {
    text: "Instagram allows one private reply per comment, within seven days, and more messages for 24 hours after the person answers. Its owner Meta also counts it as spam to demand a follow in return for something you promised.",
    sources: [privateReplies, spam],
  },
  team: {
    text: "The time limit applies to people as well: from Linkar’s inbox your team can answer for 24 hours after the customer’s latest message. After that the customer has to write again, or you answer in the Instagram app. So look at handed-over chats every day.",
    sources: [messaging],
  },
};
