import { createServer, type AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { connectionSettings, databaseAdapter } from "./database-adapter";

const remote = "postgresql://user:p%40ss%2Fword@pooler.example.com:6543/postgres";
const local = "postgresql://linkar:linkar@localhost:5432/linkar";
const seconds = (query: string) => {
  const { connectionTimeoutMillis, connectTimeoutMillis, query_timeout } = connectionSettings(`${local}?${query}`);
  return [connectionTimeoutMillis, connectTimeoutMillis, query_timeout].map((milliseconds) => Number(milliseconds) / 1000);
};

describe("the settings in a database URL", () => {
  it("mean what they did with Prisma 6", () => {
    expect(connectionSettings(`${remote}?schema=public&connection_limit=20`)).toMatchObject({ max: 20, schema: "public", idleTimeoutMillis: 300_000 });
    expect(connectionSettings(remote).max).toBe(10);
    expect(seconds("")).toEqual([10, 5, 0]);
    expect(seconds("pool_timeout=20&connect_timeout=15&socket_timeout=30")).toEqual([20, 15, 30]);
    // 0 is no limit, and what is not a number changes nothing.
    expect(seconds("pool_timeout=0&connect_timeout=0&socket_timeout=0")).toEqual([0, 0, 0]);
    expect(seconds("pool_timeout=soon&connect_timeout=-1&socket_timeout=")).toEqual([10, 5, 0]);
    expect(connectionSettings(`${local}?max_idle_connection_lifetime=60&max_connection_lifetime=600`)).toMatchObject({ idleTimeoutMillis: 60_000, maxLifetimeSeconds: 600 });
    expect(connectionSettings("postgresql://linkar@localhost?connection_limit=5").connectionString).toBe("postgresql://linkar@localhost/postgres");
  });

  it.each([
    ["p%40ss%2Fword", "p@ss/word"], ["a%z=1", "a%z=1"], ["100%", "100%"], ["x%2Fy%", "x/y%"],
    // Not a letter in any encoding, so nothing is decoded.
    ["%a1", "%a1"],
  ])("may have a password with a bare %%: %s", (written, password) => {
    const url = new URL(connectionSettings(`postgresql://${written}:${written}@localhost/linkar`).connectionString!);
    expect([url.username, url.password].map(decodeURIComponent)).toEqual([password, password]);
  });

  it("reach pg only if Prisma 6 passed them on: it ignored the others, pg would not", () => {
    const { connectionString } = connectionSettings(`${remote}?pgbouncer=true&options=-c%20TimeZone%3DAsia/Kolkata&application_name=shop&sslmode=require&statement_timeout=50&user=nobody&port=1&query_timeout=60`);
    const url = new URL(connectionString!);
    expect([url.username, url.password, url.host, url.pathname]).toEqual(["user", "p%40ss%2Fword", "pooler.example.com:6543", "/postgres"]);
    expect(Object.fromEntries(url.searchParams)).toEqual({ options: "-c TimeZone=Asia/Kolkata", application_name: "shop" });
  });

  it.each([
    [remote, { rejectUnauthorized: false }],
    [`${remote}?sslmode=prefer`, { rejectUnauthorized: false }],
    [`${remote}?sslmode=require&sslaccept=accept_invalid_certs`, { rejectUnauthorized: false }],
    [`${remote}?sslaccept=strict`, { rejectUnauthorized: true }],
    [`${remote}?sslmode=disable`, false],
    // Prisma 6 did not know this one, and did as without it.
    [`${remote}?sslmode=verify-full`, { rejectUnauthorized: false }],
    [`${local}?sslmode=verify-full`, false],
    [local, false],
    ["postgresql://linkar@localhost/linkar?host=/var/run/postgresql", false],
    ["postgresql://linkar@localhost/linkar?host=db.example.com", { rejectUnauthorized: false }],
    [`${local}?sslmode=require`, { rejectUnauthorized: false }],
  ])("encrypt every connection to another machine: %s", (url, ssl) => {
    expect(connectionSettings(url).ssl).toEqual(ssl);
  });

  it("are missed at the first query, not before, and never shown", async () => {
    // Pages are built and demo mode runs without a database.
    const none = databaseAdapter(undefined);
    await expect(none.connect()).rejects.toMatchObject({ code: "P1012", message: "DATABASE_URL is not set." });
    await expect(databaseAdapter("postgresql://user:secret@host:port/linkar").connect()).rejects.toMatchObject({
      code: "P1013", message: "The database URL is not a valid URL.",
    });
  });
});

describe("a database that is not there", () => {
  const query = async (address: string) => {
    const client = new PrismaClient({ adapter: databaseAdapter(address) });
    await client.$queryRaw`SELECT 1`.finally(() => client.$disconnect());
  };

  // localhost often has two addresses, and Node's error for several has no words of its own.
  it.each(["localhost", "127.0.0.1"])("is named as the reason: %s", async (host) => {
    await expect(query(`postgresql://linkar@${host}:1/linkar`)).rejects.toMatchObject({ code: "P1001", message: expect.stringContaining("Can't reach database server: connect ECONNREFUSED") });
  });

  it("is given up on after the shorter of the two limits when it does not answer", async () => {
    const silent = createServer();
    await new Promise<void>((resolve) => { silent.listen(0, "127.0.0.1", resolve); });
    const address = `postgresql://linkar@127.0.0.1:${(silent.address() as AddressInfo).port}/linkar`;
    await expect(query(`${address}?connect_timeout=0.2&pool_timeout=2`)).rejects.toMatchObject({ code: "P1001" });
    await expect(query(`${address}?connect_timeout=2&pool_timeout=0.2`)).rejects.toMatchObject({ code: "P2024" });
    silent.close();
  });
});
