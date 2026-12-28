import { readFileSync } from "node:fs";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma } from "@prisma/client";
import pg from "pg";

/**
 * Connects Prisma to Postgres.
 *
 * Prisma 7 leaves the connections to node-postgres (`pg`), which ignores the
 * settings Prisma 6 read from the database URL: it waits for ever, closes an
 * idle connection after 10 s and does not encrypt. This gives them their
 * meaning back, so the same URLs work with both versions:
 *
 *   connection_limit   how many connections at most (10)
 *   pool_timeout       seconds to wait for a free one, then P2024 (10)
 *   connect_timeout    seconds to wait for a new one, then P1001 (5)
 *   socket_timeout     seconds a statement may take, then P1008 (no limit;
 *                      src/lib/database-time-limit.ts sets one)
 *   max_idle_connection_lifetime   seconds until an unused one is closed (300)
 *   max_connection_lifetime        seconds until any one is replaced (no limit)
 *   sslmode, sslaccept, sslcert    see encryption() below
 *
 * 0 switches a time limit off. `pgbouncer=true` does nothing any more: no
 * statement is prepared under a name, so they all work behind any pooler.
 * Client certificates (sslidentity, sslpassword) are not supported.
 *
 * The scripts in scripts/ load this file with plain Node, also in the
 * production image: keep it free of imports from other Linkar files.
 */
export function databaseAdapter(databaseUrl: string | undefined): Pick<PrismaPg, "provider" | "adapterName" | "connect"> {
  return {
    provider: "postgres",
    adapterName: "@prisma/adapter-pg",
    async connect() {
      const { schema, ...settings } = connectionSettings(databaseUrl);
      const adapter = await new PrismaPg({ ...settings, Client: Connection as unknown as pg.PoolConfig["Client"] }, { schema }).connect();
      const pool = adapter.underlyingDriver();
      const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
      const checkOut = () => connect().catch((error: Error) => { throw withPrismaCode(error, settings); });
      // pg's own query() closes the connection after every error, also after a
      // duplicate (P2002), and a new one takes seven round trips to the database.
      const query = async (...statement: Parameters<pg.PoolClient["query"]>) => {
        const connection = await checkOut();
        try {
          return await connection.query(...statement);
        } finally {
          connection.release();
        }
      };
      Object.assign(pool, { connect: checkOut, query });
      const startTransaction = adapter.startTransaction.bind(adapter);
      adapter.startTransaction = async (isolationLevel) => endOnce(await startTransaction(isolationLevel));
      return adapter;
    },
  };
}

type Transaction = Awaited<ReturnType<Awaited<ReturnType<PrismaPg["connect"]>>["startTransaction"]>>;

/**
 * Sends nothing more after COMMIT or ROLLBACK. Prisma looks at the time limit of
 * a transaction only before each operation, but a nested write has several
 * statements. When the time is up in between, Prisma rolls back and somebody
 * else gets the connection: the rest would be saved there, on its own.
 */
function endOnce(transaction: Transaction): Transaction {
  let ended = false;
  const next = (sql: string) => {
    if (ended) throw databaseError("P2028", "Transaction already closed: its time was up before this statement.");
    ended = sql === "COMMIT" || sql === "ROLLBACK";
  };
  const [queryRaw, executeRaw] = [transaction.queryRaw.bind(transaction), transaction.executeRaw.bind(transaction)];
  transaction.queryRaw = async (query) => { next(query.sql); return queryRaw(query); };
  transaction.executeRaw = async (query) => { next(query.sql); return executeRaw(query); };
  return transaction;
}

const DEFAULT_CONNECTIONS = 10;
const DEFAULT_POOL_TIMEOUT_SECONDS = 10;
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 5;
const DEFAULT_IDLE_SECONDS = 300;
const PASSED_ON = ["host", "options", "application_name"];

type Settings = pg.PoolConfig & { connectTimeoutMillis: number };

export function connectionSettings(databaseUrl: string | undefined): Settings & { schema?: string } {
  // Without an address pg would try whatever Postgres runs on this machine.
  if (!databaseUrl) throw databaseError("P1012", "DATABASE_URL is not set.");
  // The error of `new URL` carries the URL, and with it the password.
  if (!URL.canParse(databaseUrl)) throw databaseError("P1013", "The database URL is not a valid URL.");
  const url = new URL(databaseUrl);
  // pg would take the user's name for the database.
  if (!url.pathname) url.pathname = "/postgres";
  for (const part of ["username", "password"] as const) url[part] = encodeURIComponent(decode(url[part]));
  const number = (name: string, fallback: number) => {
    const value = Number(url.searchParams.get(name) ?? fallback);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const settings = {
    max: number("connection_limit", DEFAULT_CONNECTIONS) || DEFAULT_CONNECTIONS,
    connectionTimeoutMillis: number("pool_timeout", DEFAULT_POOL_TIMEOUT_SECONDS) * 1000,
    connectTimeoutMillis: number("connect_timeout", DEFAULT_CONNECT_TIMEOUT_SECONDS) * 1000,
    query_timeout: number("socket_timeout", 0) * 1000,
    idleTimeoutMillis: number("max_idle_connection_lifetime", DEFAULT_IDLE_SECONDS) * 1000,
    maxLifetimeSeconds: number("max_connection_lifetime", 0),
    // A script that is done may end while connections are still open.
    allowExitOnIdle: true,
    keepAlive: true,
    ssl: encryption(url),
    schema: url.searchParams.get("schema") ?? undefined,
  };
  // What pg finds in the address wins over the settings above. So it only gets
  // what Prisma 6 passed on, which ignored a `statement_timeout` for example.
  for (const name of [...url.searchParams.keys()]) if (!PASSED_ON.includes(name)) url.searchParams.delete(name);
  return { ...settings, connectionString: url.toString() };
}

/**
 * Reads a user name or password as Prisma 6 did: a "%" that begins no code such
 * as %2F stands for itself. pg would get the whole address wrong.
 */
function decode(written: string): string {
  try {
    return decodeURIComponent(written.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  } catch {
    return written;
  }
}

/**
 * Encrypts every connection to another machine. One to this machine is only
 * encrypted with `sslmode=require`, and `sslmode=disable` never encrypts.
 *
 * As with Prisma 6 the certificate is not checked, because Supabase signs its
 * own, not even with `sslmode=verify-full`, which Prisma never knew. Only
 * `sslaccept=strict` checks it, against the CA file in `sslcert` if given. A
 * server without encryption is refused, where Prisma 6 went on without it.
 */
function encryption(url: URL): pg.PoolConfig["ssl"] {
  const mode = url.searchParams.get("sslmode");
  const host = url.searchParams.get("host") || url.hostname;
  const thisMachine = host.startsWith("/") || ["", "localhost", "127.0.0.1", "[::1]"].includes(host);
  if (mode === "disable" || (mode !== "require" && thisMachine)) return false;
  const ca = url.searchParams.get("sslcert");
  return {
    rejectUnauthorized: url.searchParams.get("sslaccept") === "strict",
    ...(ca ? { ca: readFileSync(ca, "utf8") } : {}),
  };
}

function databaseError(code: string, message: string, meta?: Record<string, unknown>): Error {
  return new Prisma.PrismaClientKnownRequestError(message, { code, meta, clientVersion: Prisma.prismaVersion.client });
}

/** The error Prisma 6 had for what pg and Postgres report in their own words. */
function withPrismaCode(error: NodeJS.ErrnoException, settings: Settings): Error {
  // Postgres finds many conflicts only at COMMIT. Prisma 7 passes that error on
  // without a code, and everything that tries again looks for P2034.
  if (error.code === "40001") {
    return databaseError("P2034", "Transaction failed due to a write conflict or a deadlock. Please retry your transaction");
  }
  // From a host with several addresses: one error for each, and no words of its own.
  const attempts: NodeJS.ErrnoException[] = error instanceof AggregateError ? error.errors : [error];
  if (attempts.every(({ syscall }) => syscall === "connect" || syscall === "getaddrinfo")) {
    return databaseError("P1001", `Can't reach database server: ${attempts.map(({ message }) => message).join(", ")}`);
  }
  if (error.code === "ECONNRESET" || error.code === "EPIPE") return databaseError("P1017", "Server has closed the connection.");
  switch (error.message) {
    // All in use, or a new one that took longer than this limit.
    case "timeout exceeded when trying to connect":
    case "Connection terminated due to connection timeout": {
      const [timeout, limit] = [(settings.connectionTimeoutMillis ?? 0) / 1000, settings.max];
      return databaseError("P2024", `Timed out fetching a new connection from the connection pool. (Current connection pool timeout: ${timeout}, connection limit: ${limit})`, { connection_limit: limit, timeout });
    }
    case "Query read timeout":
      return databaseError("P1008", `Socket timeout (the database failed to respond to a query within ${Number(settings.query_timeout) / 1000} s)`);
    case "timeout expired":
      return databaseError("P1001", "Can't reach database server: it did not answer in time.");
    case "Connection terminated":
    case "Connection terminated unexpectedly":
    case "Client has encountered a connection error and is not queryable":
    case "Client was closed and is not queryable":
      return databaseError("P1017", "Server has closed the connection.");
    default:
      return error;
  }
}

class Connection extends pg.Client {
  readonly #settings: Settings;
  #last: Promise<unknown> = Promise.resolve();
  #closedBy: Error | undefined;

  constructor(settings: Settings) {
    super({ ...settings, connectionTimeoutMillis: settings.connectTimeoutMillis });
    this.#settings = settings;
    // The statement that was running reports a lost connection. Node would also
    // stop the process for an "error" event that nobody listens to.
    this.on("error", () => {});
  }

  // pg declares a dozen ways to call this one.
  override query(...statement: [any, any?]): Promise<any> {
    // Prisma starts the statements for several relations at once, also in a
    // transaction with its one connection. They take turns here, so that waiting
    // for the others does not count towards the time limit.
    const result = this.#last.then(() => this.#run(statement));
    // Without its rows, which would stay in memory until the next statement.
    this.#last = result.then(() => {}, () => {});
    return result;
  }

  async #run(statement: [any, any?]) {
    // Prisma still sends ROLLBACK, and after a list of statements it reports what became of that.
    if (this.#closedBy) throw this.#closedBy;
    try {
      return await super.query(...statement);
    } catch (error) {
      const reason = withPrismaCode(error as Error, this.#settings);
      // After an ordinary error the connection is as good as before. After
      // anything else it is closed, which also undoes its transaction: at the time
      // limit pg only stops waiting, and whoever got this connection next would
      // wait behind the statement that is still running on it.
      if (!(error instanceof pg.DatabaseError && error.severity === "ERROR")) {
        this.#closedBy = reason;
        void this.end().catch(() => {});
      }
      throw reason;
    }
  }
}
