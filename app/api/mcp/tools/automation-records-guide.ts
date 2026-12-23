import { MAX_KEYWORD_LENGTH, MAX_KEYWORDS, MAX_MEDIA_IDS } from "@/src/lib/automation/definition";
import { LINKAR_LINE_IN_WORDS } from "@/src/lib/automation/linkar-line";
import { MAX_REGEX_KEYWORD_LENGTH } from "@/src/lib/automation/match";
import { toolText } from "@/src/lib/mcp/tool-result";

import { defineTool, type Fields, type WorkspaceToolSpec } from "../tool";

/**
 * Complete definitions for the common cases, as create_automation takes them.
 * automation-records-guide.test.ts saves every one through the app's own route.
 */
export const FORMAT_EXAMPLES: readonly { when: string; definition: Fields }[] = [
  {
    when: "A comment with a keyword on certain posts gets a message with a button, then the link",
    definition: {
      version: 2,
      trigger: { type: "comment", source: "specific_media", mediaIds: ["17900000000000001"], match: "keyword", keywords: ["guide", "send me the guide"] },
      publicReplies: ["Sent it to your messages!"],
      openingMessage: { text: "Hi {username}, thanks for asking! Tap the button and the guide comes right here.", optInButtonLabel: "Send the guide" },
      followGate: { required: false },
      delivery: { text: "Here is your guide.", url: "https://example.com/guide", buttonLabel: "Open the guide" },
    },
  },
  {
    when: "Every comment on every post, for at most 200 people a day",
    definition: {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], match: "any", keywords: [] },
      publicReplies: [],
      openingMessage: { text: "Thanks for your comment! Shall I send you the menu?", optInButtonLabel: "Yes, please" },
      followGate: { required: false },
      delivery: { text: "Here it is.", url: "https://example.com/menu", buttonLabel: "See the menu" },
      dailySendLimit: 200,
    },
  },
  {
    when: "The next post that goes online, answered until a certain day",
    definition: {
      version: 2,
      trigger: { type: "comment", source: "next_media", mediaIds: [], match: "keyword", keywords: ["price"] },
      publicReplies: [],
      openingMessage: { text: "Tap the button for our prices.", optInButtonLabel: "Show prices" },
      followGate: { required: false },
      delivery: { text: "Here are our prices.", url: "https://example.com/prices", buttonLabel: "Open the prices" },
      schedule: { endsAt: "2030-01-31T23:59:00+05:30" },
    },
  },
  {
    when: "A direct message with a keyword gets an answer with a button",
    definition: {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["price", "cost"] },
      conditions: [],
      actions: [{ type: "send_button", text: "Here are our prices, {username}.", buttonLabel: "See prices", url: "https://example.com/prices" }],
    },
  },
  {
    when: "An answer to a story with a keyword gets a link",
    definition: {
      version: 1,
      trigger: { type: "story_reply", match: "keyword", keywords: ["link"] },
      conditions: [],
      actions: [{ type: "send_button", text: "Thanks for answering my story! Here is the link.", buttonLabel: "Open the link", url: "https://example.com/story" }],
    },
  },
  {
    when: "A direct message with a keyword, then the question for the email address",
    definition: {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["newsletter"] },
      conditions: [],
      actions: [{ type: "send_text", text: "Good choice! The free guide is one message away." }],
      emailCapture: {
        promptText: "What is your email address?",
        retryText: "That does not look like an email address. Could you type it again?",
        confirmationText: "Thank you! Here is your guide: https://example.com/guide",
      },
    },
  },
];

const GUIDE = `The definition of an automation is the JSON that get_automation shows and that create_automation and update_automation take. "version" says which of two forms it has:
- version 2, for comments on Instagram: a private message with a button, and after the tap a second one with the link. create_comment_automation writes this form from plain fields.
- version 1, for everything that begins in the messages, for a comment that gets one plain message without a button, and for comments on a Facebook Page.
Every field is needed unless it is called optional. A field that is not named here is dropped without a word.

# Version 2
{
  "version": 2,
  "trigger": {
    "type": "comment",
    "source": "specific_media",      // these posts. "all_media": every post. "next_media": only the first post that goes online after it is switched on
    "mediaIds": ["postId"],          // with specific_media 1 to ${MAX_MEDIA_IDS} postIds from list_posts, otherwise []
    "match": "keyword",              // "any": every comment
    "keywords": ["guide"],           // 1 to ${MAX_KEYWORDS}, each up to ${MAX_KEYWORD_LENGTH} characters, none twice; with "any" []
    "replyOncePerUser": true         // optional, true when left out: each person gets it once. false: an answer to every comment
  },
  "publicReplies": ["Sent!"],        // up to 5 answers under the comment, used in turn; [] for none
  "openingMessage": {
    "text": "...", "optInButtonLabel": "Send it",
    "textVariants": ["..."]          // optional, up to 5 other wordings to compare with it
  },
  "followGate": {"required": false},
  "delivery": {
    "text": "...", "url": "https://...",
    "buttonLabel": "Open it",        // optional, otherwise "Open link"
    "textVariants": ["..."]          // optional, up to 5
  }
}
A keyword counts when it stands in the comment as a whole word or phrase; capitals and accents make no difference.
"followGate": {"required": true, "notFollowingMessage": "...", "recheckButtonLabel": "I follow you"} gives the link only to followers. Meta's spam rules do not allow that, and Instagram can limit or ban the account for it: tell the user before you set it. Asking for a follow in the message with the link is safer.

# Version 1
{"version": 1, "trigger": {...}, "conditions": [], "actions": [...], "followUps": [...], "emailCapture": {...}}

trigger is one of:
- {"type": "message", "match": "keyword", "keywords": ["price"]}: a direct message, or a tapped quick reply
- {"type": "story_reply", "match": "keyword", "keywords": ["link"]}: an answer to a story; then no "message" automation answers it
- {"type": "story_mention"}: somebody mentions the account in their story
- {"type": "first_contact"}: somebody writes for the first time ever. It goes out besides the answer of an automation with keywords; one that answers everything then stays silent
- {"type": "referral"}: somebody opens the chat from an ad or a referral link
- {"type": "optin"}: somebody taps a permission button
- {"type": "comment", "match": "keyword", "keywords": ["guide"], "mediaIds": []}: a comment; mediaIds [] is every post, otherwise up to ${MAX_MEDIA_IDS}. Optional: "negativeKeywords" (up to 20 words of 80 characters; a comment with one gets no answer), "replyPerMedia" ({"postId": "another text, up to 500 characters"}), "replyOncePerUser" (true: each person once; here it is off when left out)
"match" and "keywords" work as in version 2, "any" with [] included. Optional "mode" for the keywords: "any" (one of them, as whole words; also when left out), "all" (every one of them), "exact" (nothing but the keyword), "contains" (also inside a longer word; on a comment "phrase": true reads all keywords together as one phrase), "regex" (patterns of up to ${MAX_REGEX_KEYWORD_LENGTH} characters, without lookaround, backreferences, inline flags and \\p).

conditions: up to 10 more checks that must all hold; only for message, story_reply and comment, otherwise [].
- {"type": "contains_keyword", "keywords": ["blue"]}: the text holds one of these
- {"type": "media_is", "mediaIds": ["postId"]}: the comment is on one of these posts

actions, for a comment exactly one: {"type": "private_reply", "text": "...", "textVariants": ["..."]}, with up to 4 variants (optional). On a Facebook Page it is posted under the comment, for everybody to see.
actions, for all others 1 to 3, sent in this order:
- {"type": "send_text", "text": "..."}
- {"type": "send_button", "text": "...", "buttonLabel": "See prices", "url": "https://..."}
- {"type": "send_link", "text": "...", "url": "https://..."}: the same with the button "Open link"
- {"type": "send_image", "imageUrl": "https://...", "caption": "optional"}: a picture anybody can open
- {"type": "quick_replies", "text": "...", "replies": ["Price", "Size"]}: 1 to 4 answers to tap, 20 characters each. A tap comes in as a message with that word, so each word needs an automation that answers it

followUps, optional and not for comments: up to 2 reminders {"delayMinutes": 60, "text": "...", "buttonLabel": "optional", "url": "with a button"}, 1 to 10080 minutes later. Nothing is sent to somebody who has written again, or whose last message is more than 24 hours old, so stay below 1440.

emailCapture, optional and not for comments: after the actions it asks for the email address and waits for it. Somebody whose address is known already is not asked again.
{
  "promptText": "...", "confirmationText": "...",   // the question, and the thanks: put what was promised there, such as the link
  "retryText": "...",                               // optional, when the answer is no address; at most twice
  "fields": [{"id": "city", "question": "...", "kind": "text", "exitKeywords": ["no"]}],   // optional, up to 5 more questions. kind (optional): text, email, phone, number. A word of exitKeywords (optional, up to 10) ends the questions
  "exitText": "...",                                // optional, said then instead of confirmationText
  "notifyUrl": "https://...",                       // optional, an address of the user that gets every lead as JSON
  "delivery": {"subject": "...", "message": "...", "linkUrl": "https://...", "linkLabel": "...", "replyTo": "shop@example.com"}   // optional, an email to the person; the last three fields are optional. It only goes out where Linkar can send emails, so put what was promised into confirmationText too
}
Each text up to 500 characters, a question 300, its id 40.

# In both versions
- Optional: "dailySendLimit": 200, the most people it starts with in a day, 1 to 1000. "schedule": {"startsAt": "2030-01-15T09:00:00+05:30", "endsAt": "..."}, with the time zone; one of the two is enough. Outside that time it answers nobody.
- Length: 640 characters in a message with a button or link, 20 on a button, 1000 bytes in any other message (a Hindi letter takes 3, an emoji 4).
- {username} becomes the person's name, or "there" when it is not known. With keywords, {keyword} becomes the one that fitted. For comments, {media} becomes "your post", and in version 2 {post_link} the address of the post. Used elsewhere, they stay as they are.
- Links start with https://. Short links such as bit.ly are refused.
- Linkar ends automatic messages with "${LINKAR_LINE_IN_WORDS}" by itself, as a link, and where there is a button as one more button. Do not write it.
- One comment or message gets one answer. When several automations fit, the higher priority goes first (-100 to 100, 0 when left out; it is not part of the definition), then version 2, then the one with keywords, then the name. A "message" automation with "any" and no conditions only answers what no other one does.

# Examples`;

/** The whole guide, as Claude reads it. */
export const AUTOMATION_FORMAT = [GUIDE, ...FORMAT_EXAMPLES.map(({ when, definition }) => `${when}:\n${JSON.stringify(definition)}`)].join("\n");

const getFormat = defineTool({
  name: "get_automation_format",
  title: "How an automation is written",
  description: "The guide to writing an automation's definition by hand: everything that can start one, every check and every message, with their fields and limits, and complete examples for comments, direct messages, story replies and email questions. Read it before you give create_automation or update_automation a definition. For the usual comment automation use create_comment_automation, which needs no definition.",
  access: "read",
  input: {},
  // Linkar's own text, with nothing of a customer in it.
  async run() { return toolText(AUTOMATION_FORMAT); },
});

export const AUTOMATION_GUIDE_TOOLS: readonly WorkspaceToolSpec[] = [getFormat];
