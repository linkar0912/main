import { facebookPagesWaiting } from "@/src/components/marketing/facebook-availability";
import { publicSiteOrigin } from "@/src/lib/site-url";
import { featurePages } from "./features";
import { metaRules } from "./meta-rules";
import { moreQuestions } from "./more-questions";
import { solutionPages } from "./solutions";
import { templatePages } from "./templates";
import { seoPagePath, type ContentBlock, type SeoCollection, type SeoPage, type SeoPageInput, type SeoTopic } from "./types";
export { SEO_CONTENT_UPDATED, SEO_HERO_IMAGE, seoPagePath } from "./types";
export type { SeoCollection, SeoPage, SeoTopic } from "./types";

function guidesOf(collection: SeoCollection, pages: readonly SeoPageInput[]): SeoPage[] {
  return pages.map((page) => ({ ...page, collection, moreFaq: moreQuestions[seoPagePath({ collection, slug: page.slug })] ?? [] }));
}

export const seoPages: readonly SeoPage[] = [
  ...guidesOf("features", featurePages),
  ...guidesOf("solutions", solutionPages),
  ...guidesOf("templates", templatePages),
];

export function getSeoPages(collection: SeoCollection): readonly SeoPage[] {
  return seoPages.filter((page) => page.collection === collection);
}

export function getSeoPage(collection: SeoCollection, slug: string): SeoPage | undefined {
  return seoPages.find((page) => page.collection === collection && page.slug === slug);
}

export function getRelatedSeoPages(page: SeoPage): readonly SeoPage[] {
  return page.related.flatMap((path) => {
    const related = seoPages.find((candidate) => `/${candidate.collection}/${candidate.slug}` === path);
    return related && related !== page ? [related] : [];
  });
}

export const seoTopics: Record<SeoTopic, string> = {
  comments: "Comments to conversations", messages: "Helpful DM replies", stories: "Story conversations",
  leads: "Resources and enquiries", followers: "Follower resources", team: "Your team’s next reply",
  insights: "Campaign insights", facebook: "Facebook Page replies",
};

export const seoCollections: Record<SeoCollection, {
  label: string; title: string; headline: string; description: string; intro: string; guidance: readonly ContentBlock[];
}> = {
  features: {
    label: "Features", title: "Instagram & Facebook Automation Features · Linkar",
    headline: "Make every next reply a useful one.",
    description: "Explore Linkar’s Instagram and Facebook Page automation features. Send requested links, answer messages, collect enquiries, and review campaign activity.",
    intro: "Linkar connects a supported incoming interaction to the answer you prepare. Start with the part of your inbox that repeats: a resource request under a Reel, a question about your opening hours, or an enquiry about your service. Choose the channel and interaction first, then build the smallest useful journey. These feature guides explain what each capability does, how to configure it, and what to test before relying on it in a campaign.",
    guidance: [
      ["Begin with the person’s request", "A comment, an incoming DM, and a Story mention are different interactions. Give each one a response that fits its context. A resource requested under a post should receive that resource; a support question should reach a useful help route. Keep the language in your caption consistent with the reply."],
      ["Choose the channel deliberately", "Instagram supports private comment replies and supported conversation journeys. Linkar’s Facebook Page automations focus on public comment replies. Public wording needs to make sense to everyone reading the thread, and it should never ask for personal details. Check the capabilities shown for the actual connected account before planning a flow."],
      ["Test the destination as well as the message", "A successful reply is only useful if its link, collection step, or handoff works. Try the expected interaction and an exception from another account. Inspect your activity to confirm delivery, and use the destination’s own records for completed purchases or bookings. Review the flow again whenever the offer changes."],
    ],
  },
  solutions: {
    label: "Solutions", title: "Instagram Workflows for Creators & Businesses · Linkar",
    headline: "More time for the work you came here to do.",
    description: "Practical Instagram automation workflows for creators, shops, coaches, and service businesses, with examples and setup guides for each audience.",
    intro: "An automation should fit the way your business actually works. A creator delivering a preset needs a different journey from a restaurant sharing a menu or a coach preparing an enquiry. These solution guides focus on the requests each audience receives, the information worth collecting, and the point where a person should take over. Use them to plan a useful first workflow, then adapt the copy and destinations to your own offer.",
    guidance: [
      ["Start with a real recurring question", "Look at recent conversations before choosing a campaign. Find the answer you already send repeatedly and prepare it clearly. A maintained price page, a resource link, or a programme overview is often a better first automation than an elaborate journey built around a hypothetical customer."],
      ["Keep business commitments with the right process", "A sent booking link is not a reserved appointment. A product destination is not a completed sale. Linkar handles supported replies and configured collection; your store, scheduling tool, admissions process, or team confirms the final outcome. Each guide makes that handoff visible so your message can set an accurate expectation."],
      ["Make maintenance part of the workflow", "Assign someone to review messages and destinations when prices, dates, or availability change. Keep personal enquiries available to your team and check handed-off conversations regularly. Useful automation reduces repeated typing while preserving the judgement and care that belong to your business."],
    ],
  },
  templates: {
    label: "Workflow recipes", title: "Instagram & Facebook Automation Templates · Linkar",
    headline: "A good first reply starts with a clear plan.",
    description: `Browse ${templatePages.length} Instagram and Facebook Page workflow recipes for Linkar. Get sample messages, setup steps, and downloadable plans to adapt to your own campaigns.`,
    intro: "These recipes are practical starting points for a conversation you can build in Linkar. Each includes a sample message, a channel-specific setup plan, testing advice, and a downloadable text version. Replace the sample with your own offer, links, and response expectations. A recipe is a plan you adapt and test; it does not supply a freebie, create an external booking system, or publish an automation on your behalf.",
    guidance: [
      ["Choose the interaction before the copy", "Use a comment recipe for a request under a post, an incoming DM recipe for a message, and a Story recipe for the relevant Story event. Facebook Page recipes create public comment replies. The channel decides which next steps are supported, so do not assume every recipe can run unchanged everywhere."],
      ["Replace every destination and promise", "Bring your own resource, product page, support route, or booking link. Open each destination as a new visitor and check access from a phone. Review sample acknowledgements carefully: receiving an enquiry is different from confirming a place, verifying a giveaway entry, or resolving a support issue."],
      ["Test a normal route and an exception", "Try the requested keyword, an unrelated message, and any collection or eligibility step. For follower campaigns, inspect both follower states. For follow-ups, check delivery eligibility and skipping. Keep the downloaded plan with your campaign notes so another team member can understand the flow when the offer changes."],
    ],
  },
};

export const topicGuides: Record<SeoTopic, { title: string; paragraphs: readonly string[] }> = {
  comments: {
    title: "Plan the whole comment journey",
    paragraphs: [
      "Say in the caption and in the picture which word to write and what it brings. Choose the posts the automation listens to, so that it never answers under an unrelated one.",
      "Ask for it from another account and open the link as a visitor would. When an offer changes, go back to the older posts that still promise it.",
    ],
  },
  messages: {
    title: "Keep incoming message replies useful",
    paragraphs: [
      "Send three messages from another account: the one you expect, a longer sentence with the word in it, and something unrelated. Check that no second automation answers the same question.",
      "Answer only what you know for certain and leave the rest to your team. When the linked page changes, ask yourself the question again.",
    ],
  },
  stories: {
    title: "Choose the right Story interaction",
    paragraphs: [
      "A reply to your own Story and a mention in somebody else’s are two different things. Give each its own automation and its own words.",
      "Highlights outlive an offer, so remove the word when the offer ends. A mention is no permission to repost the picture: ask for that separately.",
    ],
  },
  leads: {
    title: "Collect the details that help your next reply",
    paragraphs: [
      "Say what you need the address for before you ask. Linkar checks its form, not whether the mailbox exists.",
      "An address given for one thing is no subscription to your newsletter. Ask only for what the enquiry needs, and read a few finished ones before you rely on them.",
    ],
  },
  followers: {
    title: "Make follower requirements transparent",
    paragraphs: [
      "If you use the check, say so in the post, before anybody comments. It runs when the person taps the button in your first message. A new follower who has not written gets nothing.",
      "Meta’s spam rules do not allow requiring a follow before someone gets what they were promised, and the connected account carries the risk. That is why the check is off in a new campaign. If you switch it on, test it with an account that follows you and with one that does not.",
    ],
  },
  team: {
    title: "Make the personal reply part of the plan",
    paragraphs: [
      "Decide what a person should answer: complaints, special requests and anything your prepared replies do not cover. Say in the automatic reply when somebody will be there.",
      "Name the colleague who looks after the inbox. They should see what has been said so far, and know when automatic replies may start again.",
    ],
  },
  insights: {
    title: "Read each stage on its own terms",
    paragraphs: [
      "A comment that matched, a message that arrived and a click are three different things. Compare the same number of days, and look at failed deliveries before you call an offer uninteresting.",
      "Orders, bookings and enrolments are counted in your shop or calendar, not here. Change one thing at a time and write down when you did.",
    ],
  },
  facebook: {
    title: "Write for a public Facebook thread",
    paragraphs: [
      "Linkar answers Facebook Page comments in public and does not write private messages there. Choose words that make sense to every reader, and never ask for an address or payment details in the thread.",
      "Test it with a question that matches and a comment that does not. An automatic thank-you is no ticket number, no valid giveaway entry and no receipt, so do not let it sound like one.",
    ],
  },
};

/** The downloaded plan, ending with its source so a shared copy still credits the page it came from. */
export function seoRecipeMarkdown(page: SeoPage, origin: string = publicSiteOrigin()): string {
  const rule = metaRules[page.topic];
  return [
    `# ${page.label}`, page.intro,
    `## Channel\n\n${page.topic === "facebook" ? `Facebook Page: public comment replies${facebookPagesWaiting ? `. ${facebookPagesWaiting}` : ""}` : "Instagram: supported incoming interactions"}`,
    "## Setup", ...page.steps.map(([title, body], index) => `${index + 1}. ${title}\n\n${body}`),
    `## Example incoming request\n\n${page.example.incoming}`,
    `## Sample reply to customise\n\n${page.example.reply}`,
    `## Next step\n\n${page.example.next}\n\n${page.example.note}`,
    `## ${page.tip[0]}\n\n${page.tip[1]}`,
    `## ${topicGuides[page.topic].title}\n\n${topicGuides[page.topic].paragraphs.join("\n\n")}`,
    ...(rule ? [`## What Instagram allows\n\n${rule.text}\n\n${rule.sources.map(({ label, href }) => `${label}: ${href}`).join("\n\n")}`] : []),
    "Replace all sample wording and destinations. This is a workflow plan, not an importable or already-published automation.",
    `Source: Linkar template library, ${origin}${seoPagePath(page)}`,
  ].join("\n\n") + "\n";
}
