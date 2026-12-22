import { describe, expect, it } from "vitest";
import { faqItems } from "@/src/components/marketing/marketing-content";
import { basicAutomationTemplates } from "@/src/lib/automation/templates";
import { getSeoPage, seoRecipeMarkdown, topicGuides, type SeoPage } from "./index";

/** The words a visitor reads before the questions: everything but the related links. */
function visibleText(page: SeoPage) {
  return [page.description, page.intro, ...page.benefits.flat(), ...page.steps.flat(), ...page.tip].join(" ");
}

// Meta's spam rules do not allow making people follow an account before they
// get what they were promised, and the customer's account carries the risk. The
// pages that sell the follow gate say so, and nothing starts with it on.
describe("follow gates", () => {
  it("is off in every template", () => {
    for (const template of basicAutomationTemplates) {
      const definition = template.setup.definition;
      if (definition.version === 2) expect(definition.followGate.required, template.id).toBe(false);
    }
  });

  it.each([
    ["features", "instagram-follow-gate"],
    ["templates", "follow-gated-freebie"],
    ["solutions", "digital-product-sellers"],
  ] as const)("names Meta's rule on /%s/%s", (collection, slug) => {
    const page = getSeoPage(collection, slug)!;
    expect(visibleText(page)).toMatch(/Meta’s (spam )?rules/);
  });

  it("says on both follow gate guides that the account carries the risk and the check starts off", () => {
    for (const page of [getSeoPage("features", "instagram-follow-gate")!, getSeoPage("templates", "follow-gated-freebie")!]) {
      expect(page.tip[1], page.slug).toMatch(/Instagram (acts on that, it limits or bans your account|can limit or ban an account)/);
      expect(visibleText(page), page.slug).toMatch(/check (is )?off/);
    }
    expect(topicGuides.followers.paragraphs.join(" ")).toContain("the connected account carries the risk");
    // The downloaded recipe is read without the page around it.
    expect(seoRecipeMarkdown(getSeoPage("templates", "follow-gated-freebie")!)).toContain("goes against Meta’s spam rules");
  });

  it("answers both questions on the home page without a promise nobody can keep", () => {
    const answer = (id: string) => faqItems.find((item) => item.id === id)?.answer ?? "";
    expect(answer("followers-only")).toContain("Meta’s spam rules do not allow");
    expect(answer("followers-only")).toContain("New campaigns start with this check off.");
    expect(answer("account-ban")).toMatch(/^No tool can promise that it won’t/);
  });
});
