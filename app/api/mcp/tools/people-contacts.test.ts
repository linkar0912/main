import { beforeEach, describe, expect, it, vi } from "vitest";

import * as contactRoute from "@/app/api/contacts/[id]/route";
import * as exportRoute from "@/app/api/contacts/export/route";
import * as contactsRoute from "@/app/api/contacts/route";
import type { RouteCall, RouteHandler, RouteResult } from "@/src/lib/mcp/call-route";
import type { WorkspaceKeyPrincipal } from "@/src/lib/workspace-mcp/principal";

import { CONTACT_TOOLS } from "./people-contacts";

// What the tools ask of the routes and make of their answers. The whole way to
// a database is in people.postgres.test.ts.

vi.mock("server-only", () => ({}));

const KEY: WorkspaceKeyPrincipal = { keyId: "key_1", label: "Laptop", canWrite: true, expiresAt: "2027-01-01T00:00:00.000Z", userId: "user_me", email: "me@example.test", workspaceId: "workspace_1", role: "OWNER" };
const routes = vi.fn<(handler: RouteHandler, call: RouteCall) => Promise<RouteResult>>();

async function run(name: string, input: Record<string, unknown>) {
  const tool = CONTACT_TOOLS.find((one) => one.name === name)!;
  const result = await tool.run(tool.schema.parse(input), { key: KEY, call: routes });
  const texts = result.content.map(({ text }) => text);
  let value: Record<string, any> = {};
  try { value = JSON.parse(texts[0]); } catch { /* a file */ }
  return { isError: Boolean(result.isError), value, texts };
}
const ok = (data: unknown): RouteResult => ({ ok: true, status: 200, body: { data } });
const WHICH = { search: "asha", stage: "customer", tag: "vip", optedOut: false, hasEmail: true, automationId: "automation_1", lastSeenFrom: "2026-12-01T00:00:00Z", lastSeenBefore: "2026-12-20T00:00:00Z", firstSeenFrom: "2026-11-01T00:00:00Z", firstSeenBefore: "2026-12-01T00:00:00Z" };
const { search: _search, stage: _stage, ...FILTERS } = WHICH;

beforeEach(() => { routes.mockReset(); });

describe("which contacts", () => {
  it("is asked of the list and of the export in the same words", async () => {
    routes.mockResolvedValueOnce(ok({ contacts: [], counts: { NEW: 4, CUSTOMER: 0 }, count: 4 }));
    expect((await run("list_contacts", { ...WHICH, limit: 5, cursor: "c" })).value).toEqual({ total: 0, perStage: { new: 4, customer: 0 }, contacts: [] });
    routes.mockResolvedValueOnce({ ok: true, status: 200, body: "contact_id,last_seen_at\n" });
    await run("export_contacts", WHICH);
    expect(routes.mock.calls).toEqual([
      [contactsRoute.GET, { method: "GET", route: "/api/contacts", query: { scope: "all", q: "asha", leadStatus: "CUSTOMER", ...FILTERS, limit: 5, cursor: "c", enrich: 1 } }],
      [exportRoute.GET, { method: "GET", route: "/api/contacts/export", query: { q: "asha", leadStatus: "CUSTOMER", ...FILTERS } }],
    ]);
  });

  it("names the account once, or for each person when there are several", async () => {
    const person = (id: string, instagramAccountId: string, more = {}) => ({ id, instagramAccountId, leadStatus: "NEW", tags: [], score: 0, ...more });
    routes.mockResolvedValueOnce(ok({ contacts: [person("a", "ig_1"), person("b", "ig_1")], counts: {}, count: 2 }));
    expect((await run("list_contacts", {})).value).toMatchObject({ instagramAccountId: "ig_1", contacts: [{ contactId: "a", stage: "new", score: 0 }, { contactId: "b" }] });
    routes.mockResolvedValueOnce(ok({ contacts: [person("a", "ig_1", { assigneeUserId: "user_mate" }), person("b", "ig_2")], counts: {}, count: 2 }));
    // The names are missing, the contacts are not.
    routes.mockResolvedValueOnce({ ok: false, status: 500, body: null });
    expect((await run("list_contacts", {})).value.contacts).toMatchObject([{ contactId: "a", instagramAccountId: "ig_1", owner: "teammate" }, { contactId: "b", instagramAccountId: "ig_2" }]);
  });
});

describe("update_contact", () => {
  it("replaces notes only as they were read, and gives the old ones back", async () => {
    routes.mockResolvedValueOnce(ok({ contact: { notes: "Call back at 5" } })).mockResolvedValueOnce(ok({ tags: [], leadStatus: "NEW", notes: "Paid" }));
    expect((await run("update_contact", { contactId: "contact_1", notes: "Paid" })).value).toMatchObject({ changed: { notes: "Paid" }, before: { notes: "Call back at 5" } });
    expect(routes.mock.calls[1]).toEqual([contactRoute.PATCH, { method: "PATCH", route: "/api/contacts/[id]", params: { id: "contact_1" }, body: { notes: "Paid", base: { notes: "Call back at 5" } } }]);

    routes.mockResolvedValueOnce(ok({ contact: {} })).mockResolvedValueOnce({ ok: false, status: 409, body: { error: "Not saved", changed: ["notes"], data: { notes: "Somebody else's", assigneeUserId: "user_mate" } } });
    const { isError, value } = await run("update_contact", { contactId: "contact_1", notes: "Paid" });
    expect(isError).toBe(true);
    expect(value).toEqual({ error: "changed_meanwhile", message: expect.stringContaining("Nothing was changed") });
  });

  it("sends tags to add and to take away so that all others stay", async () => {
    routes.mockResolvedValueOnce(ok({ tags: ["pune", "vip"], leadStatus: "NEW" }));
    await run("update_contact", { contactId: "contact_1", addTags: ["VIP", "vip"], removeTags: ["Old"] });
    expect(routes.mock.calls[0][1].body).toEqual({ tags: ["vip"], base: { tags: ["old"] } });
  });
});

describe("export_contacts", () => {
  it("passes on that there were too many exports, which the route says in plain text", async () => {
    routes.mockResolvedValueOnce({ ok: false, status: 429, body: "Too many exports. Try again in a few minutes." });
    expect(await run("export_contacts", {})).toMatchObject({ isError: true, value: { status: 429, error: "too_many_exports", message: "Too many exports. Try again in a few minutes." } });
  });

  it("says how to go on when the file is longer than what was read", async () => {
    routes.mockResolvedValueOnce({ ok: true, status: 200, cut: true, body: "\ufeffcontact_id,last_seen_at\na,2026-12-20T06:00:00.000Z\nb,2026-12-19T06:00:00.000Z\nc,2026-12-1" });
    const { texts, isError } = await run("export_contacts", { tag: "vip" });
    expect(isError).toBe(false);
    expect(texts[0]).toBe("contact_id,last_seen_at\na,2026-12-20T06:00:00.000Z\n");
    expect(texts.at(-1)).toBe("[1 contact. There are more: for the next part call again with the same input and lastSeenBefore 2026-12-19T06:00:00.001Z.]");
  });
});
