import type { FlowAction, FlowDefinition, FlowDefinitionV1, FlowDefinitionV2, MediaSnapshot } from "@/src/lib/automation/types";
import type { AutomationProvider } from "@/src/lib/repository";

/**
 * Changes single things in an automation and leaves the rest as it is. Used
 * for new ones (from BLANK_CAMPAIGN), for changes and for copies, so a field
 * means the same everywhere. Nothing is checked here beyond what cannot be
 * done: the routes check the result as they check the builder's.
 */
export type AutomationChange = {
  posts?: "every_post" | "next_post" | MediaSnapshot[];
  /** Empty: every comment. */
  keywords?: string[];
  publicReplies?: string[];
  openingMessage?: string;
  openingButtonText?: string;
  /** null switches it off. */
  followCheck?: { message: string; buttonText?: string } | null;
  linkMessage?: string;
  link?: string;
  linkButtonText?: string | null;
  onePerPerson?: boolean;
  dailyLimit?: number | null;
  startsAt?: string | null;
  endsAt?: string | null;
};

export type ChangeProblem = { field: keyof AutomationChange; message: string };
export type ChangeResult =
  /** `notes`: what else changed, or did not, in sentences for the user. */
  | { definition: FlowDefinition; notes: string[] }
  | { problems: ChangeProblem[] };

/** What the builder starts with; "Get it" and "I followed" are its words too. */
export const BLANK_CAMPAIGN: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
  publicReplies: [],
  openingMessage: { text: "", optInButtonLabel: "Get it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
  delivery: { text: "", url: "" },
};
const RECHECK_BUTTON = "I followed";

export function changeDefinition(before: FlowDefinition, change: AutomationChange, provider: AutomationProvider = "INSTAGRAM"): ChangeResult {
  const definition = structuredClone(before);
  const notes: string[] = [];
  const problems: ChangeProblem[] = [];
  const words = change.keywords && cleanKeywords(change.keywords, definition.version === 1 && "mode" in definition.trigger && definition.trigger.mode === "regex");
  if (words === null) problems.push({ field: "keywords", message: "These words are empty. Give at least one word, or an empty list to answer every comment." });

  if (definition.version === 2) changeCampaign(definition, { ...change, keywords: words ?? undefined }, notes);
  else changeClassic(definition, { ...change, keywords: words ?? undefined }, provider, notes, problems);

  // The same for both: how often and when.
  if (change.dailyLimit === null) delete definition.dailySendLimit;
  else if (change.dailyLimit !== undefined) definition.dailySendLimit = change.dailyLimit;
  if (change.startsAt !== undefined || change.endsAt !== undefined) {
    const schedule = { ...definition.schedule };
    for (const bound of ["startsAt", "endsAt"] as const) {
      const time = change[bound];
      if (time === null) delete schedule[bound];
      else if (time !== undefined) schedule[bound] = time;
    }
    if (schedule.startsAt || schedule.endsAt) definition.schedule = schedule;
    else delete definition.schedule;
  }
  return problems.length > 0 ? { problems } : { definition, notes };
}

/** Version 2: a first message with a button, and the link after the tap. */
function changeCampaign(campaign: FlowDefinitionV2, change: AutomationChange, notes: string[]): void {
  const { trigger, openingMessage, delivery } = campaign;
  if (change.posts !== undefined) {
    const picked = typeof change.posts === "string" ? [] : change.posts;
    trigger.source = change.posts === "every_post" ? "all_media" : change.posts === "next_post" ? "next_media" : "specific_media";
    trigger.mediaIds = picked.map(({ id }) => id);
    trigger.mediaSnapshots = picked;
  }
  if (change.keywords) Object.assign(trigger, { match: change.keywords.length > 0 ? "keyword" : "any", keywords: change.keywords });
  // On is how a campaign is when it says nothing.
  if (change.onePerPerson === false) trigger.replyOncePerUser = false;
  else if (change.onePerPerson) delete trigger.replyOncePerUser;

  if (change.publicReplies) campaign.publicReplies = change.publicReplies.map((text) => text.trim()).filter(Boolean);
  if (change.openingMessage !== undefined) replaceText(openingMessage, change.openingMessage, "The first message", notes);
  if (change.openingButtonText !== undefined) openingMessage.optInButtonLabel = change.openingButtonText;
  if (change.linkMessage !== undefined) replaceText(delivery, change.linkMessage, "The message with the link", notes);
  if (change.linkButtonText === null) delete delivery.buttonLabel;
  else if (change.linkButtonText !== undefined) delivery.buttonLabel = change.linkButtonText;
  if (change.followCheck === null) campaign.followGate = { ...BLANK_CAMPAIGN.followGate };
  else if (change.followCheck) {
    const { message, buttonText } = change.followCheck;
    campaign.followGate = { required: true, notFollowingMessage: message, recheckButtonLabel: buttonText ?? (campaign.followGate.recheckButtonLabel || RECHECK_BUTTON) };
  }
  if (change.link !== undefined) {
    const old = delivery.url;
    delivery.url = change.link;
    if (old && replaceAddress(campaign, old, change.link)) notes.push("The old link also stood in the texts. It was replaced there too.");
  }
}

const STARTS_WITHOUT_WORDS = "It does not start with words, so it has none to change.";
const FULL_DEFINITION = "Read it with get_automation and send the changed definition to update_automation.";

/** Version 1: one to three messages, sent at once. */
function changeClassic(flow: FlowDefinitionV1, change: AutomationChange, provider: AutomationProvider, notes: string[], problems: ChangeProblem[]): void {
  const { trigger } = flow;
  const cannot = (field: keyof AutomationChange, message: string) => { problems.push({ field, message }); };
  const answersComments = trigger.type === "comment";
  const onPage = provider === "FACEBOOK";

  if (change.posts !== undefined) {
    if (trigger.type !== "comment") cannot("posts", "It answers messages, not comments, so it has no posts.");
    else if (change.posts === "next_post") cannot("posts", "Only a version 2 automation can wait for the next post.");
    else {
      const picked = change.posts === "every_post" ? [] : change.posts.map(({ id }) => id);
      trigger.mediaIds = picked;
      // The extra check for posts, and answers for a post it no longer looks at, would contradict that.
      flow.conditions = flow.conditions.filter((condition) => condition.type !== "media_is");
      if (trigger.replyPerMedia && change.posts !== "every_post") {
        const kept = Object.entries(trigger.replyPerMedia).filter(([id]) => picked.includes(id));
        if (kept.length > 0) trigger.replyPerMedia = Object.fromEntries(kept);
        else delete trigger.replyPerMedia;
      }
    }
  }
  if (change.keywords) changeWords(flow, change.keywords, notes, cannot);
  if (change.onePerPerson !== undefined) {
    if (trigger.type !== "comment") cannot("onePerPerson", "Only an automation that answers comments has this setting.");
    else if (change.onePerPerson) trigger.replyOncePerUser = true;
    else delete trigger.replyOncePerUser;
  }

  if (change.openingButtonText !== undefined) cannot("openingButtonText", "It sends its message at once, without a button to tap first. Only a version 2 automation has that button.");
  if (change.followCheck) cannot("followCheck", "Only a version 2 automation can check whether somebody follows the account.");
  if (change.publicReplies) {
    const [text, ...others] = change.publicReplies.map((reply) => reply.trim()).filter(Boolean);
    const reply = flow.actions.find((action) => action.type === "private_reply");
    // On a Page this is the answer under the comment, although it bears the name of the private one.
    if (!onPage || !reply) cannot("publicReplies", answersComments ? "It answers comments with a private message only. Only a version 2 automation can also reply in public." : "It answers messages, not comments.");
    else if (!text) cannot("publicReplies", "The public reply is all it sends, so it needs at least one.");
    else {
      reply.text = text;
      if (others.length > 0) reply.textVariants = others;
      else delete reply.textVariants;
    }
  }

  const written = changeMessages(flow, change, onPage, notes, cannot);
  if (change.linkButtonText !== undefined) changeLinkButton(flow, change.linkButtonText, cannot);
  if (change.link !== undefined) changeOnlyLink(flow, change.link, written, notes, cannot);
}

type Cannot = (field: keyof AutomationChange, message: string) => void;

/** Where the words stand: in the trigger, or in an extra check of a trigger that takes everything. */
function changeWords(flow: FlowDefinitionV1, words: string[], notes: string[], cannot: Cannot): void {
  const { trigger } = flow;
  if (!("match" in trigger)) return cannot("keywords", STARTS_WITHOUT_WORDS);
  const checks = flow.conditions.filter((condition) => condition.type === "contains_keyword");
  if (checks.length > 1 || (checks.length === 1 && trigger.match === "keyword")) {
    return cannot("keywords", `It looks for words in more than one place. ${FULL_DEFINITION}`);
  }
  if (checks.length === 1) {
    if (words.length > 0) checks[0]!.keywords = words;
    else flow.conditions = flow.conditions.filter((condition) => condition !== checks[0]);
    return;
  }
  trigger.match = words.length > 0 ? "keyword" : "any";
  trigger.keywords = words;
  const asPhrase = trigger.mode === "contains" && "phrase" in trigger && trigger.phrase;
  const how = words.length === 0 ? undefined : HOW_WORDS_ARE_READ[asPhrase ? "phrase" : trigger.mode ?? "any"];
  if (how) notes.push(`As before, ${how}`);
}

/** The settings that make new words work otherwise than one would think. */
const HOW_WORDS_ARE_READ: Partial<Record<string, string>> = {
  all: "somebody has to write all of these words, not only one of them.",
  exact: "somebody has to write exactly one of these and nothing else.",
  phrase: "single words are looked for together, as one phrase.",
  regex: "these are read as patterns (regular expressions).",
};

/** New words for the first message and for the one with the link, which are the same when there is only one. Returns the action that got a new text. */
function changeMessages(flow: FlowDefinitionV1, change: AutomationChange, onPage: boolean, notes: string[], cannot: Cannot): FlowAction | undefined {
  const fields = (["openingMessage", "linkMessage"] as const).filter((field) => change[field] !== undefined);
  if (fields.length === 0) return undefined;
  if (onPage) {
    fields.forEach((field) => cannot(field, "On a Facebook Page it answers in public, under the comment. Use publicReplies."));
    return undefined;
  }
  let written: FlowAction | undefined;
  for (const field of fields) {
    const withLink = flow.actions.filter((action) => linksOfAction(action).length > 0);
    const target = field === "openingMessage" ? flow.actions[0] : flow.actions.length === 1 ? flow.actions[0] : withLink.length === 1 ? withLink[0] : undefined;
    if (!target) cannot(field, `It sends ${flow.actions.length} messages, and ${withLink.length === 0 ? "none" : "more than one"} of them has a link. ${FULL_DEFINITION}`);
    else if (target === written) cannot(field, "It sends only one message. Give its text as linkMessage and leave openingMessage out.");
    else if (target.type === "send_image") cannot(field, `That message is a picture. ${FULL_DEFINITION}`);
    else {
      const old = "url" in target ? [] : addressesIn(target.text);
      replaceText(target, change[field]!, "The message", notes);
      if (old.length > 0 && addressesIn(target.text).length === 0) {
        // The link was part of the text: without it, people would get none.
        if (new Set(old.map(bare)).size > 1) cannot(field, `The present text holds these links: ${[...new Set(old)].join(" ")}. Write the ones that should stay into the new text.`);
        else {
          target.text = `${target.text.trim()}\n${old[0]}`;
          notes.push("This automation has no button for the link, so the link stands at the end of the text.");
        }
      }
      written = target;
    }
  }
  return written;
}

function changeLinkButton(flow: FlowDefinitionV1, label: string | null, cannot: Cannot): void {
  const withButton = flow.actions.filter((action) => action.type === "send_link" || action.type === "send_button");
  const [only] = withButton;
  if (!only || withButton.length > 1) {
    return cannot("linkButtonText", withButton.length > 1 ? `It sends more than one link button. ${FULL_DEFINITION}` : "It has no button for a link: the link stands in the text.");
  }
  flow.actions = flow.actions.map((action) => (action !== only ? action
    : label === null ? { type: "send_link", text: only.text, url: only.url }
      : { type: "send_button", text: only.text, buttonLabel: label, url: only.url }));
}

function changeOnlyLink(flow: FlowDefinitionV1, link: string, written: FlowAction | undefined, notes: string[], cannot: Cannot): void {
  const links = linksOf(flow);
  if (links.length > 1) return cannot("link", `It sends more than one link: ${links.join(" ")}. ${FULL_DEFINITION}`);
  if (links.length === 1) {
    replaceAddress(flow, links[0]!, link);
    return;
  }
  if (!written || !("text" in written)) return cannot("link", "It sends no link so far. Give the message anew as linkMessage, with the link in it.");
  written.text = `${written.text.trim()}\n${link}`;
  notes.push("This automation has no button for the link, so the link stands at the end of the text.");
}

/** A new text for everybody: other versions of the old one would go on being sent to some. */
function replaceText(message: { text: string; textVariants?: string[] }, text: string, what: string, notes: string[]): void {
  message.text = text;
  if (message.textVariants?.length) notes.push(`${what} had ${message.textVariants.length === 1 ? "another version" : `${message.textVariants.length} other versions`}, sent to some people instead. Removed, so that everybody gets the new text.`);
  delete message.textVariants;
}

/** Without empty and repeated ones. A comma parts two words, as in the builder, but may belong to a pattern. Null: nothing was left. */
export function cleanKeywords(keywords: string[], patterns = false): string[] | null {
  const seen = new Set<string>();
  const words = (patterns ? keywords : keywords.flatMap((entry) => entry.split(","))).map((word) => word.trim()).filter((word) => {
    const key = patterns ? word : word.toLowerCase();
    return word !== "" && !seen.has(key) && Boolean(seen.add(key));
  });
  return words.length === 0 && keywords.length > 0 ? null : words;
}

// With https://, with www., or a host with a path. "acme.shop" alone is as
// often somebody's Instagram name.
const ADDRESS = /(?:https?:\/\/|www\.)[^\s<>"]+|(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}\/[^\s<>"]*/giu;
const SENTENCE_END = /[.,;:!?'…।]+$/u;

/** Without the full stop or bracket behind it, which belong to the sentence. */
function withoutSentenceEnd(address: string): string {
  let end = address.replace(SENTENCE_END, "");
  while (end.endsWith(")") && end.split(")").length > end.split("(").length) end = end.slice(0, -1).replace(SENTENCE_END, "");
  return end;
}

function addressesIn(text: string): string[] {
  return [...text.matchAll(ADDRESS)].map(([found]) => withoutSentenceEnd(found));
}

/** The same address is also written without https://, www. or the last slash. */
function bare(address: string): string {
  const text = address.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
  const host = text.split(/[/?#]/, 1)[0]!;
  return host.toLowerCase() + text.slice(host.length);
}

export function sameAddress(one: string, other: string): boolean {
  return bare(one) === bare(other);
}

/**
 * Puts everything people get to read through `change`, texts and the
 * addresses of buttons apart. Not among them: pictures, and addresses that
 * only Linkar calls.
 */
function mapTexts(definition: FlowDefinition, change: { text(text: string): string; address(address: string): string }): void {
  const text = <Key extends string>(holder: { [key in Key]?: string } | undefined, ...keys: Key[]) => {
    for (const key of keys) if (holder?.[key]) holder[key] = change.text(holder[key]!) as never;
  };
  const address = <Key extends string>(holder: { [key in Key]?: string } | undefined, key: Key) => {
    if (holder?.[key]) holder[key] = change.address(holder[key]!) as never;
  };
  const list = (texts: string[] | undefined) => texts?.forEach((one, index) => { texts[index] = change.text(one); });

  if (definition.version === 2) {
    const { publicReplies, openingMessage, followGate, delivery } = definition;
    list(publicReplies);
    text(openingMessage, "text");
    list(openingMessage.textVariants);
    text(followGate, "notFollowingMessage");
    text(delivery, "text");
    list(delivery.textVariants);
    address(delivery, "url");
    return;
  }
  const { trigger, actions, followUps, emailCapture } = definition;
  if (trigger.type === "comment" && trigger.replyPerMedia) text(trigger.replyPerMedia, ...Object.keys(trigger.replyPerMedia));
  for (const action of actions) {
    if (action.type === "send_image") text(action, "caption");
    else text(action, "text");
    if (action.type === "private_reply") list(action.textVariants);
    if (action.type === "send_link" || action.type === "send_button") address(action, "url");
  }
  for (const followUp of followUps ?? []) {
    text(followUp, "text");
    address(followUp, "url");
  }
  text(emailCapture, "promptText", "retryText", "confirmationText", "exitText");
  for (const field of emailCapture?.fields ?? []) text(field, "question");
  text(emailCapture?.delivery, "subject", "message");
  address(emailCapture?.delivery, "linkUrl");
}

/** Replaces one address wherever people get to see it. True when it stood in a text. */
function replaceAddress(definition: FlowDefinition, old: string, next: string): boolean {
  let inText = false;
  mapTexts(definition, {
    address: (address) => (sameAddress(address, old) ? next : address),
    text: (text) => text.replace(ADDRESS, (found) => {
      const address = withoutSentenceEnd(found);
      if (!sameAddress(address, old)) return found;
      inText = true;
      return next + found.slice(address.length);
    }),
  });
  return inText;
}

/** Every address people get from an automation, each one once; the one of a campaign's button first. */
export function linksOf(definition: FlowDefinition): string[] {
  const links = definition.version === 2 && definition.delivery.url ? [definition.delivery.url] : [];
  const add = (address: string) => { if (!links.some((link) => sameAddress(link, address))) links.push(address); };
  mapTexts(structuredClone(definition), {
    address: (address) => { add(address); return address; },
    text: (text) => { addressesIn(text).forEach(add); return text; },
  });
  return links;
}

function linksOfAction(action: FlowAction): string[] {
  return "url" in action ? [action.url] : "text" in action ? addressesIn(action.text) : [];
}
