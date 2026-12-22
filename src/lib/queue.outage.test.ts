import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type Server, type Socket } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type Redis from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NormalizedEvent } from "./automation/types";
import { logger } from "./logger";
import { enqueueWebhookEvents, QUEUE_READY_TIMEOUT_MS } from "./queue";

// The real BullMQ and ioredis against an address nothing listens on: what a
// parked or crashed Valkey looks like to the website.

setFlagsFromString("--expose_gc");
const collectGarbage = runInNewContext("gc") as () => void;

const cache = globalThis as { linkarWebhookQueue?: unknown; linkarWebhookRedis?: Redis };
const event = (id: number): NormalizedEvent => ({
  id: `message_${id}`, accountId: "ig_1", type: "message.received", text: "price please", recipientId: `person_${id}`, timestamp: 1,
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const bulk = (text: string) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;

/** One command off the front of the buffer, or null when it has not all arrived. */
function readCommand(buffer: string): { args: string[]; rest: string } | null {
  const lines = buffer.split("\r\n");
  const count = Number(lines[0]?.slice(1));
  // *<count>, then a length line and a value line for each argument, then "".
  if (!buffer || lines.length < 2 + count * 2) return null;
  const args = Array.from({ length: count }, (_, index) => lines[2 + index * 2]!);
  return { args, rest: lines.slice(1 + count * 2).join("\r\n") };
}

/** Just enough of Valkey for BullMQ to start up and add a job. */
function startValkey(port: number): Promise<{ close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const answer = (command: string) => {
    if (command === "info") return bulk("redis_version:7.2.4\nloading:0\n");
    return command.startsWith("eval") ? bulk("job_1") : "+OK\r\n";
  };
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      for (let next = readCommand(pending); next; next = readCommand(pending)) {
        pending = next.rest;
        socket.write(answer(next.args[0]!.toLowerCase()));
      }
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  })));
}

describe("while the queue's server is off", () => {
  const originalRedisUrl = process.env.REDIS_URL;
  let port = 0;

  function forgetQueue() {
    cache.linkarWebhookRedis?.disconnect();
    cache.linkarWebhookQueue = undefined;
    cache.linkarWebhookRedis = undefined;
  }

  beforeEach(async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    forgetQueue();
    port = await freePort();
    vi.stubEnv("REDIS_URL", `redis://127.0.0.1:${port}`);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    forgetQueue();
    expect(process.env.REDIS_URL).toBe(originalRedisUrl);
  });

  const listeners = () => {
    const redis = cache.linkarWebhookRedis!;
    return redis.eventNames().reduce((sum, name) => sum + redis.listenerCount(name), 0);
  };

  it("keeps nothing of 10,000 events it had to refuse, and works again when the server is back", { timeout: 60_000 }, async () => {
    // Next.js runs each request in its own async context. Whatever still waits
    // on the queue keeps that context, and with it the whole request, alive.
    const requests = new AsyncLocalStorage<object>();
    const held: Array<WeakRef<object>> = [];
    let refused = 0;
    const receive = (id: number) => {
      const request = { id, body: "x".repeat(1_000) };
      held.push(new WeakRef(request));
      return requests.run(request, () => enqueueWebhookEvents([event(id)]).catch((error: Error) => {
        expect(error.message).toBe("queue_unavailable");
        refused += 1;
      }));
    };

    await Promise.all(Array.from({ length: 2_000 }, (_, id) => receive(id)));
    const listenersAtFirst = listeners();
    const queueAtFirst = cache.linkarWebhookQueue;

    // Past the first wait, "try later" is immediate.
    const startedAt = Date.now();
    await receive(2_000);
    expect(Date.now() - startedAt).toBeLessThan(QUEUE_READY_TIMEOUT_MS / 2);
    await Promise.all(Array.from({ length: 7_999 }, (_, index) => receive(2_001 + index)));

    expect(refused).toBe(10_000);
    expect(listeners()).toBe(listenersAtFirst);
    expect(cache.linkarWebhookQueue).toBe(queueAtFirst);
    // A WeakRef made in this task cannot be collected before the task ends.
    await new Promise((resolve) => setTimeout(resolve, 20));
    collectGarbage();
    expect(held.filter((reference) => reference.deref() !== undefined).length).toBeLessThan(50);

    const valkey = await startValkey(port);
    try {
      await vi.waitFor(async () => expect(await enqueueWebhookEvents([event(10_001)])).toBe(1), { timeout: 15_000, interval: 100 });
      expect(cache.linkarWebhookQueue).toBe(queueAtFirst);
    } finally {
      await valkey.close();
    }
  });

  it("refuses at once when the server goes away after it was up, and recovers", { timeout: 60_000 }, async () => {
    let valkey = await startValkey(port);
    await expect(enqueueWebhookEvents([event(1)])).resolves.toBe(1);
    const before = listeners();

    await valkey.close();
    await vi.waitFor(() => expect(cache.linkarWebhookRedis!.status).not.toBe("ready"), { timeout: 5_000 });
    const startedAt = Date.now();
    for (let id = 0; id < 300; id += 1) await expect(enqueueWebhookEvents([event(id)])).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(QUEUE_READY_TIMEOUT_MS);
    expect(listeners()).toBe(before);

    valkey = await startValkey(port);
    try {
      await vi.waitFor(async () => expect(await enqueueWebhookEvents([event(3)])).toBe(1), { timeout: 15_000, interval: 100 });
    } finally {
      await valkey.close();
    }
  });
});
