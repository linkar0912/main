import { EventEmitter } from "node:events";
import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { PassThrough } from "node:stream";
import { vi } from "vitest";

/**
 * Lead webhooks go out over node:http(s), on a connection pinned to the
 * address that was checked. This hands them to the test's stand-in for fetch,
 * so a test sees every call to the outside world in one place and none of them
 * leaves this computer.
 */
export function sendRequestsThroughFetch() {
  const request = (url: URL, options: RequestOptions, onResponse: (response: IncomingMessage) => void) => {
    const sent = new EventEmitter() as EventEmitter & { end(body?: string): void };
    sent.end = (body) => {
      fetch(url, { method: options.method, headers: options.headers as Record<string, string>, body, signal: options.signal })
        .then((answer) => onResponse(Object.assign(new PassThrough(), {
          statusCode: answer.status,
          headers: Object.fromEntries(answer.headers),
        }) as unknown as IncomingMessage))
        .catch((error: { code?: string }) => {
          // A refused connection never stood; any other failure came after it did.
          if (error.code !== "ECONNREFUSED") sent.emit("socket", { connecting: false });
          sent.emit("error", error);
        });
    };
    return sent;
  };
  return {
    http: vi.spyOn(http, "request").mockImplementation(request as never),
    https: vi.spyOn(https, "request").mockImplementation(request as never),
  };
}
