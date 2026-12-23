import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { WorkspaceKeyPrincipal } from "@/src/lib/workspace-mcp/principal";

vi.mock("server-only", () => ({}));

const { askFirst, CONFIRM, defineTool, fromRoute } = await import("./tool");
const { buildWorkspaceTools, WORKSPACE_TOOLS } = await import("./tools");
const { logger } = await import("@/src/lib/logger");

const KEY: WorkspaceKeyPrincipal = { keyId: "key_1", label: "Laptop", canWrite: true, expiresAt: "2027-01-01T00:00:00.000Z", userId: "user_1", email: "owner@example.test", workspaceId: "workspace_1", role: "OWNER" };
const incoming = new Request("http://localhost:3000/api/mcp", { method: "POST" });
const read = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text);

describe("the catalogue", () => {
  it("has clear names, a description for each tool, and no name twice", () => {
    const names = WORKSPACE_TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of WORKSPACE_TOOLS) {
      expect(tool.name).toMatch(/^[a-z]+(_[a-z]+)*$/);
      expect(tool.title.length, tool.name).toBeGreaterThan(3);
      expect(tool.description.length, tool.name).toBeGreaterThan(30);
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("explains every field of every tool", () => {
    const missing = WORKSPACE_TOOLS.flatMap((tool) => Object.entries((tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>)
      .filter(([, field]) => !field.description)
      .map(([field]) => `${tool.name}.${field}`));
    expect(missing).toEqual([]);
  });

  it("marks a tool that deletes as such", () => {
    for (const tool of WORKSPACE_TOOLS.filter((one) => /^(delete|remove|cancel)_/.test(one.name))) {
      expect(tool, tool.name).toMatchObject({ access: "write", destructive: true });
    }
  });
});

describe("a tool call", () => {
  const ran = vi.fn();
  const rename = defineTool({
    name: "rename_thing", title: "Rename", description: "Renames a thing, for this test only.", access: "write",
    input: { id: z.string().describe("The thing."), ...CONFIRM },
    async run(input) { ran(input); return input.confirm ? fromRoute({ ok: true, status: 200, body: { data: { name: "New name" } } }) : askFirst("It would get a new name."); },
  });

  it("is refused to a key that may only read, which does not see the tool either", async () => {
    const [tool] = buildWorkspaceTools(incoming, { ...KEY, canWrite: false }, [rename]);
    expect(tool.listed).toBe(false);
    const result = await tool.call({ id: "1", confirm: true });
    expect(result.isError).toBe(true);
    expect(read(result)).toMatchObject({ error: "read_only_key" });
    expect(ran).not.toHaveBeenCalled();
  });

  it("says that part of a change may have been made when something unexpected fails, and keeps the reason in the log", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const broken = defineTool({ ...rename, input: {}, async run() { throw new Error("connection to 10.0.0.5 lost"); } });
    const [tool] = buildWorkspaceTools(incoming, KEY, [broken]);
    const result = await tool.call({});
    expect(result.isError).toBe(true);
    expect(read(result)).toMatchObject({ error: "operation_failed", message: expect.stringContaining("look at the current state") });
    expect(JSON.stringify(result)).not.toContain("10.0.0.5");
    expect(logged).toHaveBeenCalledWith("Workspace MCP tool failed", expect.objectContaining({ tool: "rename_thing", error: "connection to 10.0.0.5 lost" }));
  });

  it("says which field is wrong, and never runs with a field it does not know", async () => {
    const [tool] = buildWorkspaceTools(incoming, KEY, [rename]);
    expect(read(await tool.call({ id: 5 }))).toMatchObject({ error: "invalid_arguments", issues: [{ path: "id" }] });
    expect(read(await tool.call({ id: "1", workspaceId: "other" }))).toMatchObject({ error: "invalid_arguments" });
    expect(ran).not.toHaveBeenCalled();
  });

  it("asks first, then does it, and marks what others wrote", async () => {
    const [tool] = buildWorkspaceTools(incoming, KEY, [rename]);
    expect(read(await tool.call({ id: "1" }))).toMatchObject({ done: false, message: expect.stringContaining("Nothing was done yet") });
    expect(read(await tool.call({ id: "1", confirm: true }))).toMatchObject({ data: { name: "New name" }, untrustedText: { fields: ["data.name"] } });
  });
});

describe("what a route refused", () => {
  const said = (status: number, body: unknown) => read(fromRoute({ ok: false, status, body }));

  it("is said in words, with the details the route gave", () => {
    expect(said(403, { error: "forbidden" })).toMatchObject({ status: 403, error: "forbidden", message: expect.stringContaining("Only an owner or admin") });
    expect(said(409, { error: "limit_reached", capability: "automations", used: 5, limit: 5, plan: "PRO" })).toMatchObject({ error: "limit_reached", limit: 5, message: expect.stringMatching(/automation/i) });
    expect(said(404, { error: "Automation not found" })).toMatchObject({ message: "Automation not found" });
    expect(said(500, null)).toMatchObject({ error: "request_failed", message: expect.stringMatching(/\w/) });
  });
});
