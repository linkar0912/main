// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ headers: vi.fn(), getDataDeletionRequest: vi.fn(), hops: 2 }));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ getDataDeletionRequest: mocks.getDataDeletionRequest }) }));
vi.mock("@/src/lib/env", async (original) => {
  const actual = await original<typeof import("@/src/lib/env")>();
  return { ...actual, getServerEnv: () => ({ ...actual.getServerEnv(), redisUrl: undefined, trustedProxyHops: mocks.hops }) };
});
vi.mock("@/src/components/marketing/marketing-header", () => ({ MarketingHeader: () => null }));
vi.mock("@/src/components/marketing/marketing-footer", () => ({ MarketingFooter: () => null }));

import { STATUS_CHECKS_PER_WINDOW as CHECKS_PER_WINDOW } from "@/src/lib/security/deletion-status-rate-limit";
import DataDeletionStatusPage from "./page";

async function open(code = "linkar_delete_abc", address: string | null = "203.0.113.7") {
  mocks.headers.mockResolvedValue(new Headers(address ? { "cf-connecting-ip": address } : {}));
  cleanup();
  render(await DataDeletionStatusPage({ params: Promise.resolve({ code }) }));
}

describe("deletion request status page", () => {
  beforeEach(() => {
    mocks.hops = 2;
    mocks.getDataDeletionRequest.mockReset().mockResolvedValue({ confirmationCode: "linkar_delete_abc", status: "COMPLETED" });
  });
  afterEach(cleanup);

  it("shows the state of a request", async () => {
    await open();
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(mocks.getDataDeletionRequest).toHaveBeenCalledWith("linkar_delete_abc");
  });

  it("stops looking codes up for a network that asks too often, and says when to come back", async () => {
    for (let check = 0; check < CHECKS_PER_WINDOW; check += 1) await open(`guess-${check}`, "198.51.100.4");
    expect(mocks.getDataDeletionRequest).toHaveBeenCalledTimes(CHECKS_PER_WINDOW);

    await open("linkar_delete_abc", "198.51.100.4");
    expect(mocks.getDataDeletionRequest).toHaveBeenCalledTimes(CHECKS_PER_WINDOW);
    expect(screen.getByText(/try again in ten minutes/i)).toBeTruthy();
    // It must not read as if the request did not exist.
    expect(screen.queryByText(/could not find/i)).toBeNull();

    // Everyone else is served as before.
    await open("linkar_delete_abc", "198.51.100.5");
    expect(screen.getByText("Completed")).toBeTruthy();
  });

  it("does not put everyone in one bucket when visitors cannot be told apart", async () => {
    mocks.hops = 0;
    for (let check = 0; check <= CHECKS_PER_WINDOW; check += 1) await open("linkar_delete_abc", null);
    expect(screen.getByText("Completed")).toBeTruthy();
  });
});
