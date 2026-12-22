/**
 * How long one database statement may take before Prisma gives up on it.
 *
 * `socket_timeout` is the only limit that works on every connection Linkar has.
 * Supabase's pooler ignores `options=-c statement_timeout=...` in a URL, in
 * both of its modes (it passes on only a few settings of its own), and Prisma
 * has no moment to run SET on a new connection.
 *
 * It is a limit on this side: whoever is waiting gets an error instead of
 * hanging, also when the connection died without a word. The server carries on
 * with the statement until its own limit, two minutes on Supabase unless
 * someone changed it (docs/owner-setup.md has the check), and that one
 * connection stays busy until then.
 *
 * It counts per statement, so a long transaction of short statements is not
 * affected. Migrations, backups and the scripts in scripts/ connect by
 * themselves and have no such limit.
 *
 * Web: behind the transaction pooler every statement sits in its own
 * transaction, and undoing that waits for the same limit again. Twice 30 s is
 * still under the 100 s after which Cloudflare replaces the answer with its own
 * error page. Worker: longer, because it runs the bulk clean-ups.
 */
export const WEB_QUERY_LIMIT_SECONDS = 30;
export const WORKER_QUERY_LIMIT_SECONDS = 60;

/** The URL with a time limit, unless it already has one (`socket_timeout=0` switches it off). */
export function withQueryLimit(url: string | undefined, seconds: number): string | undefined {
  if (!url) return undefined;
  if (/[?&]socket_timeout=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}socket_timeout=${seconds}`;
}
