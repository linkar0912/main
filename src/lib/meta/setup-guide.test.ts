import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const guide = readFileSync("docs/meta-app-review.md", "utf8");

/** The addresses Meta calls. One missing from the guide is one nobody enters in Meta's dashboard. */
describe("the Meta setup guide", () => {
  it.each(["meta", "facebook"])("lists every address of api/%s that Meta calls", (area) => {
    const callbacks = ["oauth/callback", "webhook", "deauthorize", "data-deletion"].map((path) => `/api/${area}/${path}`);
    for (const path of callbacks) {
      expect(existsSync(`app${path}/route.ts`), path).toBe(true);
      expect(guide).toContain(`\`https://app.linkar.in${path}\``);
    }
  });
});
