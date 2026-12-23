import { describe, expect, it } from "vitest";

import { validateFlowDefinition } from "@/src/lib/automation/definition";
import type { FlowDefinition, FlowDefinitionV1, FlowDefinitionV2, MediaSnapshot } from "@/src/lib/automation/types";
import { BLANK_CAMPAIGN, changeDefinition, cleanKeywords, linksOf, sameAddress, type AutomationChange } from "./automations-change";

const post = (id: string): MediaSnapshot => ({ id, caption: `Post ${id}`, mediaType: "VIDEO", mediaProductType: "REELS", permalink: `https://www.instagram.com/reel/${id}/`, timestamp: "2026-12-01T08:00:00+0000" });

const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: ["old"], mediaSnapshots: [post("old")], match: "keyword", keywords: ["link"] },
  publicReplies: ["Sent!", "Check your messages"],
  openingMessage: { text: "Hi {username}", textVariants: ["Hello!", "Hey!"], optInButtonLabel: "Get it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
  delivery: { text: "Here it is", url: "https://shop.example.in/one", buttonLabel: "Open" },
  dailySendLimit: 50,
  schedule: { startsAt: "2026-12-01T00:00:00.000Z", endsAt: "2026-12-31T00:00:00.000Z" },
};
const comments: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: ["old"], replyOncePerUser: true },
  conditions: [],
  actions: [{ type: "private_reply", text: "Here you go: https://shop.example.in/one." }],
};
const messages: FlowDefinitionV1 = {
  version: 1,
  trigger: { type: "message", match: "keyword", keywords: ["price"] },
  conditions: [],
  actions: [{ type: "send_text", text: "Hello!" }, { type: "send_button", text: "All prices", buttonLabel: "See", url: "https://shop.example.in/prices" }],
};

function changed<T extends FlowDefinition>(before: T, change: AutomationChange, provider?: "INSTAGRAM" | "FACEBOOK"): { definition: T; notes: string[] } {
  const copy = structuredClone(before);
  const result = changeDefinition(before, change, provider);
  expect(before, "the one it started from").toEqual(copy);
  if ("problems" in result) throw new Error(JSON.stringify(result.problems));
  // What the route would store is what was meant: nothing gets lost or refused there.
  expect(validateFlowDefinition(result.definition)).toEqual(result.definition);
  return result as { definition: T; notes: string[] };
}

function refused(before: FlowDefinition, change: AutomationChange, provider?: "INSTAGRAM" | "FACEBOOK") {
  const result = changeDefinition(before, change, provider);
  if (!("problems" in result)) throw new Error(`was changed to ${JSON.stringify(result.definition)}`);
  return result.problems;
}

describe("a version 2 automation", () => {
  it.each<[string, AutomationChange, Partial<FlowDefinitionV2>]>([
    ["posts", { posts: [post("new")] }, { trigger: { ...campaign.trigger, mediaIds: ["new"], mediaSnapshots: [post("new")] } }],
    ["every post", { posts: "every_post" }, { trigger: { ...campaign.trigger, source: "all_media", mediaIds: [], mediaSnapshots: [] } }],
    ["the next post", { posts: "next_post" }, { trigger: { ...campaign.trigger, source: "next_media", mediaIds: [], mediaSnapshots: [] } }],
    ["words", { keywords: ["Price ", "price", "cost, how much"] }, { trigger: { ...campaign.trigger, keywords: ["price", "cost", "how much"] } }],
    ["no words", { keywords: [] }, { trigger: { ...campaign.trigger, match: "any", keywords: [] } }],
    ["more than one answer per person", { onePerPerson: false }, { trigger: { ...campaign.trigger, replyOncePerUser: false } }],
    ["public replies", { publicReplies: ["Look in your messages", " "] }, { publicReplies: ["Look in your messages"] }],
    ["no public reply", { publicReplies: [] }, { publicReplies: [] }],
    ["the first button", { openingButtonText: "Yes please" }, { openingMessage: { ...campaign.openingMessage, optInButtonLabel: "Yes please" } }],
    ["the message with the link", { linkMessage: "All yours" }, { delivery: { ...campaign.delivery, text: "All yours" } }],
    ["the link", { link: "https://shop.example.in/two" }, { delivery: { ...campaign.delivery, url: "https://shop.example.in/two" } }],
    ["the link's button", { linkButtonText: "Shop" }, { delivery: { ...campaign.delivery, buttonLabel: "Shop" } }],
    ["the follow check", { followCheck: { message: "Follow us first" } }, { followGate: { required: true, notFollowingMessage: "Follow us first", recheckButtonLabel: "I followed" } }],
    ["the daily limit", { dailyLimit: 10 }, { dailySendLimit: 10 }],
    ["the last day", { endsAt: "2027-01-31T00:00:00.000Z" }, { schedule: { startsAt: "2026-12-01T00:00:00.000Z", endsAt: "2027-01-31T00:00:00.000Z" } }],
    ["the first day", { startsAt: null }, { schedule: { endsAt: "2026-12-31T00:00:00.000Z" } }],
  ])("gets %s changed and nothing else", (_what, change, expected) => {
    // Lower case is how the route stores words.
    const result = changeDefinition(campaign, change);
    if ("problems" in result) throw new Error(JSON.stringify(result.problems));
    expect(validateFlowDefinition(result.definition)).toEqual({ ...campaign, ...expected });
  });

  it("loses what is switched off", () => {
    const gated: FlowDefinitionV2 = { ...campaign, followGate: { required: true, notFollowingMessage: "Follow us", recheckButtonLabel: "Done" }, trigger: { ...campaign.trigger, replyOncePerUser: false } };
    expect(changed(gated, { followCheck: { message: "Please follow" } }).definition.followGate).toEqual({ required: true, notFollowingMessage: "Please follow", recheckButtonLabel: "Done" });
    const { definition } = changed(gated, { followCheck: null, dailyLimit: null, startsAt: null, endsAt: null, linkButtonText: null, onePerPerson: true });
    expect(definition.followGate).toEqual({ required: false, notFollowingMessage: "", recheckButtonLabel: "" });
    for (const gone of [definition.dailySendLimit, definition.schedule, definition.delivery.buttonLabel, definition.trigger.replyOncePerUser]) expect(gone).toBeUndefined();
  });

  it("drops the other versions of a text that is written anew, and says so", () => {
    const { definition, notes } = changed(campaign, { openingMessage: "Welcome" });
    expect(definition.openingMessage).toEqual({ text: "Welcome", optInButtonLabel: "Get it" });
    expect(notes).toEqual([expect.stringMatching(/^The first message had 2 other versions/)]);
    expect(changed({ ...campaign, delivery: { ...campaign.delivery, textVariants: ["Voila"] } }, { linkMessage: "Yours" }).notes).toEqual([expect.stringMatching(/^The message with the link had another version/)]);
  });

  it("puts a new link also where the old one stands in the texts, and leaves other links alone", () => {
    const wordy: FlowDefinitionV2 = {
      ...campaign,
      publicReplies: ["Or go to shop.example.in/one!"],
      openingMessage: { text: "All: https://shop.example.in/one-more and https://shop.example.in", optInButtonLabel: "Get it" },
      delivery: { text: "Here (https://www.shop.example.in/one/), as promised.", textVariants: ["https://shop.example.in/one"], url: "https://shop.example.in/one" },
    };
    const { definition, notes } = changed(wordy, { link: "https://shop.example.in/two?a=$1&b=$&" });
    expect(definition).toEqual({
      ...wordy,
      publicReplies: ["Or go to https://shop.example.in/two?a=$1&b=$&!"],
      delivery: { text: "Here (https://shop.example.in/two?a=$1&b=$&), as promised.", textVariants: ["https://shop.example.in/two?a=$1&b=$&"], url: "https://shop.example.in/two?a=$1&b=$&" },
    });
    expect(notes).toEqual([expect.stringContaining("replaced there too")]);
    expect(changed(campaign, { link: "https://shop.example.in/two" }).notes).toEqual([]);
  });

  it("can be made from nothing", () => {
    const { definition, notes } = changed(BLANK_CAMPAIGN, { posts: [post("new")], keywords: ["link"], openingMessage: "Hi", linkMessage: "Here", link: "https://shop.example.in/one" });
    expect(definition).toEqual({
      version: 2,
      trigger: { type: "comment", source: "specific_media", mediaIds: ["new"], mediaSnapshots: [post("new")], match: "keyword", keywords: ["link"] },
      publicReplies: [], openingMessage: { text: "Hi", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Here", url: "https://shop.example.in/one" },
    });
    expect(notes).toEqual([]);
  });
});

describe("a version 1 automation", () => {
  const first = ({ actions }: FlowDefinitionV1) => actions[0] as { text: string; textVariants?: string[] };

  it("gets its only link changed wherever it stands, the full stop behind it kept", () => {
    const { definition } = changed({ ...comments, actions: [{ type: "private_reply", text: "Here you go: https://shop.example.in/one.", textVariants: ["shop.example.in/one is yours"] }] }, { link: "https://shop.example.in/two" });
    expect(definition.actions).toEqual([{ type: "private_reply", text: "Here you go: https://shop.example.in/two.", textVariants: ["https://shop.example.in/two is yours"] }]);
    expect(changed(messages, { link: "https://shop.example.in/two" }).definition.actions[1]).toEqual({ type: "send_button", text: "All prices", buttonLabel: "See", url: "https://shop.example.in/two" });
  });

  it("finds the link in reminders, questions and emails too, and never touches what only Linkar calls", () => {
    const old = "https://shop.example.in/one";
    const full: FlowDefinitionV1 = {
      ...messages,
      actions: [{ type: "send_image", imageUrl: "https://shop.example.in/one.jpg", caption: `See ${old}` }],
      followUps: [{ delayMinutes: 60, text: "Still there?", buttonLabel: "Open", url: old }],
      emailCapture: {
        promptText: "Your email?", confirmationText: `Thanks! ${old}`, notifyUrl: "https://hooks.example.in/one",
        delivery: { subject: "Your guide", message: `Read ${old}`, linkUrl: old }, fields: [{ id: "q", question: `Seen ${old}?` }],
      },
    };
    expect(linksOf(full)).toEqual([old]);
    const { definition } = changed(full, { link: "https://shop.example.in/two" });
    expect(JSON.stringify(definition).match(/shop\.example\.in\/two/g)).toHaveLength(6);
    expect(definition).toMatchObject({ actions: [{ imageUrl: "https://shop.example.in/one.jpg" }], emailCapture: { notifyUrl: "https://hooks.example.in/one" } });
  });

  it("does not guess between several links, or where a link should go that is not there", () => {
    const two: FlowDefinitionV1 = { ...messages, actions: [{ type: "send_text", text: "https://a.example.in/x" }, messages.actions[1]!] };
    expect(refused(two, { link: "https://shop.example.in/two" })).toEqual([{ field: "link", message: expect.stringMatching(/https:\/\/a\.example\.in\/x https:\/\/shop\.example\.in\/prices.*get_automation/) }]);
    expect(refused({ ...comments, actions: [{ type: "private_reply", text: "Thanks, dear friend of acme.shop!" }] }, { link: "https://shop.example.in/two" })).toEqual([{ field: "link", message: expect.stringContaining("no link so far") }]);
  });

  it("keeps the link when the text around it is written anew", () => {
    const { definition, notes } = changed(comments, { linkMessage: "All yours!" });
    expect(first(definition).text).toBe("All yours!\nhttps://shop.example.in/one");
    expect(notes).toEqual([expect.stringContaining("at the end of the text")]);
    expect(first(changed(comments, { linkMessage: "All yours!", link: "https://shop.example.in/two" }).definition).text).toBe("All yours!\nhttps://shop.example.in/two");
    // A text that brings its own link is taken as it is.
    const own = changed(comments, { openingMessage: "Take https://shop.example.in/two" });
    expect([first(own.definition).text, own.notes]).toEqual(["Take https://shop.example.in/two", []]);
    // One that never had a link gets the new one with the new text.
    const plain: FlowDefinitionV1 = { ...comments, actions: [{ type: "private_reply", text: "Thanks", textVariants: ["Thank you"] }] };
    const added = changed(plain, { openingMessage: "Here", link: "https://shop.example.in/two" });
    expect(added.definition.actions).toEqual([{ type: "private_reply", text: "Here\nhttps://shop.example.in/two" }]);
    expect(added.notes).toEqual([expect.stringContaining("The message had another version"), expect.stringContaining("at the end of the text")]);
    expect(refused({ ...comments, actions: [{ type: "private_reply", text: "https://a.example.in/x or https://b.example.in/y" }] }, { linkMessage: "Here" })).toEqual([{ field: "linkMessage", message: expect.stringContaining("https://a.example.in/x https://b.example.in/y") }]);
  });

  it("knows which of several messages is meant, or asks", () => {
    const { definition } = changed(messages, { openingMessage: "Good day", linkMessage: "Our prices", linkButtonText: "Open" });
    expect(definition.actions).toEqual([{ type: "send_text", text: "Good day" }, { type: "send_button", text: "Our prices", buttonLabel: "Open", url: "https://shop.example.in/prices" }]);
    expect(changed(messages, { linkButtonText: null }).definition.actions[1]).toEqual({ type: "send_link", text: "All prices", url: "https://shop.example.in/prices" });
    expect(refused({ ...messages, actions: [{ type: "send_text", text: "Hello!" }, { type: "send_text", text: "Bye" }] }, { linkMessage: "Here" })).toEqual([{ field: "linkMessage", message: expect.stringContaining("none of them has a link") }]);
    expect(refused(comments, { openingMessage: "Hi", linkMessage: "Here" })).toEqual([{ field: "linkMessage", message: expect.stringContaining("only one message") }]);
    expect(refused({ ...messages, actions: [{ type: "send_image", imageUrl: "https://cdn.example.in/a.jpg" }] }, { openingMessage: "Hi" })).toEqual([{ field: "openingMessage", message: expect.stringContaining("a picture") }]);
  });

  it("changes its words where they are looked for", () => {
    expect(changed(comments, { keywords: ["price"] }).definition.trigger).toMatchObject({ match: "keyword", keywords: ["price"] });
    expect(changed(comments, { keywords: [] }).definition.trigger).toMatchObject({ match: "any", keywords: [] });
    const checked: FlowDefinitionV1 = { ...comments, trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] }, conditions: [{ type: "contains_keyword", keywords: ["guide"] }, { type: "media_is", mediaIds: ["old"] }] };
    expect(changed(checked, { keywords: ["price"] }).definition).toEqual({ ...checked, conditions: [{ type: "contains_keyword", keywords: ["price"] }, { type: "media_is", mediaIds: ["old"] }] });
    expect(changed(checked, { keywords: [] }).definition.conditions).toEqual([{ type: "media_is", mediaIds: ["old"] }]);
    expect(refused({ ...comments, conditions: [{ type: "contains_keyword", keywords: ["guide"] }] }, { keywords: ["price"] })).toEqual([{ field: "keywords", message: expect.stringContaining("more than one place") }]);
    expect(refused({ ...messages, trigger: { type: "first_contact" } }, { keywords: ["price"] })).toEqual([{ field: "keywords", message: expect.stringContaining("does not start with words") }]);
  });

  it("says when new words are read otherwise than one would think", () => {
    const read = (mode: "all" | "exact" | "regex" | "contains" | "any", more: { phrase?: boolean } = {}) =>
      changed({ ...comments, trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [], mode, ...more } }, { keywords: ["a{1,2}", "b"] });
    expect(read("all").notes).toEqual([expect.stringContaining("all of these words")]);
    expect(read("exact").notes).toEqual([expect.stringContaining("exactly one")]);
    expect(read("contains", { phrase: true }).notes).toEqual([expect.stringContaining("one phrase")]);
    expect(read("contains").notes).toEqual([]);
    expect(read("any").definition.trigger).toMatchObject({ keywords: ["a{1", "2}", "b"] });
    // A comma belongs to a pattern.
    expect(read("regex")).toMatchObject({ definition: { trigger: { keywords: ["a{1,2}", "b"] } }, notes: [expect.stringContaining("patterns")] });
  });

  it("moves to other posts without what was meant for the old one", () => {
    const bound: FlowDefinitionV1 = {
      ...comments,
      trigger: { type: "comment", match: "any", keywords: [], mediaIds: ["old"], replyPerMedia: { old: "Only there" } },
      conditions: [{ type: "media_is", mediaIds: ["old"] }, { type: "contains_keyword", keywords: ["guide"] }],
    };
    expect(changed(bound, { posts: [post("new")] }).definition).toEqual({ ...bound, trigger: { type: "comment", match: "any", keywords: [], mediaIds: ["new"] }, conditions: [{ type: "contains_keyword", keywords: ["guide"] }] });
    expect(changed(bound, { posts: "every_post" }).definition).toMatchObject({ trigger: { mediaIds: [] }, conditions: [{ type: "contains_keyword" }] });
    expect(changed(bound, { posts: [post("old"), post("new")] }).definition.trigger).toMatchObject({ replyPerMedia: { old: "Only there" } });
    expect(refused(comments, { posts: "next_post" })).toEqual([{ field: "posts", message: expect.stringContaining("version 2") }]);
    expect(refused(messages, { posts: "every_post" })).toEqual([{ field: "posts", message: expect.stringContaining("not comments") }]);
  });

  it("says of every field that it does not have", () => {
    expect(refused(comments, { publicReplies: ["Sent!"], openingButtonText: "Get it", followCheck: { message: "Follow" }, linkButtonText: "Open" }).map(({ field }) => field).sort())
      .toEqual(["followCheck", "linkButtonText", "openingButtonText", "publicReplies"]);
    expect(refused(messages, { onePerPerson: true, publicReplies: ["Hi"] }).map(({ field }) => field).sort()).toEqual(["onePerPerson", "publicReplies"]);
    // Nothing to switch off is no problem.
    expect(changed(comments, { followCheck: null }).definition).toEqual(comments);
    expect(changed(comments, { onePerPerson: false, dailyLimit: 20, startsAt: "2027-01-01T00:00:00.000Z" }).definition).toMatchObject({ dailySendLimit: 20, schedule: { startsAt: "2027-01-01T00:00:00.000Z" } });
  });

  it("answers in public on a Facebook Page", () => {
    const page: FlowDefinitionV1 = { ...comments, actions: [{ type: "private_reply", text: "Thanks!", textVariants: ["Thank you!"] }] };
    expect(changed(page, { publicReplies: ["Look at our shop", "All in our shop"] }, "FACEBOOK").definition.actions).toEqual([{ type: "private_reply", text: "Look at our shop", textVariants: ["All in our shop"] }]);
    expect(changed(page, { publicReplies: ["Look at our shop"] }, "FACEBOOK").definition.actions).toEqual([{ type: "private_reply", text: "Look at our shop" }]);
    expect(refused(page, { publicReplies: [] }, "FACEBOOK")).toEqual([{ field: "publicReplies", message: expect.stringContaining("at least one") }]);
    expect(refused(page, { openingMessage: "Hi" }, "FACEBOOK")).toEqual([{ field: "openingMessage", message: expect.stringContaining("publicReplies") }]);
  });
});

describe("words", () => {
  it("are never emptied by accident, which would answer every comment", () => {
    expect(cleanKeywords([])).toEqual([]);
    expect(cleanKeywords([" ", ","])).toBeNull();
    for (const definition of [campaign, comments]) expect(refused(definition, { keywords: [","] })).toEqual([{ field: "keywords", message: expect.stringContaining("empty") }]);
  });
});

describe("addresses", () => {
  it("are the same with and without https://, www. and the last slash, and otherwise not", () => {
    for (const same of ["shop.example.in/One", "https://www.shop.example.in/One/", "HTTP://SHOP.EXAMPLE.IN/One"]) expect(sameAddress(same, "https://shop.example.in/One"), same).toBe(true);
    for (const other of ["https://shop.example.in/one", "https://shop.example.in/One?x=1", "https://shop.example.in"]) expect(sameAddress(other, "https://shop.example.in/One"), other).toBe(false);
  });

  it("are read out of a text without the sentence around them, and a name with a dot is none", () => {
    const text = "Ask @acme.shop, write to hi@acme.shop or open www.acme.shop (https://a.example.in/b_(c)), then https://a.example.in/{username}…";
    expect(linksOf({ ...comments, actions: [{ type: "private_reply", text }] })).toEqual(["www.acme.shop", "https://a.example.in/b_(c)", "https://a.example.in/{username}"]);
  });
});
