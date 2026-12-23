import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { billingErrorResponse } = await import("./http");
const { BillingServiceError } = await import("./service");

describe("billing error responses", () => {
  it("returns a readable 409 when the workspace already has a subscription", async () => {
    const response = billingErrorResponse(new BillingServiceError("subscription_exists"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "subscription_exists",
      message: expect.stringContaining("Change plan"),
    });
  });

  it("tells an outage, a refusal and an unconfirmed answer apart", async () => {
    const answer = async (code: ConstructorParameters<typeof BillingServiceError>[0]) => {
      const response = billingErrorResponse(new BillingServiceError(code));
      return { status: response.status, ...await response.json() as { error: string; message: string } };
    };
    await expect(answer("provider_unavailable")).resolves.toMatchObject({ status: 503, message: expect.stringContaining("Nothing was changed") });
    await expect(answer("change_refused")).resolves.toMatchObject({ status: 409, error: "change_refused" });
    await expect(answer("view_outdated")).resolves.toEqual({ status: 409, error: "view_outdated", message: "Things have changed since this page was opened. Nothing was changed or charged." });
    const unconfirmed = await answer("not_confirmed");
    expect(unconfirmed).toMatchObject({ status: 503, message: expect.stringContaining("may have worked") });
    expect(unconfirmed.message).not.toContain("Nothing was changed");
  });

  it("says nothing about unexpected failures", async () => {
    const response = billingErrorResponse(new Error("connection string postgres://secret"));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "billing_failed" });
  });
});
