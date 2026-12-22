import { describe, expect, it } from "vitest";
import { getSeoPage, type SeoPage } from "@/src/content/seo";
import { validateFlowDefinition } from "@/src/lib/automation/definition";
import { faqItems, storyChapters, workflowItems } from "./marketing-content";

const homeText = JSON.stringify([storyChapters, workflowItems, faqItems]);
const guideText = (page: SeoPage) => [page.intro, ...page.steps.flat(), ...page.tip, ...page.faq].join(" ");

describe("what the site says about answers", () => {
  it("matches the builder: questions are saved only together with an email address", () => {
    const definition = {
      version: 1,
      trigger: { type: "message", match: "any", keywords: [] },
      conditions: [],
      actions: [{ type: "send_text", text: "Happy to help." }],
      emailCapture: { confirmationText: "Thanks!", fields: [{ id: "goal", question: "What do you need?" }] },
    };
    expect(() => validateFlowDefinition(definition)).toThrow();
    expect(() => validateFlowDefinition({ ...definition, emailCapture: { ...definition.emailCapture, promptText: "What is your email?" } })).not.toThrow();
  });

  it("does not promise a saved answer on the home page", () => {
    expect(homeText).not.toMatch(/save (the|their) answer|remembers (the|their|useful) answer/i);
  });

  it("puts the email question first in both lead qualification guides", () => {
    for (const page of [getSeoPage("features", "instagram-lead-qualification")!, getSeoPage("templates", "lead-qualification")!]) {
      expect(guideText(page), page.collection).toMatch(/asks for (the|an) email (address )?first/i);
    }
  });
});

describe("what the site says about handing over", () => {
  it("says a person on the team starts it, not the automation", () => {
    expect(faqItems.find((item) => item.id === "human-takeover")?.answer).toMatch(/^Someone on your team /);
    for (const page of [getSeoPage("features", "instagram-human-handoff")!, getSeoPage("templates", "support-handoff")!]) {
      expect(guideText(page), page.collection).toMatch(/(your team starts|a person starts) (it|the handoff)/i);
      expect(guideText(page), page.collection).not.toMatch(/trigger a test (handoff|request)/i);
    }
  });
});
