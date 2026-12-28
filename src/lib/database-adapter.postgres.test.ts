import { randomUUID } from "node:crypto";
import { type AddressInfo, createConnection, createServer } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { type Prisma, PrismaClient } from "@prisma/client";
import { afterEach, describe, expect, it } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { databaseAdapter } from "./database-adapter";

const url = testDatabaseUrl();

describe.skipIf(!url)("the database connection, on Postgres", () => {
  const open: PrismaClient[] = [];
  const address = (settings: string) => `${url}${url!.includes("?") ? "&" : "?"}${settings}`;
  const connect = (settings: string) => {
    const client = new PrismaClient({ adapter: databaseAdapter(address(settings)) });
    open.push(client);
    return client;
  };
  afterEach(async () => { await Promise.all(open.splice(0).map((client) => client.$disconnect())); });

  type Database = Pick<Prisma.TransactionClient, "$queryRaw">;
  const wait = (database: Database, seconds: number) => database.$queryRaw`SELECT 1 AS "done" FROM pg_sleep(${seconds}::float8)`;
  const connection = async (database: Database) => (await database.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS "pid"`)[0].pid;
  const took = async (work: Promise<unknown>) => {
    const start = performance.now();
    await work;
    return (performance.now() - start) / 1000;
  };
  const workspace = () => {
    const id = `workspace_${randomUUID()}`;
    return { id, name: "Shop", slug: id };
  };
  /** Everybody who calls this goes on once all of them have. */
  const meeting = (people: number) => {
    let start = () => {};
    const all = new Promise<void>((resolve) => { start = resolve; });
    return () => { if ((people -= 1) === 0) start(); return all; };
  };
  const refusals = async (work: Promise<unknown>[]) =>
    (await Promise.allSettled(work)).flatMap((result) => result.status === "rejected" ? [result.reason.code as string] : []);

  it("gives up on a statement after the time limit, and nobody waits behind it", async () => {
    const client = connect("connection_limit=1&socket_timeout=0.3");
    expect(await took(expect(wait(client, 3)).rejects.toMatchObject({ code: "P1008" }))).toBeLessThan(1.5);
    expect(await took(wait(client, 0))).toBeLessThan(1);

    const data = workspace();
    const changes = [
      () => client.$transaction(async (transaction) => {
        await transaction.workspace.create({ data });
        await wait(transaction, 3);
      }),
      () => client.$transaction([client.workspace.create({ data }), client.$queryRaw`SELECT 1 AS "done" FROM pg_sleep(3)`]),
    ];
    for (const change of changes) {
      expect(await took(expect(change()).rejects.toMatchObject({ code: "P1008" }))).toBeLessThan(1.5);
      expect(await took(wait(client, 0))).toBeLessThan(1);
    }
    expect(await client.workspace.count({ where: { id: data.id } })).toBe(0);
  });

  // A nested write has several statements, and Prisma 7 looks at the time limit only before the first.
  it("saves nothing of a transaction that ran out of time, not even the rest of a nested write", async () => {
    const client = connect("connection_limit=2");
    const data = workspace();
    await client.workspace.create({ data });
    const together = meeting(2);
    const slow = client.$transaction(async (transaction) => {
      await transaction.workspace.update({ where: { id: data.id }, data: { name: "Slow" } });
      await together();
      await wait(transaction, 0.6);
    });
    await together();
    await expect(client.$transaction((transaction) => transaction.workspace.update({
      where: { id: data.id },
      data: { name: "Late", members: { create: { id: data.id, email: "late@example.test", role: "MEMBER" } } },
    }), { timeout: 200 })).rejects.toMatchObject({ code: "P2028" });
    await slow;
    // Somebody else's turn on the same connections.
    await Promise.all([wait(client, 0.1), wait(client, 0.1)]);
    expect(await client.workspace.findUnique({ where: { id: data.id }, select: { name: true, members: true } })).toEqual({ name: "Slow", members: [] });
  });

  // Prisma does this for a query with several relations; in a transaction they all share its one connection.
  it("counts only a statement's own time when a transaction gets several at once", async () => {
    const database = await databaseAdapter(address("socket_timeout=0.4")).connect();
    const transaction = await database.startTransaction();
    const three = [1, 2, 3].map(() => transaction.queryRaw({ sql: "SELECT 1 FROM pg_sleep(0.25)", args: [], argTypes: [] }));
    await expect(Promise.all(three)).resolves.toHaveLength(3);
    await transaction.rollback();
    await database.dispose();
  });

  // An export's fifty thousand rows would stay in memory until somebody needs that connection again.
  it("forgets what a statement returned", async () => {
    setFlagsFromString("--expose-gc");
    const database = await databaseAdapter(address("connection_limit=1")).connect();
    const rows = new WeakRef((await database.queryRaw({ sql: "SELECT 1", args: [], argTypes: [] })).rows);
    await new Promise((resolve) => setTimeout(resolve));
    runInNewContext("gc")();
    expect(rows.deref()).toBeUndefined();
    await database.dispose();
  });

  it("says so when no connection gets free in time", async () => {
    const client = connect("connection_limit=1&pool_timeout=0.3");
    const long = wait(client, 1).then(() => "done");
    await expect(client.workspace.count()).rejects.toMatchObject({ code: "P2024", message: expect.stringContaining("connection limit: 1") });
    await expect(client.$transaction((transaction) => wait(transaction, 0), { maxWait: 100 })).rejects.toMatchObject({ code: "P2028" });
    expect(await long).toBe("done");
    await expect(wait(client, 0)).resolves.toHaveLength(1);
  });

  // Prisma 7 loses the code of a conflict that Postgres finds at COMMIT, and everything that tries again looks for it.
  it("asks for another try when two transactions got in each other's way", async () => {
    const client = connect("connection_limit=2");
    const two = [workspace(), workspace()];
    await client.workspace.createMany({ data: two });
    const active = { id: { in: two.map(({ id }) => id) }, status: "ACTIVE" as const };
    const together = meeting(2);
    // Each may close one as long as the other stays.
    const refused = await refusals(two.map(({ id }) => client.$transaction(async (transaction) => {
      expect(await transaction.workspace.count({ where: active })).toBe(2);
      await together();
      await transaction.workspace.update({ where: { id }, data: { status: "SUSPENDED" } });
    }, { isolationLevel: "Serializable" })));
    // Both, if something else in this database gets in their way as well.
    expect(refused.length).toBeGreaterThan(0);
    expect(new Set(refused)).toEqual(new Set(["P2034"]));
    expect(await client.workspace.count({ where: active })).toBe(refused.length);
  });

  it("asks for another try when two transactions wait for each other", async () => {
    const client = connect("connection_limit=2");
    const two = [workspace(), workspace()];
    await client.workspace.createMany({ data: two });
    const together = meeting(2);
    const refused = await refusals([two, two.toReversed()].map(([first, second]) => client.$transaction(async (transaction) => {
      await transaction.workspace.update({ where: { id: first!.id }, data: { name: "Mine" } });
      await together();
      await transaction.workspace.update({ where: { id: second!.id }, data: { name: "Mine too" } });
    })));
    expect(refused).toEqual(["P2034"]);
  });

  it("keeps its connection after a duplicate, and gets another one when the server closed it", async () => {
    const client = connect("connection_limit=1");
    const data = workspace();
    const first = await connection(client);
    await client.workspace.create({ data });
    for (let again = 0; again < 3; again += 1) await expect(client.workspace.create({ data })).rejects.toMatchObject({ code: "P2002" });
    expect(await connection(client)).toBe(first);

    await expect(client.$queryRaw`SELECT pg_terminate_backend(pg_backend_pid())`).rejects.toThrow();
    expect(await connection(client)).not.toBe(first);
  });

  // Without a listener for it, Node stops the whole process.
  it.each(["destroy", "resetAndDestroy"] as const)("survives a connection that breaks in the middle of a statement (%s)", async (end) => {
    const database = new URL(address("connection_limit=1"));
    const { hostname, port } = database;
    let cut = () => {};
    const line = createServer((ours) => {
      const theirs = createConnection(Number(port) || 5432, hostname);
      ours.pipe(theirs).pipe(ours);
      cut = () => { ours[end](); theirs.destroy(); };
    });
    await new Promise<void>((resolve) => { line.listen(0, "127.0.0.1", resolve); });
    database.host = `127.0.0.1:${(line.address() as AddressInfo).port}`;
    const client = new PrismaClient({ adapter: databaseAdapter(database.toString()) });
    open.push(client);
    const before = await connection(client);
    setTimeout(cut, 100);
    await expect(wait(client, 1)).rejects.toMatchObject({ code: "P1017" });
    expect(await connection(client)).not.toBe(before);
    line.close();
  });

  it("ends only the transaction whose connection the server closed", async () => {
    const client = connect("connection_limit=2");
    const data = workspace();
    await expect(client.$transaction(async (transaction) => {
      await transaction.workspace.create({ data });
      await client.$queryRaw`SELECT pg_terminate_backend(${await connection(transaction)}::int)`;
      await new Promise((resolve) => setTimeout(resolve, 100));
      await transaction.workspace.count();
    })).rejects.toMatchObject({ code: "P1017" });
    expect(await client.workspace.count({ where: { id: data.id } })).toBe(0);
  });
});
