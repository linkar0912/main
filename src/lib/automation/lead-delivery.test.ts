import { afterEach, describe, expect, it, vi } from "vitest";
import { sendRequestsThroughFetch } from "@/src/test/outbound-requests";
import { createMemoryRepository } from "../memory-repository";
import { processLeadDelivery } from "./lead-delivery";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 as const }];

/** What the customer's server says to each webhook. */
function serverAnswers(fetcher: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("fetch", fetcher);
  return sendRequestsThroughFetch();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function seedWebhook(url = "https://hooks.example.com/lead") {
  const repository = createMemoryRepository();
  await repository.ensureOutboundDelivery({
    deliveryKey: "lead:webhook:1",
    workspaceId: "workspace_a",
    automationId: "automation_1",
    kind: "LEAD_WEBHOOK",
    payload: { url, body: { email: "lead@example.com" } },
  });
  return repository;
}

async function seedEmail() {
  const repository = createMemoryRepository();
  await repository.ensureOutboundDelivery({
    deliveryKey: "lead:email:1",
    workspaceId: "workspace_a",
    automationId: "automation_1",
    kind: "LEAD_EMAIL",
    payload: { to: "lead@example.com", subject: "Your guide", body: "Here it is" },
  });
  return repository;
}

const emailJob = { deliveryKey: "lead:email:1", workspaceId: "workspace_a", kind: "LEAD_EMAIL" as const };
const webhookJob = { deliveryKey: "lead:webhook:1", workspaceId: "workspace_a", kind: "LEAD_WEBHOOK" as const };

describe("lead email delivery", () => {
  it("records SENT with the provider id and an idempotency key", async () => {
    const repository = await seedEmail();
    const mailer = vi.fn().mockResolvedValue({ delivered: true, id: "email_1" });
    const result = await processLeadDelivery(emailJob, repository, { mailer });
    expect(result).toMatchObject({ status: "SENT", providerMessageId: "email_1" });
    expect(mailer).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: "lead:email:1" }));
  });

  it("does not mark SENT when the mailer is not configured", async () => {
    const repository = await seedEmail();
    const result = await processLeadDelivery(emailJob, repository, {
      mailer: vi.fn().mockResolvedValue({ delivered: false, reason: "not_configured" }),
    });
    expect(result).toMatchObject({ status: "FAILED", retryable: false });
    expect(await repository.getOutboundDelivery("lead:email:1")).toMatchObject({ state: "FAILED", retryable: false });
  });

  it("retries provider 5xx and network failures", async () => {
    for (const failure of [
      { delivered: false, reason: "provider_error", status: 503 },
      { delivered: false, reason: "network_error" },
    ]) {
      const repository = await seedEmail();
      const result = await processLeadDelivery(emailJob, repository, {
        mailer: vi.fn().mockResolvedValue(failure),
      });
      expect(result).toMatchObject({ status: "FAILED", retryable: true });
      expect(await repository.getOutboundDelivery("lead:email:1")).toMatchObject({ state: "FAILED", retryable: true });
    }
  });

  it("treats a provider 4xx as permanent", async () => {
    const repository = await seedEmail();
    const result = await processLeadDelivery(emailJob, repository, {
      mailer: vi.fn().mockResolvedValue({ delivered: false, reason: "provider_error", status: 422 }),
    });
    expect(result).toMatchObject({ status: "FAILED", retryable: false });
  });
});

describe("lead delivery", () => {
  it("records an explicit HTTP 500 as retryable FAILED", async () => {
    const repository = await seedWebhook();
    serverAnswers(vi.fn().mockResolvedValue(new Response("nope", { status: 500 })));
    const result = await processLeadDelivery(webhookJob, repository, { lookup: publicLookup });

    expect(result).toEqual({ status: "FAILED", retryable: true, error: "Lead webhook returned HTTP 500" });
    expect(await repository.getOutboundDelivery("lead:webhook:1")).toMatchObject({
      state: "FAILED",
      retryable: true,
    });
  });

  it("blocks a redirect from a public host to a private target", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn().mockResolvedValue(new Response(null, {
      status: 302,
      headers: { location: "http://10.0.0.8/internal" },
    }));
    serverAnswers(fetcher);

    const result = await processLeadDelivery(webhookJob, repository, { lookup: publicLookup });

    expect(result).toMatchObject({ status: "FAILED", retryable: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects a fourth redirect", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://one.example.com" } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://two.example.com" } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://three.example.com" } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://four.example.com" } }));
    serverAnswers(fetcher);

    const result = await processLeadDelivery(webhookJob, repository, { lookup: publicLookup });

    expect(result).toMatchObject({ status: "FAILED", retryable: false });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("retries a timeout because the webhook may not have been received", async () => {
    const repository = await seedWebhook();
    serverAnswers(vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")));
    const result = await processLeadDelivery(webhookJob, repository, { lookup: publicLookup });
    expect(result).toEqual({ status: "FAILED", retryable: true, error: "Lead webhook did not answer: timed out" });
    expect(await repository.getOutboundDelivery("lead:webhook:1")).toMatchObject({
      state: "FAILED",
      retryable: true,
    });
  });

  it("does not send a lead for ever to a server that takes it and never answers", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    serverAnswers(fetcher);
    const results = [];
    for (let attempt = 1; attempt <= 12; attempt += 1) results.push((await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).status);

    expect(results.slice(0, 4)).toEqual(["FAILED", "FAILED", "UNKNOWN", "UNKNOWN"]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await repository.getOutboundDelivery("lead:webhook:1")).toMatchObject({ state: "UNKNOWN", lastError: "Lead webhook did not answer: timed out" });
    // Whoever receives a repeat can tell: every try carries the same key.
    const keys = fetcher.mock.calls.map(([, init]) => (init.headers as Record<string, string>)["idempotency-key"]);
    expect(new Set(keys)).toEqual(new Set([(await repository.getOutboundDelivery("lead:webhook:1"))!.id]));
  });

  it("keeps trying a server that is down, and sends the lead once when it is back", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn();
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      if (attempt % 2) fetcher.mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED 93.184.216.34:443"), { code: "ECONNREFUSED" }));
      else fetcher.mockResolvedValueOnce(new Response("maintenance", { status: 503 }));
    }
    fetcher.mockImplementation(async () => new Response("ok"));
    serverAnswers(fetcher);

    for (let attempt = 1; attempt <= 11; attempt += 1) {
      expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toMatchObject({ status: "FAILED", retryable: true });
    }
    expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toMatchObject({ status: "SENT", reused: false });
    expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toMatchObject({ status: "SENT", reused: true });
    expect(fetcher).toHaveBeenCalledTimes(12);
  });

  it("leaves an address alone for a minute after it used up its time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const url = "https://slow.example.com/lead";
      const repository = await seedWebhook(url);
      const fetcher = vi.fn().mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 10_000);
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      }).mockImplementation(async () => new Response("ok"));
      serverAnswers(fetcher);
      const attempt = () => processLeadDelivery(webhookJob, repository, { lookup: publicLookup });

      expect(await attempt()).toMatchObject({ status: "FAILED", retryable: true });
      expect(await attempt()).toMatchObject({ status: "FAILED", retryable: true });
      expect(fetcher).toHaveBeenCalledTimes(1);
      // The second one was no try at all, and what went wrong is still known.
      expect(await repository.getOutboundDelivery("lead:webhook:1")).toMatchObject({ attemptCount: 1, lastError: expect.stringContaining("could not be reached") });
      vi.setSystemTime(Date.now() + 60_001);
      expect(await attempt()).toMatchObject({ status: "SENT" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries again when the address could not be looked up", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn().mockImplementation(async () => new Response("ok"));
    serverAnswers(fetcher);
    const lookup = vi.fn().mockRejectedValueOnce(new Error("getaddrinfo EAI_AGAIN hooks.example.com")).mockImplementation(publicLookup);

    expect(await processLeadDelivery(webhookJob, repository, { lookup })).toMatchObject({ status: "FAILED", retryable: true });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await processLeadDelivery(webhookJob, repository, { lookup })).toMatchObject({ status: "SENT" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never calls an address inside a private network, however often it is asked to", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn();
    serverAnswers(fetcher);
    const lookup = async () => [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }];

    expect(await processLeadDelivery(webhookJob, repository, { lookup })).toMatchObject({ status: "FAILED", retryable: false });
    expect(await processLeadDelivery(webhookJob, repository, { lookup })).toMatchObject({ status: "FAILED", retryable: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("connects to the very address it checked, also after a redirect", async () => {
    const repository = await seedWebhook();
    const { https } = serverAnswers(vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "https://eu.example.com/lead" } }))
      .mockResolvedValueOnce(new Response("ok")));
    // Whoever owns the name answers with a public address when it is checked
    // and with one inside the server's network when it is asked again.
    const asked: string[] = [];
    const lookup = async (hostname: string) => {
      asked.push(hostname);
      if (asked.filter((name) => name === hostname).length > 1) return [{ address: "169.254.169.254", family: 4 }];
      return [{ address: hostname === "hooks.example.com" ? "93.184.216.34" : "93.184.216.35", family: 4 }];
    };

    expect(await processLeadDelivery(webhookJob, repository, { lookup })).toMatchObject({ status: "SENT" });

    const connectedTo = await Promise.all(https.mock.calls.map((call) => new Promise((resolve) => {
      const [url, options] = call as unknown as [URL, { lookup: (name: string, options: object, done: (error: unknown, addresses: unknown) => void) => void }];
      options.lookup(url.hostname, { all: true }, (_error, addresses) => resolve([url.hostname, addresses]));
    })));
    expect(connectedTo).toEqual([
      ["hooks.example.com", [{ address: "93.184.216.34", family: 4 }]],
      ["eu.example.com", [{ address: "93.184.216.35", family: 4 }]],
    ]);
    expect(asked).toEqual(["hooks.example.com", "eu.example.com"]);
  });

  it("ends quietly when the lead was deleted while it waited for the next try", async () => {
    const repository = createMemoryRepository();
    const fetcher = vi.fn();
    serverAnswers(fetcher);
    expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toMatchObject({ status: "FAILED", retryable: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await repository.getOutboundDelivery("lead:webhook:1")).toBeNull();
  });

  it("goes again when the worker stopped in the middle of the last try", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn().mockImplementation(async () => new Response("ok"));
    serverAnswers(fetcher);
    await repository.claimOutboundDelivery("lead:webhook:1", "worker_that_died", new Date(Date.now() - 1_000).toISOString());

    expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toMatchObject({ status: "SENT" });
    expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toMatchObject({ status: "SENT", reused: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not go again without end when workers keep stopping in the middle", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn();
    serverAnswers(fetcher);
    for (const worker of ["first", "second", "third"]) {
      const record = (await repository.getOutboundDelivery("lead:webhook:1"))!;
      if (record.state === "CLAIMED") await repository.failOutboundDelivery("lead:webhook:1", record.claimOwner!, "Interrupted", true, "RETRYABLE_REJECTION");
      await repository.claimOutboundDelivery("lead:webhook:1", worker, new Date(Date.now() - 1_000).toISOString());
    }
    expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toEqual({ status: "BUSY" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("waits for a worker that is still busy with it", async () => {
    const repository = await seedWebhook();
    const fetcher = vi.fn();
    serverAnswers(fetcher);
    await repository.claimOutboundDelivery("lead:webhook:1", "other_worker", new Date(Date.now() + 20_000).toISOString());

    expect(await processLeadDelivery(webhookJob, repository, { lookup: publicLookup })).toEqual({ status: "BUSY" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
