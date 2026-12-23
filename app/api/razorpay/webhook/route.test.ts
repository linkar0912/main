import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ process: vi.fn() }));
vi.mock("@/src/lib/billing/webhook", () => ({
  WebhookError: class WebhookError extends Error { constructor(public code: string) { super(code); } },
  getWebhookProcessor: () => ({ process: mocks.process }),
}));
const { POST, runtime } = await import("./route");

describe("POST /api/razorpay/webhook", () => {
  beforeEach(() => mocks.process.mockReset());

  it("passes exact body bytes and Razorpay idempotency headers to the processor", async () => {
    mocks.process.mockResolvedValue({ outcome: "applied" });
    const raw = '{"event":"subscription.activated", "spacing":"preserved"}';
    const response = await POST(new Request("https://app.linkar.in/api/razorpay/webhook", {
      method: "POST",
      headers: { "x-razorpay-event-id": "evt_1", "x-razorpay-signature": "a".repeat(64) },
      body: raw,
    }));
    expect(runtime).toBe("nodejs");
    expect(response.status).toBe(200);
    expect(mocks.process).toHaveBeenCalledWith({ eventId: "evt_1", signature: "a".repeat(64), rawBody: Buffer.from(raw) });
  });

  it("rejects missing verification headers", async () => {
    const response = await POST(new Request("https://app.linkar.in/api/razorpay/webhook", { method: "POST", body: "{}" }));
    expect(response.status).toBe(400);
    expect(mocks.process).not.toHaveBeenCalled();
  });

  // The signature covers the whole body, so it can only be checked after
  // reading it. Razorpay's own notices are a few kilobytes.
  it("stops reading a body over 1 MB, whether or not its length is declared", async () => {
    const headers = { "x-razorpay-event-id": "evt_1", "x-razorpay-signature": "a".repeat(64) };
    const url = "https://app.linkar.in/api/razorpay/webhook";
    const declared = await POST(new Request(url, { method: "POST", headers: { ...headers, "content-length": String(1024 * 1024 + 1) }, body: "{}" }));
    expect(declared.status).toBe(413);

    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    const streamed = await POST(new Request(url, { method: "POST", headers, body: endless, duplex: "half" } as RequestInit));
    expect(streamed.status).toBe(413);
    expect(sent).toBeLessThan(25);
    expect(mocks.process).not.toHaveBeenCalled();
  });
});
