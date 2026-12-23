import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ createServerClient: vi.fn(), getServerEnv: vi.fn() }));

vi.mock("@supabase/ssr", () => ({ createServerClient: mocks.createServerClient }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: mocks.getServerEnv }));

import { proxy } from "../proxy";

const visit = (path: string, method = "GET") =>
  proxy(new NextRequest(`https://app.linkar.in${path}`, { method, headers: { host: "app.linkar.in", origin: "https://app.linkar.in" } }));

describe("proxy: addresses that nothing of ours makes", () => {
  beforeEach(() => {
    mocks.createServerClient.mockReset();
    mocks.getServerEnv.mockReset().mockReturnValue({
      adminUrl: "https://admin.linkar.in",
      appUrl: "https://app.linkar.in",
      publicSiteUrl: "https://linkar.in",
      supabaseUrl: "https://example.supabase.co",
      supabasePublishableKey: "publishable-key",
    });
  });

  it("refuses a NUL character and %-codes that do not decode, before anything is looked up", async () => {
    for (const path of ["/api/contacts?q=%00", "/api/contacts/%00", "/api/automations/a%00b", "/api/automations/%ZZ", "/api/links/%ED%A0%80", "/r/%00", "/r/%ZZ", "/inbox?contact=%00", "/features/%ZZ"]) {
      expect((await visit(path)).status, path).toBe(400);
    }
    expect((await visit("/api/automations/%ZZ", "DELETE")).status).toBe(400);
    expect(await (await visit("/api/contacts?q=%00")).json()).toEqual({ error: "malformed_address" });
    expect(mocks.createServerClient).not.toHaveBeenCalled();
  });

  it("lets every other address through, also with accents, emoji, %-signs and broken codes in a search", async () => {
    for (const path of ["/api/contacts?q=caf%C3%A9%20%F0%9F%98%80", "/api/contacts?q=100%25", "/api/contacts?q=%ZZ", "/api/contacts/contact_1", "/r/diwali-sale", "/r/%E0%A4%A6", "/r/Diwali?utm_source=%2500"]) {
      const response = await visit(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("x-middleware-next"), path).toBe("1");
    }
  });
});
