import { act } from "@testing-library/react";
import { vi } from "vitest";
import type { InboxContact, InboxMessage } from "@/src/components/inbox/types";

/**
 * A server for the inbox screen whose answers can be held back and given in
 * any order, or never: slow connections and quick people are what it is for.
 */
export type HeldRequest = {
  url: string;
  method: string;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
  signal?: AbortSignal;
  /** Answers with what the server would say now, or with `payload`. */
  answer: (payload?: unknown, status?: number) => Promise<void>;
  /** The connection is lost: no answer comes. */
  lose: () => Promise<void>;
};

export function person(id: string, change: Partial<InboxContact> = {}): InboxContact {
  return {
    id, username: id, avatarUrl: "", preview: `Hello from ${id}`, lastMessageAt: "2026-12-22T10:00:00.000Z",
    canMessage: true, unread: false, lastMessageDirection: "inbound", leadStatus: "NEW", tags: [],
    inboxStatus: "OPEN", favorite: false, ...change,
  };
}

export function message(id: string, text: string, change: Partial<InboxMessage> = {}): InboxMessage {
  return { id, direction: "inbound", text, at: "2026-12-22T10:00:00.000Z", status: "received", ...change };
}

export function fakeInbox(people: InboxContact[], conversations: Record<string, { messages: InboxMessage[]; nextCursor?: string }> = {}) {
  const server = {
    people,
    conversations,
    /** Answers by cursor: older parts of a conversation, or further pages of the list. */
    pages: {} as Record<string, unknown>,
    accounts: undefined as Array<{ id: string; username?: string }> | undefined,
    members: [] as Array<{ userId: string; email: string; role: string }>,
    /** What the list request answers for a filter; everybody by default. */
    list: (_query: URLSearchParams): { contacts: InboxContact[]; nextCursor?: string } => ({ contacts: server.people }),
    /** Which requests wait for `held`. */
    hold: (_request: Pick<HeldRequest, "url" | "method">): boolean => false,
    /** Answers instead of the usual ones. */
    override: (_request: Pick<HeldRequest, "url" | "method" | "body" | "headers">): Response | undefined => undefined,
    held: [] as HeldRequest[],
    requests: [] as Pick<HeldRequest, "url" | "method" | "body" | "headers" | "signal">[],
    sent: (method: string) => server.requests.filter((request) => request.method === method),
  };

  function reply(request: Pick<HeldRequest, "url" | "method" | "body" | "headers">): Response {
    const instead = server.override(request);
    if (instead) return instead;
    const url = new URL(request.url, "http://localhost");
    const cursor = url.searchParams.get("cursor");
    if (cursor) return json({ data: server.pages[cursor] });
    if (request.method === "GET" && url.pathname === "/api/inbox") {
      return json({ data: { ...server.list(url.searchParams), members: server.members, ...(server.accounts ? { accounts: server.accounts } : {}) } });
    }
    const id = url.pathname.split("/")[3];
    if (request.method === "GET" && url.pathname.startsWith("/api/inbox/")) {
      const contact = server.people.find((candidate) => candidate.id === id);
      const conversation = server.conversations[id];
      return conversation ? json({ data: { ...conversation, contact: contact ?? person(id) } }) : json({ error: "Contact not found" }, 404);
    }
    if (request.method === "POST" && url.pathname.startsWith("/api/inbox/")) {
      const stored = message(`stored_${request.headers["idempotency-key"]}`, String(request.body?.text), {
        direction: "outbound", status: "sent", at: new Date().toISOString(), clientKey: request.headers["idempotency-key"],
      });
      server.conversations[id]?.messages.push(stored);
      return json({ data: { message: stored, inboxStatus: "OPEN" } }, 201);
    }
    if (url.pathname === "/api/activity") return json({ data: { items: [] } });
    return json({ data: {} });
  }

  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const request = {
      url: String(input), method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string>,
      ...(init.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    };
    server.requests.push(request);
    if (!server.hold(request)) return Promise.resolve(reply(request));
    return new Promise<Response>((resolve, reject) => {
      const settle = (run: () => void) => act(async () => {
        run();
        await new Promise((next) => { setTimeout(next, 0); });
      });
      init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
      server.held.push({
        ...request,
        answer: (payload, status = 200) => settle(() => resolve(payload === undefined ? reply(request) : json(payload, status))),
        lose: () => settle(() => reject(new TypeError("Failed to fetch"))),
      });
    });
  }));
  return server;
}

export function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status });
}
