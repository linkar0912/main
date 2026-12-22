import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getSeoPage } from "./index";

// The acceptable use policy lets someone run Linkar for a client only through a
// workspace the client can see and control. The guide that invites agencies has
// to say so before they set anything up.
describe("the guide for agencies", () => {
  const page = getSeoPage("solutions", "social-media-agencies")!;

  it("repeats the rule the acceptable use policy sets", () => {
    expect(readFileSync("app/acceptable-use/page.tsx", "utf8")).toContain("except through a workspace they can see and control");
    expect(page.intro).toMatch(/each client a workspace of their own/i);
    expect(page.intro).toContain("see and control");
    expect(page.intro).toContain("acceptable use policy");
  });

  it("says how that works in practice", () => {
    expect(page.benefits[0][0]).toBe("One workspace for each client");
    expect(page.steps.flat().join(" ")).toMatch(/invites? your team/);
    expect(page.tip[1]).toContain("Each workspace has its own plan");
  });
});
