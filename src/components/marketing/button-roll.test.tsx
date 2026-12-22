// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ButtonRoll } from "./button-roll";

afterEach(cleanup);

describe("ButtonRoll", () => {
  it("names a real action while keeping the copy that rolls in decorative", () => {
    render(
      <a href="/signup">
        <ButtonRoll label="Get started" />
      </a>,
    );

    const action = screen.getByRole("link", { name: "Get started" });
    const accessibleCopy = screen.getByText("Get started", {
      selector: "span:not([aria-hidden])",
    });
    const animatedCopy = action.querySelector('[aria-hidden="true"]');

    expect(action.getAttribute("href")).toBe("/signup");
    expect(action.contains(accessibleCopy)).toBe(true);
    expect(animatedCopy?.getAttribute("data-label")).toBe("Get started");
  });

  it("writes the label into the page once, so a search result never repeats it", () => {
    const text = renderToStaticMarkup(<a href="/signup"><ButtonRoll label="Get started" /></a>).replace(/<[^>]+>/g, "");
    expect(text).toBe("Get started");

    // The second copy is drawn by the stylesheet, from the attribute above.
    const stylesheet = readFileSync(path.join(process.cwd(), "src/components/marketing/primitives.module.css"), "utf8");
    expect(stylesheet).toMatch(/\.buttonRollCopySecondary::before \{\s*content: attr\(data-label\);\s*\}/);
  });
});
