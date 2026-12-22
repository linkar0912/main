import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getClaims: vi.fn(),
  createServerClient: vi.fn(),
  getServerEnv: vi.fn(),
}));

vi.mock("@supabase/ssr", () => ({ createServerClient: mocks.createServerClient }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: mocks.getServerEnv }));

import { proxy } from "../proxy";

const PRODUCTION = {
  adminUrl: "https://admin.linkar.in",
  appUrl: "https://app.linkar.in",
  publicSiteUrl: "https://linkar.in",
  supabaseUrl: "https://example.supabase.co",
  supabasePublishableKey: "publishable-key",
};

// Behind Traefik the app always sees plain HTTP on an internal address, and
// Traefik writes "http" into X-Forwarded-Proto for every visitor.
type Visit = { path: string; host?: string; method?: string; visitor?: string | null; headers?: Record<string, string> };

async function visit({ path, host = "linkar.in", method = "GET", visitor = '{"scheme":"http"}', headers = {} }: Visit) {
  const response = await proxy(new NextRequest(`http://10.0.1.7:3000${path}`, {
    method,
    headers: { host, "x-forwarded-host": host, "x-forwarded-proto": "http", ...(visitor === null ? {} : { "cf-visitor": visitor }), ...headers },
  }));
  return { status: response.status, location: response.headers.get("location"), cache: response.headers.get("cache-control") };
}

describe("proxy: from http to https", () => {
  beforeEach(() => {
    mocks.getClaims.mockReset().mockResolvedValue({ data: null, error: new Error("signed out") });
    mocks.createServerClient.mockReset().mockReturnValue({ auth: { getClaims: mocks.getClaims } });
    mocks.getServerEnv.mockReset().mockReturnValue(PRODUCTION);
  });

  it("moves a visitor on http to the same page on https, once and for good", async () => {
    for (const [host, path] of [
      ["linkar.in", "/"],
      ["linkar.in", "/pricing?interval=annual"],
      ["linkar.in", "/features/instagram-comment-to-dm"],
      ["app.linkar.in", "/login?next=%2Fautomations"],
      ["app.linkar.in", "/signup?invite=abc"],
      ["app.linkar.in", "/reset-password"],
      ["app.linkar.in", "/dashboard"],
      ["admin.linkar.in", "/login"],
      ["admin.linkar.in", "/admin/plans"],
    ]) {
      const { status, location } = await visit({ host, path });
      expect({ status, location }, `${host}${path}`).toEqual({ status: 308, location: `https://${host}${path}` });
    }
    // Nobody's session is looked at over an unencrypted connection.
    expect(mocks.getClaims).not.toHaveBeenCalled();
  });

  it("needs one hop when the page also lives on another host", async () => {
    expect(await visit({ host: "linkar.in", path: "/login?plan=creator" })).toMatchObject({ status: 307, location: "https://app.linkar.in/login?plan=creator" });
    expect(await visit({ host: "app.linkar.in", path: "/pricing" })).toMatchObject({ status: 308, location: "https://linkar.in/pricing" });
    expect(await visit({ host: "app.linkar.in", path: "/" })).toMatchObject({ status: 307, location: "https://app.linkar.in/dashboard" });
    expect(await visit({ host: "admin.linkar.in", path: "/" })).toMatchObject({ status: 307, location: "https://admin.linkar.in/admin" });
  });

  it("does not loop: what it points to is served", async () => {
    const first = await visit({ host: "linkar.in", path: "/pricing" });
    expect(first.location).toBe("https://linkar.in/pricing");
    // The second request comes back over https, with Traefik still saying http.
    expect(await visit({ host: "linkar.in", path: "/pricing", visitor: '{"scheme":"https"}' })).toMatchObject({ status: 200, location: null });
  });

  it("stays out of shared caches, so nobody on https is ever handed it", async () => {
    expect((await visit({ path: "/pricing" })).cache).toBe("private");
  });

  it("redirects only GET and HEAD that Cloudflare says came over http", async () => {
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const visitor of ['{"scheme":"http"}', '{"scheme":"https"}', null]) {
        for (const forwarded of ["http", "https"]) {
          for (const path of ["/pricing", "/api/automations"]) {
            const { status, location } = await visit({ path, method, visitor, headers: { "x-forwarded-proto": forwarded } });
            const expected = visitor === '{"scheme":"http"}' && (method === "GET" || method === "HEAD");
            expect({ status, location }, `${method} ${path} cf-visitor=${visitor} x-forwarded-proto=${forwarded}`)
              .toEqual(expected ? { status: 308, location: `https://linkar.in${path}` } : { status: 200, location: null });
          }
        }
      }
    }
  });

  it("leaves health checks and notices from Meta and Razorpay alone", async () => {
    for (const path of [
      "/api/health", "/api/health/live",
      "/api/meta/webhook?hub.mode=subscribe&hub.challenge=1", "/api/meta/deauthorize", "/api/meta/data-deletion",
      "/api/facebook/webhook", "/api/facebook/deauthorize", "/api/facebook/data-deletion",
      "/api/razorpay/webhook",
    ]) {
      for (const method of ["GET", "HEAD"]) {
        expect(await visit({ host: "app.linkar.in", path, method }), `${method} ${path}`).toMatchObject({ status: 200, location: null });
      }
      // They do not read the settings either, so they answer even when those are broken.
      expect(mocks.getServerEnv, path).not.toHaveBeenCalled();
      expect(await visit({ host: "app.linkar.in", path, method: "POST" }), `POST ${path}`).toMatchObject({ status: 200, location: null });
      mocks.getServerEnv.mockClear();
    }
  });

  it("ignores a header that is not what Cloudflare sends", async () => {
    for (const visitor of ["", "http", "null", "[]", '"http"', "{}", "{scheme:http}", '{"scheme":"HTTP"}', '{"scheme":"ftp"}', '{"scheme":["http"]}', '{"scheme":"http"', '{"other":"http"}']) {
      expect(await visit({ path: "/pricing", visitor }), visitor).toMatchObject({ status: 200, location: null });
    }
  });

  it("only ever points at Linkar's own addresses", async () => {
    for (const host of ["evil.example", "10.0.1.7:3000", "localhost:3000", "linkar.in.evil.example"]) {
      expect((await visit({ host, path: "/pricing" })).location, host).toBeNull();
    }
    const odd = await visit({ host: "linkar.in", path: "/features//evil.example/%2e%2e?x=//evil.example" });
    expect(new URL(odd.location!).origin).toBe("https://linkar.in");
    expect(await visit({ host: "LINKAR.IN:80", path: "/pricing" })).toMatchObject({ status: 308, location: "https://linkar.in/pricing" });
  });

  it("does nothing where the site itself runs on http", async () => {
    mocks.getServerEnv.mockReturnValue({ ...PRODUCTION, adminUrl: "http://localhost:3000", appUrl: "http://localhost:3000", publicSiteUrl: "http://localhost:3000" });
    expect(await visit({ host: "localhost:3000", path: "/pricing" })).toMatchObject({ status: 200, location: null });
  });
});
