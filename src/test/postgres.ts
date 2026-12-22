/**
 * For tests that only mean something against a real Postgres: check
 * constraints, raw SQL, time zones, locks. They run when TEST_DATABASE_URL
 * points at a local database with every migration applied (CI's migrations job
 * sets it) and are skipped everywhere else. Name them `*.postgres.test.ts`.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function testDatabaseUrl(): string | undefined {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return undefined;
  const host = new URL(url).hostname;
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`Refusing to run database tests: TEST_DATABASE_URL (${host}) is not local.`);
  }
  // Code that uses the shared client reads DATABASE_URL when it is imported.
  process.env.DATABASE_URL = url;
  return url;
}
