import { z } from "zod";
import type { FlowDefinition, FlowDefinitionV1, FlowDefinitionV2, FlowSchedule } from "./types";
import { findPublicUrlShortenerLinks, isSafeOutboundUrl, publicUrlShortenerMessage } from "../security/outbound-url";
import { validateDefinitionForTarget, type ChannelDescriptor, type ChannelValidationIssue } from "./channels/registry";
import { describeRegexKeyword, MAX_REGEX_KEYWORD_LENGTH, type RegexRefusalReason } from "./match";

// Save-time bounds. They keep one automation from costing the shared worker
// seconds of CPU per event. Stored definitions are never re-parsed on the
// worker or dashboard read paths, so automations saved before these bounds
// keep running and only have to fit when they are next saved or switched on.
// The exception is a regex keyword the matcher cannot compile: such an
// automation keeps running but never matches until the pattern is fixed (its
// skips read "regex pattern not supported", and
// scripts/check-regex-keywords.ts lists the ones still switched on).
export const MAX_KEYWORD_LENGTH = 100;
export const MAX_KEYWORDS = 50;
export const MAX_MEDIA_IDS = 100;
const MAX_CONDITIONS = 10;

const keyword = z
  .string()
  .trim()
  .min(1)
  .max(MAX_KEYWORD_LENGTH, `Keep each keyword to ${MAX_KEYWORD_LENGTH} characters or fewer`);
const keywordList = z.array(keyword).max(MAX_KEYWORDS, `Use ${MAX_KEYWORDS} keywords or fewer`);
const mediaIdList = <T extends z.ZodType>(item: T) =>
  z.array(item).max(MAX_MEDIA_IDS, `Choose ${MAX_MEDIA_IDS} posts or fewer`);
const keywordMode = z.enum(["any", "all", "exact", "regex", "contains"]).optional();

/** What to tell the customer about a regex keyword the matcher cannot run, by reason. */
const REGEX_REFUSAL_MESSAGES: Record<RegexRefusalReason, string> = {
  too_long: `Keep each pattern to ${MAX_REGEX_KEYWORD_LENGTH} characters or fewer`,
  too_large: "This pattern is too big once its repeats are counted. Use smaller repeat numbers, such as {0,20} instead of {0,150}, or fewer alternatives",
  lookaround: "This pattern uses a lookaround, such as (?=...) or (?<!...), which the matcher does not support",
  backreference: "This pattern uses a backreference, such as \\1, which the matcher does not support",
  inline_flags: "This pattern uses inline flags, such as (?i), which the matcher does not support. Matching already ignores case",
  unsupported_escape: "This pattern uses an escape the matcher does not support, such as \\p{...}",
  duplicate_name: "Two groups in this pattern share a name. Give each named group its own name",
  syntax: "This pattern is not a valid regular expression. Check its brackets, parentheses and repeats",
};

// Zod runs a refine even after .url() fails, so each refine checks the value
// parses first: new URL() on a bad link would throw a TypeError (a 500)
// instead of reporting the field.
const link = z
  .string()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "Links must use http or https");

const isoDatetime = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "Must be an ISO datetime");

const scheduleSchema = z
  .object({
    startsAt: isoDatetime.optional(),
    endsAt: isoDatetime.optional(),
  })
  .refine(
    (schedule) => schedule.startsAt !== undefined || schedule.endsAt !== undefined,
    "Schedules need at least one bound",
  )
  .refine(
    (schedule) =>
      !schedule.startsAt || !schedule.endsAt || Date.parse(schedule.startsAt) < Date.parse(schedule.endsAt),
    "Schedule start must be before its end",
  );

function normalizeSchedule(schedule: FlowSchedule | undefined): FlowSchedule | undefined {
  if (!schedule) return undefined;
  const normalized: FlowSchedule = {};
  if (schedule.startsAt) normalized.startsAt = new Date(schedule.startsAt).toISOString();
  if (schedule.endsAt) normalized.endsAt = new Date(schedule.endsAt).toISOString();
  return normalized;
}

const commentTrigger = z.object({
  type: z.literal("comment"),
  match: z.enum(["keyword", "any"]),
  keywords: keywordList,
  mediaIds: mediaIdList(z.string().trim()),
  mode: keywordMode,
  phrase: z.boolean().optional(),
  // Each negative keyword is bounded to 80 chars; total list capped at 20 entries.
  negativeKeywords: z.array(z.string().trim().max(80)).max(20).optional(),
  // Reply override per media id; key capped to 120, value to 500 chars.
  replyPerMedia: z
    .record(z.string().trim().min(1).max(120), z.string().trim().min(1).max(500))
    .optional(),
  replyOncePerUser: z.boolean().optional(),
});

const messageTrigger = z.object({
  type: z.literal("message"),
  match: z.enum(["keyword", "any"]),
  keywords: keywordList,
  mode: keywordMode,
});

const referralTrigger = z.object({ type: z.literal("referral") });
const optinTrigger = z.object({ type: z.literal("optin") });
const firstContactTrigger = z.object({ type: z.literal("first_contact") });
const storyMentionTrigger = z.object({ type: z.literal("story_mention") });
const storyReplyTrigger = z.object({
  type: z.literal("story_reply"),
  match: z.enum(["keyword", "any"]),
  keywords: keywordList,
  mode: keywordMode,
});

// DM email collection: the runner sends `promptText` after the flow's actions, waits
// for the person's next message, and either stores it as their email (replying with
// `confirmationText`) or asks again with `retryText` within a small retry budget.
const emailCaptureSchema = z.object({
  promptText: z.string().trim().min(1).max(500),
  retryText: z.string().trim().min(1).max(500).optional(),
  confirmationText: z.string().trim().min(1).max(500),
  // Optional fulfillment email delivered to the lead once their address is stored.
  delivery: z
    .object({
      subject: z.string().trim().min(1).max(200),
      message: z.string().trim().min(1).max(1_000),
      linkUrl: link.optional(),
      linkLabel: z.string().trim().min(1).max(80).optional(),
      replyTo: z.string().trim().max(254).email("Enter a full email address for the answers").optional(),
    })
    .superRefine((delivery, context) => {
      if (delivery.linkLabel && !delivery.linkUrl) {
        context.addIssue({
          code: "custom",
          path: ["linkLabel"],
          message: "A button label needs a link URL",
        });
      }
    })
    .optional(),
  // Outbound lead webhook (Zapier/Make/n8n): receives the captured email as JSON.
  // Unlike `link` (which only ever renders for the recipient) this URL is fetched by
  // the server, so it must not resolve to the host's own network.
  notifyUrl: link
    .refine(isSafeOutboundUrl, "Webhook URL must be a public http(s) address")
    .optional(),
  // Follow-up questions asked after the email (answers stored on the contact).
  fields: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(40),
        question: z.string().trim().min(1).max(300),
        kind: z.enum(["text", "email", "phone", "number"]).optional(),
        exitKeywords: z.array(keyword).max(10).optional(),
      }),
    )
    .max(5)
    .optional(),
  // Polite early exit when an answer hits a field's exit keywords.
  exitText: z.string().trim().min(1).max(500).optional(),
})
.superRefine((capture, context) => {
  if (capture.fields && new Set(capture.fields.map((field) => field.id)).size !== capture.fields.length) {
    context.addIssue({ code: "custom", path: ["fields"], message: "Field IDs must be unique" });
  }
});

const condition = z.discriminatedUnion("type", [
  z.object({ type: z.literal("contains_keyword"), keywords: keywordList.min(1) }),
  z.object({ type: z.literal("media_is"), mediaIds: mediaIdList(z.string().trim()).min(1) }),
]);

const action = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("private_reply"),
    text: z.string().trim().min(1).max(1_000),
    textVariants: z.array(z.string().trim().min(1).max(1_000)).max(4).optional(),
  }),
  z.object({ type: z.literal("send_text"), text: z.string().trim().min(1).max(1_000) }),
  z.object({ type: z.literal("send_link"), text: z.string().trim().min(1).max(1_000), url: link }),
  z.object({
    type: z.literal("send_button"),
    text: z.string().trim().min(1).max(1_000),
    buttonLabel: z.string().trim().min(1).max(80),
    url: link,
  }),
  z.object({
    type: z.literal("send_image"),
    // Meta fetches the image server-side, so the URL must be publicly reachable.
    imageUrl: link.refine(isSafeOutboundUrl, "Image URL must be a public http(s) address"),
    caption: z.string().trim().min(1).max(1_000).optional(),
  }),
  z.object({
    type: z.literal("quick_replies"),
    text: z.string().trim().min(1).max(1_000),
    // The builder always submits four chip slots and leaves the unused ones
    // blank, so empty entries are expected here and dropped by normalizeV1.
    // Instagram renders at most four chips and truncates past 20 characters -
    // the simulator warns about the latter rather than blocking the save, so
    // the bound here only has to stop obviously-wrong input.
    replies: z
      .array(z.string().trim().max(80))
      .max(4)
      .refine((replies) => replies.some((reply) => reply.length > 0), "Quick replies need at least one chip"),
  }),
]);

// Timed nudges after a DM flow fires. Comment flows are excluded - a private
// reply alone does not open Meta's 24-hour messaging window, so scheduling a
// later nudge there would mostly fail at send time.
const followUpText = z.string().trim().min(1).max(1_000);
const followUpsSchema = z
  .array(
    z.object({
      delayMinutes: z.number().int().min(1).max(10_080),
      text: followUpText,
      buttonLabel: z.string().trim().min(1).max(80).optional(),
      url: link.optional(),
    })
      .refine(
        (followUp) => !followUp.buttonLabel || Boolean(followUp.url),
        { path: ["buttonLabel"], message: "A button label needs a URL" },
      ),
  )
  .max(2)
  .optional();

const flowV1Schema = z
  .object({
    version: z.literal(1),
    trigger: z.discriminatedUnion("type", [
      commentTrigger,
      messageTrigger,
      referralTrigger,
      optinTrigger,
      firstContactTrigger,
      storyMentionTrigger,
      storyReplyTrigger,
    ]),
    conditions: z.array(condition).max(MAX_CONDITIONS, `Use ${MAX_CONDITIONS} conditions or fewer`),
    actions: z.array(action).min(1).max(3),
    dailySendLimit: z.number().int().min(1).max(1_000).optional(),
    schedule: scheduleSchema.optional(),
    emailCapture: emailCaptureSchema.optional(),
    followUps: followUpsSchema,
  })
  .superRefine((flow, context) => {
    if (flow.trigger.type === "comment" || flow.trigger.type === "message") {
      if (flow.trigger.match === "keyword" && flow.trigger.keywords.length === 0) {
        context.addIssue({
          code: "custom",
          path: ["trigger", "keywords"],
          message: "Keyword triggers need at least one keyword",
        });
      }

      if (flow.trigger.match === "any" && flow.trigger.keywords.length > 0) {
        context.addIssue({
          code: "custom",
          path: ["trigger", "keywords"],
          message: flow.trigger.type === "comment"
            ? "Any-comment triggers cannot include keywords"
            : "Any-message triggers cannot include keywords",
        });
      }
    }

    if (
      (flow.trigger.type === "comment" || flow.trigger.type === "message" || flow.trigger.type === "story_reply")
      && flow.trigger.mode === "regex"
    ) {
      flow.trigger.keywords.forEach((pattern, index) => {
        // Over-long patterns already fail the keyword length check above.
        if (pattern.length > MAX_REGEX_KEYWORD_LENGTH) return;
        const reason = describeRegexKeyword(pattern);
        if (!reason) return;
        context.addIssue({
          code: "custom",
          path: ["trigger", "keywords", index],
          message: REGEX_REFUSAL_MESSAGES[reason],
        });
      });
    }

    if (flow.trigger.type === "comment") {
      if (flow.actions.some((item) => item.type !== "private_reply")) {
        context.addIssue({
          code: "custom",
          path: ["actions"],
          message: "Comment triggers support only a private reply",
        });
      }
      if (flow.actions.length > 1) {
        context.addIssue({
          code: "custom",
          path: ["actions"],
          message: "Comment triggers support a single private reply",
        });
      }
    }

    // Referral/optin taps carry a ref payload rather than freeform text, so
    // keyword conditions and media conditions cannot apply to them. The same
    // holds for first-contact greetings and story mentions, which have no
    // filterable message content.
    if (
      flow.trigger.type === "referral"
      || flow.trigger.type === "optin"
      || flow.trigger.type === "first_contact"
      || flow.trigger.type === "story_mention"
    ) {
      if (flow.conditions.length > 0) {
        context.addIssue({
          code: "custom",
          path: ["conditions"],
          message: "Referral and opt-in triggers cannot include conditions",
        });
      }
    }

    // Comment flows may only send a single private reply, which cannot carry the
    // extra email prompt the collector appends.
    if (flow.trigger.type === "comment" && flow.emailCapture) {
      context.addIssue({
        code: "custom",
        path: ["emailCapture"],
        message: "Comment triggers cannot collect emails - use a DM, story mention, or first-contact trigger",
      });
    }

    // A private reply does not open Meta's 24-hour messaging window, so a later
    // nudge would almost always be rejected - keep follow-ups on DM-side triggers.
    if (flow.trigger.type === "comment" && flow.followUps && flow.followUps.length > 0) {
      context.addIssue({
        code: "custom",
        path: ["followUps"],
        message: "Comment triggers cannot schedule follow-ups - use a DM, story mention, or first-contact trigger",
      });
    }
  });

const mediaSnapshot = z.object({
  id: z.string().trim().min(1),
  caption: z.string().optional(),
  mediaType: z.enum(["IMAGE", "VIDEO", "CAROUSEL_ALBUM"]),
  mediaProductType: z.enum(["AD", "FEED", "REELS", "STORY"]).optional(),
  permalink: link,
  timestamp: z.string().refine((value) => !Number.isNaN(Date.parse(value)), "Invalid ISO datetime"),
});

const campaignText = z.string().trim().min(1).max(1_000);
const quickReplyLabel = z.string().trim().min(1).max(20);
const deliveryUrl = z
  .string()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const protocol = new URL(value).protocol;
    return process.env.NODE_ENV === "development" ? protocol === "http:" || protocol === "https:" : protocol === "https:";
  }, "Delivery URLs must use HTTPS outside development");

const textVariants = z.array(campaignText).max(5);
// The builder sends "" for the follow-gate copy when the gate is off, so a
// blank value means "not set" rather than a too-short message.
const blankAsUnset = (value: unknown) => (typeof value === "string" && value.trim() === "" ? undefined : value);

const flowV2Schema = z
  .object({
    version: z.literal(2),
    trigger: z.object({
      type: z.literal("comment"),
      source: z.enum(["specific_media", "all_media", "next_media"]),
      mediaIds: mediaIdList(z.string().trim().min(1)),
      mediaSnapshots: mediaIdList(mediaSnapshot),
      match: z.enum(["keyword", "any"]),
      keywords: keywordList,
      replyOncePerUser: z.boolean().optional(),
    }),
    publicReplies: z.array(campaignText).max(5),
    openingMessage: z.object({
      text: campaignText,
      textVariants: textVariants.optional(),
      optInButtonLabel: quickReplyLabel,
    }),
    followGate: z.object({
      required: z.boolean(),
      // Only meaningful when required is true; ungated campaigns may omit both.
      notFollowingMessage: z.preprocess(blankAsUnset, campaignText.optional()),
      recheckButtonLabel: z.preprocess(blankAsUnset, quickReplyLabel.optional()),
    }),
    delivery: z.object({
      text: campaignText,
      textVariants: textVariants.optional(),
      url: deliveryUrl,
      buttonLabel: z.string().trim().min(1).max(80).optional(),
    }),
    // The most people it starts with in a day; enforced by the runner.
    dailySendLimit: z.number().int().min(1).max(1_000).optional(),
    schedule: scheduleSchema.optional(),
  })
  .superRefine((flow, context) => {
    const mediaIds = new Set(flow.trigger.mediaIds.map((mediaId) => mediaId.trim()));
    const snapshotIds = new Set(flow.trigger.mediaSnapshots.map((snapshot) => snapshot.id.trim()));
    const hasEqualMediaIds =
      mediaIds.size === snapshotIds.size && [...mediaIds].every((mediaId) => snapshotIds.has(mediaId));

    if (snapshotIds.size !== flow.trigger.mediaSnapshots.length) {
      context.addIssue({
        code: "custom",
        path: ["trigger", "mediaSnapshots"],
        message: "Media snapshot IDs must be unique",
      });
    }

    if (flow.trigger.source === "specific_media" && mediaIds.size === 0) {
      context.addIssue({
        code: "custom",
        path: ["trigger", "mediaIds"],
        message: "Specific-media triggers need at least one media ID",
      });
    }

    if (flow.trigger.source !== "specific_media" && mediaIds.size > 0) {
      context.addIssue({
        code: "custom",
        path: ["trigger", "mediaIds"],
        message: "All-media and next-media triggers cannot include media IDs",
      });
    }

    if (!hasEqualMediaIds) {
      context.addIssue({
        code: "custom",
        path: ["trigger", "mediaSnapshots"],
        message: "Media snapshot IDs must match selected media IDs",
      });
    }

    const normalizedKeywords = normalizeKeywords(flow.trigger.keywords);
    if (flow.trigger.match === "keyword" && normalizedKeywords.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["trigger", "keywords"],
        message: "Keyword triggers need at least one keyword",
      });
    }

    if (normalizedKeywords.length !== flow.trigger.keywords.length) {
      context.addIssue({
        code: "custom",
        path: ["trigger", "keywords"],
        message: "Keywords must be unique after normalization",
      });
    }

    if (flow.trigger.match === "any" && flow.trigger.keywords.length > 0) {
      context.addIssue({
        code: "custom",
        path: ["trigger", "keywords"],
        message: "Any-comment triggers cannot include keywords",
      });
    }

    if (flow.followGate.required && !flow.followGate.notFollowingMessage) {
      context.addIssue({
        code: "custom",
        path: ["followGate", "notFollowingMessage"],
        message: "Follow-gated campaigns need a not-following message",
      });
    }

    if (flow.followGate.required && !flow.followGate.recheckButtonLabel) {
      context.addIssue({
        code: "custom",
        path: ["followGate", "recheckButtonLabel"],
        message: "Follow-gated campaigns need a recheck button label",
      });
    }
  });

// Public link shorteners are refused when an automation is saved (or switched
// back on), anywhere a link can be written: button and delivery links and links
// typed into message text. Nothing re-checks at send time, so automations that
// are already running keep sending. A post's own caption is Instagram's text,
// not the customer's, so it is not searched, and neither are trigger words:
// "bit.ly/" as a word to ignore is how people filter spam comments, not a link.
const SHORTENER_SKIPPED_KEYS: ReadonlySet<string> = new Set([
  "mediaSnapshots",
  "keywords",
  "negativeKeywords",
  "exitKeywords",
]);

const flowSchema = z
  .discriminatedUnion("version", [flowV1Schema, flowV2Schema])
  .superRefine((flow, context) => {
    for (const found of findPublicUrlShortenerLinks(flow, { skipKeys: SHORTENER_SKIPPED_KEYS })) {
      context.addIssue({ code: "custom", path: found.path, message: publicUrlShortenerMessage(found.host) });
    }
  });

function normalizeKeywords(keywords: string[]): string[] {
  return [...new Set(keywords.map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

/**
 * Regex patterns keep their case: matching ignores case anyway, and
 * lower-casing would turn \D, \S, \W and \B into their opposites.
 */
function normalizeTriggerKeywords(keywords: string[], mode: string | undefined): string[] {
  if (mode !== "regex") return normalizeKeywords(keywords);
  return [...new Set(keywords.map((value) => value.trim()).filter(Boolean))];
}

function normalizeTextVariants(variants: string[] | undefined): string[] | undefined {
  if (!variants) return undefined;
  const normalized = [...new Set(variants.map((value) => value.trim()).filter(Boolean))];
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeV1(parsed: z.output<typeof flowV1Schema>): FlowDefinitionV1 {
  const trigger =
    parsed.trigger.type === "comment"
      ? {
          type: "comment" as const,
          match: parsed.trigger.match,
          keywords: normalizeTriggerKeywords(parsed.trigger.keywords, parsed.trigger.mode),
          mediaIds: parsed.trigger.mediaIds.map((mediaId) => mediaId.trim()).filter(Boolean),
          ...(parsed.trigger.mode ? { mode: parsed.trigger.mode } : {}),
          ...(parsed.trigger.mode === "contains" && parsed.trigger.phrase ? { phrase: true } : {}),
          ...(parsed.trigger.negativeKeywords && parsed.trigger.negativeKeywords.length > 0
            ? { negativeKeywords: normalizeKeywords(parsed.trigger.negativeKeywords) }
            : {}),
          ...(parsed.trigger.replyPerMedia ? { replyPerMedia: parsed.trigger.replyPerMedia } : {}),
          ...(parsed.trigger.replyOncePerUser ? { replyOncePerUser: true } : {}),
        }
      : parsed.trigger.type === "message" || parsed.trigger.type === "story_reply"
        ? {
            type: parsed.trigger.type,
            match: parsed.trigger.match,
            keywords: normalizeTriggerKeywords(parsed.trigger.keywords, parsed.trigger.mode),
            ...(parsed.trigger.mode ? { mode: parsed.trigger.mode } : {}),
          }
        : { type: parsed.trigger.type };
  return {
    version: 1,
    trigger,
    conditions: parsed.conditions.map((item) =>
      item.type === "contains_keyword"
        ? { type: item.type, keywords: normalizeKeywords(item.keywords) }
        : { type: item.type, mediaIds: item.mediaIds.map((mediaId) => mediaId.trim()).filter(Boolean) },
    ),
    actions: parsed.actions.map((item) => {
      if (item.type === "send_image") {
        return {
          type: item.type,
          imageUrl: item.imageUrl,
          ...(item.caption ? { caption: item.caption.trim() } : {}),
        };
      }
      if (item.type === "quick_replies") {
        return {
          type: item.type,
          text: item.text.trim(),
          replies: item.replies.filter(Boolean),
        };
      }
      if (item.type === "private_reply") {
        return {
          type: item.type,
          text: item.text.trim(),
          ...(item.textVariants && item.textVariants.length > 0
            ? { textVariants: item.textVariants.map((text) => text.trim()).filter(Boolean) }
            : {}),
        };
      }
      return { ...item, text: item.text.trim() };
    }),
    ...(parsed.dailySendLimit ? { dailySendLimit: parsed.dailySendLimit } : {}),
    ...(parsed.schedule ? { schedule: normalizeSchedule(parsed.schedule) } : {}),
    ...(parsed.followUps && parsed.followUps.length > 0
      ? {
          followUps: parsed.followUps.map((followUp) => ({
            delayMinutes: followUp.delayMinutes,
            text: followUp.text.trim(),
            ...(followUp.buttonLabel?.trim() ? { buttonLabel: followUp.buttonLabel.trim() } : {}),
            ...(followUp.url?.trim() ? { url: followUp.url.trim() } : {}),
          })),
        }
      : {}),
    ...(parsed.emailCapture
      ? {
          emailCapture: {
            promptText: parsed.emailCapture.promptText.trim(),
            ...(parsed.emailCapture.retryText?.trim()
              ? { retryText: parsed.emailCapture.retryText.trim() }
              : {}),
            confirmationText: parsed.emailCapture.confirmationText.trim(),
            ...(parsed.emailCapture.delivery
              ? {
                  delivery: {
                    subject: parsed.emailCapture.delivery.subject.trim(),
                    message: parsed.emailCapture.delivery.message.trim(),
                    ...(parsed.emailCapture.delivery.linkUrl?.trim()
                      ? { linkUrl: parsed.emailCapture.delivery.linkUrl.trim() }
                      : {}),
                    ...(parsed.emailCapture.delivery.linkLabel?.trim()
                      ? { linkLabel: parsed.emailCapture.delivery.linkLabel.trim() }
                      : {}),
                    ...(parsed.emailCapture.delivery.replyTo ? { replyTo: parsed.emailCapture.delivery.replyTo } : {}),
                  },
                }
              : {}),
            ...(parsed.emailCapture.notifyUrl?.trim()
              ? { notifyUrl: parsed.emailCapture.notifyUrl.trim() }
              : {}),
            ...(parsed.emailCapture.fields
              ? {
                  fields: parsed.emailCapture.fields.map((field) => ({
                    id: field.id.trim(),
                    question: field.question.trim(),
                    ...(field.kind ? { kind: field.kind } : {}),
                    ...(field.exitKeywords && field.exitKeywords.length > 0
                      ? { exitKeywords: field.exitKeywords.map((value) => value.trim().toLowerCase()).filter(Boolean) }
                      : {}),
                  })),
                }
              : {}),
            ...(parsed.emailCapture.exitText?.trim() ? { exitText: parsed.emailCapture.exitText.trim() } : {}),
          },
        }
      : {}),
  };
}

function normalizeV2(parsed: z.output<typeof flowV2Schema>): FlowDefinitionV2 {
  return {
    version: 2,
    trigger: {
      type: "comment",
      source: parsed.trigger.source,
      mediaIds: [...new Set(parsed.trigger.mediaIds.map((mediaId) => mediaId.trim()))],
      mediaSnapshots: parsed.trigger.mediaSnapshots.map((snapshot) => ({
        ...snapshot,
        id: snapshot.id.trim(),
        caption: snapshot.caption?.trim(),
        permalink: snapshot.permalink.trim(),
      })),
      match: parsed.trigger.match,
      keywords: normalizeKeywords(parsed.trigger.keywords),
      // Campaigns reply once per person unless their owner says otherwise.
      ...(parsed.trigger.replyOncePerUser === false ? { replyOncePerUser: false } : {}),
    },
    publicReplies: parsed.publicReplies.map((reply) => reply.trim()),
    openingMessage: {
      text: parsed.openingMessage.text.trim(),
      ...(normalizeTextVariants(parsed.openingMessage.textVariants)
        ? { textVariants: normalizeTextVariants(parsed.openingMessage.textVariants) }
        : {}),
      optInButtonLabel: parsed.openingMessage.optInButtonLabel.trim(),
    },
    followGate: {
      required: parsed.followGate.required,
      notFollowingMessage: (parsed.followGate.notFollowingMessage ?? "").trim(),
      recheckButtonLabel: (parsed.followGate.recheckButtonLabel ?? "").trim(),
    },
    delivery: {
      text: parsed.delivery.text.trim(),
      ...(normalizeTextVariants(parsed.delivery.textVariants)
        ? { textVariants: normalizeTextVariants(parsed.delivery.textVariants) }
        : {}),
      url: parsed.delivery.url.trim(),
      ...(parsed.delivery.buttonLabel ? { buttonLabel: parsed.delivery.buttonLabel.trim() } : {}),
    },
    ...(parsed.dailySendLimit ? { dailySendLimit: parsed.dailySendLimit } : {}),
    ...(parsed.schedule ? { schedule: normalizeSchedule(parsed.schedule) } : {}),
  };
}

export function validateFlowDefinition(input: unknown): FlowDefinition {
  const parsed = flowSchema.parse(input);
  return parsed.version === 1 ? normalizeV1(parsed) : normalizeV2(parsed);
}

export class ChannelDefinitionValidationError extends Error {
  readonly code = "invalid_channel_definition";

  constructor(readonly issues: ChannelValidationIssue[]) {
    super(issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
    this.name = "ChannelDefinitionValidationError";
  }
}

export function validateFlowDefinitionForTarget(input: unknown, target: ChannelDescriptor): FlowDefinition {
  const definition = validateFlowDefinition(input);
  const issues = validateDefinitionForTarget(definition, target);
  if (issues.length > 0) throw new ChannelDefinitionValidationError(issues);
  return definition;
}
