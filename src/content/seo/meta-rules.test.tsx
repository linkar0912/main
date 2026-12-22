// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MESSAGING_WINDOW_MS } from "@/src/lib/messaging-window";
import { notesVariants } from "@/src/components/marketing/seo/sections/notes";
import { getSeoPages, seoPages, seoRecipeMarkdown, type SeoTopic } from "./index";
import { META_RULES_CHECKED, metaRules } from "./meta-rules";
import { SEO_CONTENT_UPDATED } from "./types";

afterEach(cleanup);

const instagramTopics: readonly SeoTopic[] = ["comments", "messages", "stories", "leads", "followers", "team"];

describe("what Instagram allows", () => {
  it("states the time limits in numbers, for every kind of Instagram conversation", () => {
    expect(Object.keys(metaRules).sort()).toEqual([...instagramTopics].sort());
    const hours = `${MESSAGING_WINDOW_MS / 3_600_000} hours`;
    for (const [topic, rule] of Object.entries(metaRules)) {
      expect(rule.text, topic).toContain(hours);
      expect(rule.text, topic).not.toMatch(/\u2014|supported messaging window/);
      expect(rule.sources.length, topic).toBeGreaterThan(0);
      for (const { href } of rule.sources) expect(href, topic).toMatch(/^https:\/\/(developers\.facebook\.com|transparency\.meta\.com)\//);
    }
    for (const topic of ["comments", "followers"] as const) {
      expect(metaRules[topic]?.text).toMatch(/one private reply/i);
      expect(metaRules[topic]?.text).toContain("seven days");
    }
    expect(META_RULES_CHECKED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(META_RULES_CHECKED <= SEO_CONTENT_UPDATED).toBe(true);
  });

  it.each(Object.entries(notesVariants))("shows the rule and where Meta says so in the %s notes, and nothing on other guides", (_variant, Notes) => {
    for (const topic of new Set(seoPages.map((page) => page.topic))) {
      const page = seoPages.find((candidate) => candidate.topic === topic)!;
      const { container } = render(<Notes page={page} />);
      const rule = metaRules[topic];
      const box = container.querySelector("[data-meta-rule]");
      if (!rule) {
        expect(box, topic).toBeNull();
      } else {
        expect(box?.textContent, topic).toContain(rule.text);
        expect(Array.from(box!.querySelectorAll("a"), (link) => link.getAttribute("href")), topic).toEqual(rule.sources.map(({ href }) => href));
        expect(box?.querySelector("time")?.getAttribute("datetime"), topic).toBe(META_RULES_CHECKED);
      }
      cleanup();
    }
  });

  it("comes along in the downloaded plan", () => {
    for (const page of getSeoPages("templates")) {
      const plan = seoRecipeMarkdown(page);
      const rule = metaRules[page.topic];
      if (!rule) {
        expect(plan, page.slug).not.toContain("What Instagram allows");
        continue;
      }
      expect(plan, page.slug).toContain(`## What Instagram allows\n\n${rule.text}`);
      for (const { href } of rule.sources) expect(plan, page.slug).toContain(href);
    }
  });
});
