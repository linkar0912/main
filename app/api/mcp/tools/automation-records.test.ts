import { afterEach, describe, expect, it, vi } from "vitest";

import type { FlowDefinitionV1 } from "@/src/lib/automation/types";
import type { RouteCall, RouteResult } from "@/src/lib/mcp/call-route";
import type { AutomationRecord } from "@/src/lib/repository";
import type { WorkspaceKeyPrincipal } from "@/src/lib/workspace-mcp/principal";

import type { Fields } from "../tool";

// What the tools do when a route is slow, breaks down, or answers with more
// than one answer holds. The routes themselves are in the Postgres tests.

vi.mock("server-only", () => ({}));

const { AUTOMATION_RECORD_TOOLS } = await import("./automation-records");

const KEY: WorkspaceKeyPrincipal = { keyId: "key_1", label: "Laptop", canWrite: true, expiresAt: "2027-12-01T00:00:00.000Z", userId: "user_1", email: "owner@example.test", workspaceId: "workspace_1", role: "OWNER" };

type Routes = Record<string, (call: RouteCall) => RouteResult>;
const ok = (body: unknown): RouteResult => ({ ok: true, status: 200, body });

/** Runs a tool on stand-ins for the routes, by "METHOD /path". */
async function run(name: string, input: Fields, routes: Routes) {
  const tool = AUTOMATION_RECORD_TOOLS.find((one) => one.name === name)!;
  const all: Routes = { "GET /api/meta/connection": () => ok({ data: [] }), "GET /api/facebook/connection": () => ok({ data: [] }), ...routes };
  const { content, isError } = await tool.run(tool.schema.parse(input), { key: KEY, call: async (_handler, call) => all[`${call.method} ${call.route}`](call) });
  const texts = content.map(({ text }) => text);
  return { isError: Boolean(isError), texts, value: texts[0].startsWith("{") ? JSON.parse(texts[0]) : null };
}

function automation(index: number, change: Partial<AutomationRecord> = {}): AutomationRecord {
  const definition: FlowDefinitionV1 = { version: 1, trigger: { type: "message", match: "keyword", keywords: ["price"] }, conditions: [], actions: [{ type: "send_text", text: "Hello" }] };
  const at = new Date(Date.UTC(2026, 10, 1) + index * 60_000).toISOString();
  return { id: `automation_${index}`, workspaceId: KEY.workspaceId, name: `Number ${index}`, status: "PAUSED", definition, priority: 0, createdAt: at, updatedAt: at, version: 1, ...change } as AutomationRecord;
}

describe("switching many", () => {
  const three = [automation(1), automation(2), automation(3)];
  const automationIds = three.map(({ id }) => id);
  const list = { "GET /api/automations": () => ok({ data: three }) };

  afterEach(() => vi.useRealTimers());

  it("starts none after a minute, so that the answer about the others still arrives", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const switched: string[] = [];
    const { value, isError } = await run("set_automation_status", { automationIds, status: "ACTIVE" }, {
      ...list,
      "PATCH /api/automations/[id]": ({ params }) => {
        switched.push(params!.id);
        vi.setSystemTime(Date.now() + 40_000);
        return ok({ data: {} });
      },
    });
    expect(isError).toBe(false);
    expect(switched).toEqual(automationIds.slice(0, 2));
    expect(value.automations.map(({ outcome }: Fields) => outcome)).toEqual(["switched_on", "switched_on", "not_tried"]);
    expect(value).toMatchObject({ message: "2 of 3 are switched on now. The others say why not.", next: expect.stringContaining("Call again with those") });
  });

  it("still says what is done when one breaks down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { value, isError } = await run("set_automation_status", { automationIds, status: "ACTIVE" }, {
      ...list,
      "PATCH /api/automations/[id]": ({ params }) => {
        if (params!.id === automationIds[1]) throw new Error("The database went away at 10.0.0.1");
        return ok({ data: {} });
      },
    });
    expect(isError).toBe(false);
    expect(value.automations.map(({ outcome }: Fields) => outcome)).toEqual(["switched_on", "unclear", "switched_on"]);
    expect(value.automations[1].message).toContain("Look at its status");
    expect(JSON.stringify(value)).not.toContain("10.0.0.1");
  });
});

describe("long answers", () => {
  it("are never cut in the middle of an automation, and the next page goes on from there", async () => {
    const longest = Array.from({ length: 100 }, (_, index) => automation(index, {
      name: "N".repeat(120),
      definition: { ...automation(0).definition, trigger: { type: "message", match: "keyword", keywords: Array.from({ length: 50 }, (_, word) => `${word} `.padEnd(100, "k")) } } as FlowDefinitionV1,
    }));
    const routes: Routes = { "GET /api/automations": () => ok({ data: longest }) };
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const { value, texts } = await run("list_automations", { limit: 100, cursor }, routes);
      expect(texts).toHaveLength(1);
      expect(value.automations[0]).toMatchObject({ moreKeywords: 42 });
      seen.push(...value.automations.map((row: Fields) => row.automationId));
      cursor = value.cursor;
    } while (cursor);
    expect(seen).toEqual(longest.map(({ id }) => id).reverse());
  });

  it("of an export end after a whole line and say where the rest is", async () => {
    const line = (index: number) => `participant_${index},automation_1,LINK_SENT,guide,'1790`;
    const table = (count: number) => ["participant_id,automation_id,state,matched_keyword,media_id", ...Array.from({ length: count }, (_, index) => line(index))].join("\n");
    const whole = await run("export_automation_people", { automationId: "automation_1" }, { "GET /api/insights/export": () => ok(table(20)) });
    expect(whole.texts[0]).toBe(table(20));
    expect(whole.texts.join(" ")).not.toContain("Export CSV");

    // One that is only just too long, and one that the route call has cut already.
    for (const answered of [ok(table(1_500)), { ...ok(table(5_000).slice(0, 100_010)), cut: true }]) {
      const { texts, isError } = await run("export_automation_people", { automationId: "automation_1" }, { "GET /api/insights/export": () => answered });
      expect(isError).toBe(false);
      const lines = texts[0].split("\n");
      expect(lines.length).toBeGreaterThan(1_000);
      expect(lines.at(-1)).toBe(line(lines.length - 2));
      expect(texts.join(" ")).toContain("press Export CSV");
    }
  });
});

describe("when something is missing", () => {
  it("keeps the words of a route that refuses in plain text", async () => {
    const { value, isError } = await run("export_automation_people", { automationId: "automation_1" }, {
      "GET /api/insights/export": () => ({ ok: false, status: 429, body: "Too many exports. Try again in a few minutes." }),
    });
    expect(isError).toBe(true);
    expect(value).toMatchObject({ status: 429, message: "Too many exports. Try again in a few minutes." });
  });

  it("does not call an account disconnected because the list of accounts did not load", async () => {
    const { value } = await run("list_automations", {}, {
      "GET /api/automations": () => ok({ data: [automation(1, { provider: "INSTAGRAM", instagramAccountId: "1789" }), automation(2, { provider: "FACEBOOK", facebookPageId: "42" })] }),
      "GET /api/meta/connection": () => ({ ok: false, status: 503, body: { error: "unavailable" } }),
    });
    expect(value.automations.map(({ account }: Fields) => account)).toEqual(["not_connected", "could_not_be_loaded"]);
  });
});
