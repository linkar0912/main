import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const append = vi.hoisted(() => vi.fn());
const openIncident = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("./audit", () => ({ appendAdminAuditEvent: append }));
vi.mock("@/src/lib/prisma", () => ({ prisma: { adminIncident: { upsert: openIncident } } }));
import { adminRouteError, runAuditedAdminMutation } from "./http";
import type { AdminWriteContext } from "./request-guard";
it("records a safe fallback for database or provider exception text", async () => {
  const context = { owner: {}, requestId: "test" } as AdminWriteContext;
  await expect(runAuditedAdminMutation(context, async () => { throw new Error("redis://user:secret@host connection failed"); })).rejects.toThrow();
  expect(append.mock.calls.at(-1)?.[0].errorCode).toBe("operation_failed");
  expect(JSON.stringify(append.mock.calls)).not.toContain("secret@host");
});
it("retains structured operator error codes", async () => {
  await expect(runAuditedAdminMutation({ owner: {} } as AdminWriteContext, async () => { throw Object.assign(new Error("provider details"), { code: "stale_version" }); })).rejects.toThrow();
  expect(append.mock.calls.at(-1)?.[0].errorCode).toBe("stale_version");
});

it("stops a duplicate audited attempt before executing side effects", async () => {
  append.mockRejectedValueOnce(Object.assign(new Error("operation_already_requested"), { status: 409, code: "operation_already_requested" }));
  const operation = vi.fn();
  await expect(runAuditedAdminMutation({ owner: {} } as AdminWriteContext, operation)).rejects.toMatchObject({ code: "operation_already_requested" });
  expect(operation).not.toHaveBeenCalled();
});

describe("when the audit log can't be written", () => {
  const context = { owner: {}, requestId: "r1", action: "workspace.suspend", targetType: "workspace", targetId: "w1" } as AdminWriteContext;
  const phases = () => append.mock.calls.map(([event]) => event.phase);
  beforeEach(() => { vi.useFakeTimers(); append.mockReset().mockResolvedValue(undefined); openIncident.mockReset().mockResolvedValue({ id: "i1" }); });
  afterEach(() => { vi.useRealTimers(); });
  async function settle<T>(work: Promise<T>): Promise<{ value?: T; error?: unknown }> {
    const settled = work.then((value) => ({ value }), (error: unknown) => ({ error }));
    await vi.runAllTimersAsync();
    return settled;
  }

  it("says the change was made but not logged, never that it failed, and raises an incident", async () => {
    append.mockImplementation(async (event) => { if (event.phase === "SUCCESS") throw new Error("server closed the connection"); });
    const { error } = await settle(runAuditedAdminMutation(context, async () => ({ status: "SUSPENDED" })));
    expect(phases()).toEqual(["ATTEMPT", "SUCCESS", "SUCCESS", "SUCCESS"]);
    const response = adminRouteError(error, "workspace_lifecycle_failed");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "change_not_logged", message: expect.stringMatching(/^This was done, but the result could not be written to the audit log\. Don't do it again/) });
    expect(openIncident).toHaveBeenCalledWith(expect.objectContaining({ where: { activeKey: "audit:unrecorded" } }));
  });

  it("gets over a passing fault without a word", async () => {
    append.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("timeout"));
    await expect(settle(runAuditedAdminMutation(context, async () => "done"))).resolves.toEqual({ value: "done" });
    expect(phases()).toEqual(["ATTEMPT", "SUCCESS", "SUCCESS"]);
    expect(openIncident).not.toHaveBeenCalled();
  });

  it("keeps the reason of a refused change when only its result can't be logged", async () => {
    append.mockImplementation(async (event) => { if (event.phase === "FAILURE") throw new Error("server closed the connection"); });
    const { error } = await settle(runAuditedAdminMutation(context, async () => { throw Object.assign(new Error("stale"), { status: 409, code: "stale_version" }); }));
    expect(error).toMatchObject({ code: "stale_version" });
    expect(openIncident).toHaveBeenCalled();
  });

  it("still logs the change when reading the record back fails", async () => {
    await expect(runAuditedAdminMutation(context, async () => "done", { summarize: async () => { throw new Error("read failed"); } })).resolves.toBe("done");
    expect(append.mock.calls.at(-1)?.[0]).toMatchObject({ phase: "SUCCESS", after: { summary: "unavailable" } });
  });
});
