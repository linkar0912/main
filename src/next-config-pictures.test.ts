import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

async function configFor(environment: "production" | "development") {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", environment);
  return (await import("../next.config")).default;
}

type Rule = { source: string; headers: Array<{ key: string; value: string }> };

function cacheControl(rules: Rule[], path: string): string | undefined {
  // Next's `/:path*` rules in this config are plain prefixes.
  const matching = rules.filter(({ source }) => path === source || (source.endsWith("/:path*") && path.startsWith(source.slice(0, -":path*".length))));
  return matching.flatMap(({ headers }) => headers).filter(({ key }) => key === "Cache-Control").at(-1)?.value;
}

const maxAge = (value: string | undefined) => Number(/(?:^|[ ,])max-age=(\d+)/.exec(value ?? "")?.[1] ?? 0);

afterEach(() => vi.unstubAllEnvs());

describe("how long pictures may be kept", () => {
  it("lets browsers and Cloudflare keep the files in public/, where Next alone says max-age=0", async () => {
    const rules = (await (await configFor("production")).headers!()) as Rule[];
    for (const path of ["/marketing/linkar-hero-indian-relaxed.webp", "/marketing/seo/x.webp", "/brand/linkar-logo.png", "/brand/payments/visa.svg"]) {
      const value = cacheControl(rules, path);
      expect(value, path).toMatch(/^public, /);
      expect(maxAge(value), path).toBeGreaterThanOrEqual(60 * 60);
      // Their names do not change with their content, so a replaced picture has
      // to show up by itself: never a year, never "immutable".
      expect(maxAge(value), path).toBeLessThanOrEqual(24 * 60 * 60);
      expect(value, path).not.toContain("immutable");
    }
    // Every folder of pictures is covered, so a new one is not forgotten.
    for (const entry of readdirSync("public", { withFileTypes: true }).filter((item) => item.isDirectory())) {
      expect(cacheControl(rules, `/${entry.name}/file.png`), entry.name).toBeTruthy();
    }
  });

  it("does not touch pages, the API or Next's own files", async () => {
    const rules = (await (await configFor("production")).headers!()) as Rule[];
    for (const path of ["/", "/pricing", "/dashboard", "/api/automations", "/_next/static/chunks/a.js", "/_next/image", "/marketing-tips"]) {
      expect(cacheControl(rules, path), path).toBeUndefined();
    }
  });

  it("does not shorten how long the resized copies are kept", async () => {
    const config = await configFor("production");
    const rules = (await config.headers!()) as Rule[];
    // Next keeps a resized copy for the larger of the two.
    expect(config.images!.minimumCacheTTL!).toBeGreaterThan(maxAge(cacheControl(rules, "/marketing/a.webp")));
  });

  it("shows a replaced picture at once while developing", async () => {
    const rules = (await (await configFor("development")).headers!()) as Rule[];
    expect(cacheControl(rules, "/marketing/a.webp")).toBeUndefined();
  });
});
