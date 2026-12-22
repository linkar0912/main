import { describe, expect, it } from "vitest";
import { WEB_QUERY_LIMIT_SECONDS, WORKER_QUERY_LIMIT_SECONDS, withQueryLimit } from "./database-time-limit";
import { workerDatabaseUrl } from "./worker-database-url";

const pooled = "postgresql://user:p%40ss%2Fword@pooler.example.com:6543/postgres?pgbouncer=true&connection_limit=20";

describe("database time limits", () => {
  it("adds one to the web app's URL and leaves the rest of it as written", () => {
    expect(withQueryLimit(pooled, WEB_QUERY_LIMIT_SECONDS)).toBe(`${pooled}&socket_timeout=${WEB_QUERY_LIMIT_SECONDS}`);
    expect(withQueryLimit("postgresql://linkar:linkar@localhost:5432/linkar", 30)).toBe("postgresql://linkar:linkar@localhost:5432/linkar?socket_timeout=30");
  });

  it("keeps a limit that is already in the URL, so an operator can change it or switch it off with 0", () => {
    for (const own of ["socket_timeout=5", "socket_timeout=0"]) expect(withQueryLimit(`${pooled}&${own}`, 30)).toBe(`${pooled}&${own}`);
  });

  it("does nothing without a database URL", () => {
    expect(withQueryLimit(undefined, 30)).toBeUndefined();
    expect(withQueryLimit("", 30)).toBeUndefined();
  });

  it("gives the worker a longer one, as it does the bulk clean-ups", () => {
    const direct = "postgresql://user:pass@pooler.example.com:5432/postgres";
    const limit = (url: string | undefined) => new URL(url!).searchParams.get("socket_timeout");
    expect(limit(workerDatabaseUrl({ role: "worker", directUrl: direct }))).toBe(String(WORKER_QUERY_LIMIT_SECONDS));
    expect(limit(workerDatabaseUrl({ role: "worker", directUrl: `${direct}?socket_timeout=15` }))).toBe("15");
    expect(WORKER_QUERY_LIMIT_SECONDS).toBeGreaterThanOrEqual(WEB_QUERY_LIMIT_SECONDS);
  });

  it("answers before Cloudflare gives up on the page, also when undoing the transaction has to wait too", () => {
    expect(WEB_QUERY_LIMIT_SECONDS * 2).toBeLessThan(100);
  });
});
