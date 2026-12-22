import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ redisUrl: undefined }) }));
vi.mock("@/src/lib/logger", () => ({ logger: mocks }));

const { authEmailFailures, noteAuthEmailFailure } = await import("./auth-email-failures");

// The count lives as long as the process, so each test has a day of its own.
let day = 23;

describe("sign-in emails that Supabase did not send", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(`2026-12-${(day += 1)}T08:00:00Z`) });
    for (const log of Object.values(mocks)) log.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("are logged with their reason and counted for an hour", async () => {
    expect(await authEmailFailures()).toEqual({ lastHour: 0, latest: null });
    await noteAuthEmailFailure("confirmation", new AuthApiError("email rate limit exceeded", 429, "over_email_send_rate_limit"));
    vi.advanceTimersByTime(30 * 60_000);
    await noteAuthEmailFailure("password reset", new AuthRetryableFetchError("Error sending recovery email", 500));

    expect(await authEmailFailures()).toEqual({ lastHour: 2, latest: "password reset: status 500" });
    expect(mocks.error).toHaveBeenCalledTimes(2);
    expect(mocks.error.mock.calls[0][1]).toMatchObject({ kind: "confirmation", status: 429, code: "over_email_send_rate_limit" });

    vi.advanceTimersByTime(31 * 60_000);
    expect((await authEmailFailures())?.lastHour).toBe(1);
    vi.advanceTimersByTime(60 * 60_000);
    expect(await authEmailFailures()).toEqual({ lastHour: 0, latest: null });
  });

  it("leave out what is not a fault: asking twice within a minute, and an address nobody can write to", async () => {
    await noteAuthEmailFailure("confirmation", new AuthApiError("For security purposes, you can only request this after 12 seconds.", 429, "over_email_send_rate_limit"));
    await noteAuthEmailFailure("confirmation", new AuthApiError("Email address is invalid", 400, "email_address_invalid"));
    expect(await authEmailFailures()).toEqual({ lastHour: 0, latest: null });
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.info).toHaveBeenCalledTimes(2);
  });
});
