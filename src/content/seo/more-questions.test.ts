import { describe, expect, it } from "vitest";
import { BILLING_PLANS, FREE_BILLING_PLAN } from "@/src/lib/billing/catalog";
import { findMatchedKeyword } from "@/src/lib/automation/match";
import { MAX_KEYWORDS, MAX_MEDIA_IDS } from "@/src/lib/automation/definition";
import { MANUAL_REPLY_PAUSE_MS } from "@/src/lib/automation/manual-reply";
import { isPersonOpeningLink } from "@/src/lib/link-visitor";
import { moreQuestions } from "./more-questions";
import { getSeoPage, seoPagePath, seoPages, type SeoPage } from "./index";

const answerTo = (page: SeoPage | undefined, question: RegExp) => page!.moreFaq.find(([title]) => question.test(title))![1];

describe("the questions of each guide", () => {
  it("gives every guide two to four more of its own, each answered in a short paragraph", () => {
    for (const page of seoPages) {
      expect(page.moreFaq.length, seoPagePath(page)).toBeGreaterThanOrEqual(2);
      expect(page.moreFaq.length, seoPagePath(page)).toBeLessThanOrEqual(4);
      for (const [question, answer] of page.moreFaq) {
        expect(question, seoPagePath(page)).toMatch(/\?’?$/);
        expect(question.length, question).toBeLessThanOrEqual(90);
        const words = answer.split(/\s+/).length;
        expect(words, question).toBeGreaterThanOrEqual(40);
        expect(words, question).toBeLessThanOrEqual(80);
        expect(`${question} ${answer}`, question).not.toMatch(/\u2014|\bpayload\b|\brecipient|\bwebhook/i);
      }
    }
  });

  it("asks nothing twice and writes for no guide that does not exist", () => {
    const questions = seoPages.flatMap((page) => [page.faq, ...page.moreFaq]).map(([question]) => question);
    expect(new Set(questions).size).toBe(questions.length);
    const paths = new Set(seoPages.map(seoPagePath));
    expect(Object.keys(moreQuestions).filter((path) => !paths.has(path))).toEqual([]);
  });

  it("speaks to shops and creators in India on at least half of the guides", () => {
    const indian = /₹|GST|\bUPI\b|\bCOD\b|cash on delivery|Hindi|Tamil|Marathi|Bengali|Diwali|Holi|Eid|Rakhi|\bIST\b|India|kitna|kitne|bhejo|chahiye|\bHaldi\b|Mumbai|Pune|Thane|Swiggy|RERA|[\u0900-\u097F]/i;
    const count = seoPages.filter((page) => page.moreFaq.some(([question, answer]) => indian.test(`${question} ${answer}`))).length;
    expect(count).toBeGreaterThanOrEqual(seoPages.length / 2);
  });
});

describe("what the answers promise", () => {
  it("is what the keyword matcher does", () => {
    const answer = answerTo(getSeoPage("features", "instagram-keyword-replies"), /capital letters/i);
    expect(answer).toContain("OPEN is found in ‘are you open?’ but not in ‘opening’");
    expect(findMatchedKeyword("are you open?", ["OPEN"])).toBe("OPEN");
    expect(findMatchedKeyword("opening", ["OPEN"])).toBeUndefined();
    expect(findMatchedKeyword("Price", ["PRICE"])).toBe("PRICE");
    expect(findMatchedKeyword("कीमत क्या है?", ["कीमत"])).toBe("कीमत");
    expect(findMatchedKeyword("ரேட் என்ன", ["ரேட்"])).toBe("ரேட்");
    expect(findMatchedKeyword("🔥🔥", ["🔥"])).toBe("🔥");
    expect(findMatchedKeyword("pric", ["price"])).toBeUndefined();

    expect(answerTo(getSeoPage("templates", "dm-price-list"), /which words/i)).toContain("‘happy’ does not set it off");
    expect(findMatchedKeyword("happy to see this", ["PP"])).toBeUndefined();
    expect(findMatchedKeyword("pp please", ["PP"])).toBe("PP");
  });

  it("names the limits the product has", () => {
    expect(answerTo(getSeoPage("features", "instagram-keyword-replies"), /how many words/i)).toContain(`Up to ${MAX_KEYWORDS}`);
    expect(answerTo(getSeoPage("features", "facebook-post-specific-replies"), /how many posts/i)).toContain(`Up to ${MAX_MEDIA_IDS}`);
    expect(answerTo(getSeoPage("templates", "support-handoff"), /how long/i)).toContain(`${MANUAL_REPLY_PAUSE_MS / 3_600_000} hours`);
    const shop = answerTo(getSeoPage("solutions", "small-businesses"), /cost/i);
    expect(shop).toContain(`${FREE_BILLING_PLAN.automationLimit} automations`);
    expect(shop).toContain(`₹${BILLING_PLANS.creator.monthlyPaise / 100} a month`);
    // Recurring UPI is not confirmed for Linkar's own subscriptions, and prices are worded as on the pricing page.
    expect(shop).not.toMatch(/\bUPI\b/);
    expect(seoPages.flatMap((page) => page.moreFaq).filter(([, answer]) => /GST included/.test(answer))).toEqual([]);
  });

  it("puts the promised link in the chat, because Linkar may not be able to send emails", () => {
    const recipe = getSeoPage("templates", "email-resource-delivery")!;
    const capture = getSeoPage("features", "instagram-email-capture")!;
    expect(recipe.steps[0][1]).toMatch(/thank-you message/);
    expect(capture.intro).toMatch(/thank-you message/);
    expect(JSON.stringify([recipe, capture])).not.toMatch(/fulfilment|configured (delivery|email)/);
    // The builder shows EmailNotReadyNote beside the email while the server has no email settings.
    const answer = answerTo(recipe, /send the email itself/i);
    expect(answer).toMatch(/^Only when the builder shows no warning/);
    expect(answer).toMatch(/thank-you message/);
  });

  it("says when a reminder is dropped, how far STOP reaches, and which visits are not counted", () => {
    const followUps = getSeoPage("features", "instagram-dm-follow-ups")!;
    expect(followUps.faq[1]).toMatch(/has answered in the meantime/);
    expect(getSeoPage("templates", "offer-follow-up")!.benefits[1][1]).toMatch(/may have answered already/);

    // Instagram gives the same person another id for every account they write to.
    const stop = answerTo(getSeoPage("templates", "offer-follow-up"), /how many check-ins/i);
    expect(stop).toMatch(/any other on that Instagram account/);
    expect(stop).not.toMatch(/in your workspace/);

    const preview = new Request("https://linkar.example/r/sale", { headers: { "user-agent": "WhatsApp/2.23.20.0" } });
    expect(isPersonOpeningLink(preview)).toBe(false);
    expect(getSeoPage("features", "instagram-link-tracking")!.steps[2][1]).toMatch(/leaves out link previews/);
  });
});
