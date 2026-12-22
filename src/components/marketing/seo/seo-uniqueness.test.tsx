// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { seoPagePath, seoPages } from "@/src/content/seo";
import { SeoLandingPage } from "./seo-page";

vi.mock("next/navigation", () => ({ usePathname: () => "/features" }));

/** Draws all the guides at once, which takes well over the usual five seconds on a busy machine. */
const ALL_GUIDES_MS = 120_000;

/** What a reader sees between the header and the footer, menus left out, as lower-case words. */
function visibleWords(html: string): string[] {
  const main = new DOMParser().parseFromString(html, "text/html").querySelector("main")!;
  for (const node of Array.from(main.querySelectorAll("nav, script, style"))) node.remove();
  const texts: string[] = [];
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) texts.push(walker.currentNode.textContent ?? "");
  return texts.join(" ").toLowerCase().replace(/[^\p{L}\p{N}₹]+/gu, " ").trim().split(" ");
}

/** Every run of five words, the unit the October audit counted in. */
function runsOfFive(words: string[]): Set<string> {
  return new Set(words.slice(0, -4).map((_, index) => words.slice(index, index + 5).join(" ")));
}

describe("the guides as a visitor reads them", () => {
  it("says mostly things on each guide that no other guide says", () => {
    const guides = seoPages.map((page) => ({
      path: seoPagePath(page),
      runs: runsOfFive(visibleWords(renderToStaticMarkup(<SeoLandingPage page={page} />))),
    }));
    const pagesWith = new Map<string, number>();
    for (const { runs } of guides) for (const run of runs) pagesWith.set(run, (pagesWith.get(run) ?? 0) + 1);

    const shares = guides.map(({ path, runs }) => ({
      path,
      own: ([...runs].filter((run) => pagesWith.get(run) === 1).length / runs.size) * 100,
    }));
    // The shared frame (menus of steps, plans, buttons, topic notes) is the rest.
    expect(shares.filter(({ own }) => own < 40).map(({ path, own }) => `${path} ${own.toFixed(1)}%`)).toEqual([]);
    expect(shares.reduce((sum, { own }) => sum + own, 0) / shares.length).toBeGreaterThan(45);
  }, ALL_GUIDES_MS);
});
