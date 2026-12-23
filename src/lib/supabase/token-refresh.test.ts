// Runs against a local stand-in for Supabase Auth's token endpoint. Nothing
// here reaches a real Supabase project.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createClient, isAuthApiError } from "@supabase/supabase-js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { REFUSED_REFRESHES_PER_VISITOR, forgetRefreshes, visitorFetch } from "./token-refresh";

let url = "";
const asked: string[] = [];
let answer: (token: string) => { status: number; body?: unknown } = () => ({ status: 200 });
let respondAfterMs = 0;
/** While set, Supabase answers when the test says so. */
let hold: ((answerNow: () => void) => void) | undefined;
let abandoned = 0;
let server: http.Server;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      if (!req.url?.includes("grant_type=refresh_token")) {
        res.writeHead(204);
        return res.end();
      }
      const token = String(JSON.parse(text).refresh_token);
      asked.push(token);
      const respond = () => {
        const { status, body } = answer(token);
        res.writeHead(status, { "content-type": "application/json", "x-supabase-api-version": "2024-01-01" });
        res.end(JSON.stringify(body ?? { access_token: `access-for-${token}`, refresh_token: `after-${token}` }));
      };
      const timer = hold ? undefined : setTimeout(respond, respondAfterMs);
      hold?.(respond);
      res.on("close", () => {
        if (!res.writableEnded) abandoned += 1;
        clearTimeout(timer);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/v1`;
});
afterAll(() => new Promise<void>((resolve) => {
  server.closeAllConnections();
  server.close(() => resolve());
}));
beforeEach(() => {
  asked.length = 0;
  abandoned = 0;
  respondAfterMs = 0;
  hold = undefined;
  answer = () => ({ status: 200 });
  forgetRefreshes();
});
afterEach(() => vi.useRealTimers());

const refresh = (token: string, { visitor = "198.51.100.1", signal }: { visitor?: string; signal?: AbortSignal } = {}) =>
  visitorFetch(visitor)(`${url}/token?grant_type=refresh_token`, { method: "POST", body: JSON.stringify({ refresh_token: token }), signal });
const refused = () => ({ status: 400, body: { code: "refresh_token_not_found", message: "Invalid Refresh Token: Refresh Token Not Found" } });

describe("refreshing a session", () => {
  it("happens once for the requests a page makes together, and every one gets the new session", async () => {
    respondAfterMs = 30;
    const answers = await Promise.all(Array.from({ length: 6 }, () => refresh("one-session")));
    expect(asked).toEqual(["one-session"]);
    expect(await Promise.all(answers.map((response) => response.json()))).toEqual(Array(6).fill({ access_token: "access-for-one-session", refresh_token: "after-one-session" }));
    // One that was sent before the browser had the new session, and arrives after.
    expect(await (await refresh("one-session")).json()).toMatchObject({ refresh_token: "after-one-session" });
    expect(asked).toHaveLength(1);
    await refresh("another-session");
    expect(asked).toHaveLength(2);
  });

  it("asks again once Supabase itself would no longer repeat the answer", async () => {
    await refresh("one-session");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10_001 });
    await refresh("one-session");
    expect(asked).toHaveLength(2);
  });

  it("goes on for the others when one request gives up, and stops when nobody is left", async () => {
    let answerNow = () => {};
    hold = (respond) => { answerNow = respond; };
    const impatient = new AbortController();
    const first = refresh("one-session", { signal: impatient.signal });
    const second = refresh("one-session");
    await vi.waitFor(() => expect(asked).toHaveLength(1), 10_000);
    impatient.abort(new Error("gave up"));
    await expect(first).rejects.toThrow("gave up");
    answerNow();
    expect((await second).status).toBe(200);
    expect(abandoned).toBe(0);

    const alone = new AbortController();
    const third = refresh("third-session", { signal: alone.signal });
    await vi.waitFor(() => expect(asked).toHaveLength(2), 10_000);
    alone.abort(new Error("gave up"));
    await expect(third).rejects.toThrow("gave up");
    await vi.waitFor(() => expect(abandoned).toBe(1), 10_000);
    // auth-js retries what was aborted, with the same signal: that sends nothing.
    asked.length = 0;
    await expect(refresh("third-session", { signal: alone.signal })).rejects.toThrow("gave up");
    expect(asked).toHaveLength(0);
    // Its answer never came, so the next request asks for itself.
    hold = undefined;
    expect((await refresh("third-session")).status).toBe(200);
  });

  it("is tried again after a failure, and a refusal is the same for the whole page", async () => {
    answer = () => ({ status: 503, body: { message: "upstream unavailable" } });
    expect((await refresh("one-session")).status).toBe(503);
    answer = refused;
    const response = await refresh("one-session");
    expect(response.status).toBe(400);
    expect(response.headers.get("x-supabase-api-version")).toBe("2024-01-01");
    expect((await refresh("one-session")).status).toBe(400);
    expect(asked).toHaveLength(2);
  });

  it("is not repeated for somebody who has signed out in the meantime", async () => {
    await refresh("one-session");
    await visitorFetch("198.51.100.1")(`${url}/logout?scope=local`, { method: "POST" });
    answer = refused;
    expect((await refresh("one-session")).status).toBe(400);
  });
});

describe("sessions that are not valid", () => {
  it("stop reaching Supabase after a number of them from one visitor, and nobody else is held up", async () => {
    answer = refused;
    const statuses: number[] = [];
    await Promise.all(Array.from({ length: 60 }, async (_, i) => { statuses.push((await refresh(`made-up-${i}`, { visitor: "203.0.113.5" })).status); }));
    expect(asked).toHaveLength(REFUSED_REFRESHES_PER_VISITOR);
    expect(statuses.filter((status) => status === 429)).toHaveLength(60 - REFUSED_REFRESHES_PER_VISITOR);

    answer = () => ({ status: 200 });
    expect((await refresh("a-customer", { visitor: "198.51.100.7" })).status).toBe(200);
    // It is "could not check", never "signed out".
    const supabase = createClient(url.replace("/auth/v1", ""), "publishable", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: visitorFetch("203.0.113.5") } });
    const { error } = await supabase.auth.refreshSession({ refresh_token: "same-network" });
    expect(isAuthApiError(error) && { status: error.status, code: error.code }).toEqual({ status: 429, code: "over_request_rate_limit" });
  });

  it("does not count sessions that are, nor an outage", async () => {
    for (let i = 0; i < REFUSED_REFRESHES_PER_VISITOR * 2; i += 1) expect((await refresh(`customer-${i}`, { visitor: "203.0.113.6" })).status).toBe(200);
    answer = () => ({ status: 503, body: {} });
    for (let i = 0; i < REFUSED_REFRESHES_PER_VISITOR * 2; i += 1) expect((await refresh(`outage-${i}`, { visitor: "203.0.113.6" })).status).toBe(503);
    answer = () => ({ status: 429, body: {} });
    for (let i = 0; i < REFUSED_REFRESHES_PER_VISITOR * 2; i += 1) await refresh(`limited-${i}`, { visitor: "203.0.113.6" });
    answer = () => ({ status: 200 });
    expect((await refresh("customer-again", { visitor: "203.0.113.6" })).status).toBe(200);
  });

  it("are not counted when nobody knows the visitor's address", async () => {
    answer = refused;
    for (let i = 0; i < REFUSED_REFRESHES_PER_VISITOR + 5; i += 1) expect((await refresh(`made-up-${i}`, { visitor: "unknown" })).status).toBe(400);
  });
});
