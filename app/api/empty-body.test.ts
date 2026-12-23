import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const session = { userId: "user_1", email: "owner@example.com", workspaceId: "ws_1" };
let repository = createMemoryRepository();
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: vi.fn(async () => session) }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/lib/env")>();
  return { ...original, getServerEnv: () => ({ ...original.getServerEnv(), metaTokenEncryptionKey: "k".repeat(32), facebookTokenEncryptionKey: "k".repeat(32) }) };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const page = await import("./facebook/connection/route");
const pageChoice = await import("./facebook/oauth/select/route");
const instagram = await import("./meta/connection/route");
const retry = await import("./automations/[id]/activity/retry/route");
const automations = await import("./automations/route");
const automation = await import("./automations/[id]/route");

const context = { params: Promise.resolve({ id: "automation_1" }) };
const request = (method: string, body: string) => new Request("https://app.linkar.in/api/x", { method, body, headers: { "content-type": "application/json", origin: "https://app.linkar.in" } });

beforeEach(async () => {
  repository = createMemoryRepository();
  await repository.ensureWorkspace("ws_1", session.email, session.userId);
});

// "null" is valid JSON, so reading it does not fail; reading a field of it does.
describe.each(["null", "5", "[]"])("a request whose body is %s", (body) => {
  it.each<[string, () => Promise<Response>]>([
    ["disconnecting a Page", () => page.DELETE(request("DELETE", body))],
    ["choosing a Page", () => pageChoice.POST(request("POST", body))],
    ["disconnecting an Instagram account", () => instagram.DELETE(request("DELETE", body))],
    ["sending a step again", () => retry.POST(request("POST", body), context)],
    ["creating an automation", () => automations.POST(request("POST", body))],
  ])("is refused as incomplete when %s", async (_case, call) => {
    const response = await call();
    expect(response.status).toBe(400);
    expect((await response.json()).error).toEqual(expect.any(String));
  });

  it("is refused when changing an automation", async () => {
    expect((await automation.PATCH(request("PATCH", body), context)).status).toBeLessThan(500);
  });
});
