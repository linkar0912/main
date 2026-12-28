/**
 * How long one database statement may take before Linkar gives up on it.
 *
 * `socket_timeout` is the only limit that works on every connection Linkar has.
 * Supabase's pooler ignores `options=-c statement_timeout=...` in a URL, in
 * both of its modes (it passes on only a few settings of its own), and behind
 * the transaction pooler a SET does not stay with the connection that sent it.
 *
 * It is a limit on this side: whoever is waiting gets an error instead of
 * hanging, also when the connection died without a word. The server carries on
 * with the statement until its own limit, two minutes on Supabase unless
 * someone changed it (docs/owner-setup.md has the check). So a single write may
 * still be saved after its error; one in a transaction is not, because COMMIT
 * is never sent. Our end of the connection is closed (database-adapter.ts), so
 * nobody waits behind that statement.
 *
 * It counts per statement, so a long transaction of short statements is not
 * affected. Migrations, backups and the scripts in scripts/ connect by
 * themselves and have no such limit.
 *
 * Web: a page may run into it twice and still answers within the 100 s after
 * which Cloudflare replaces the answer with its own error page. Worker: longer,
 * because it runs the bulk clean-ups.
 */
export const WEB_QUERY_LIMIT_SECONDS = 30;
export const WORKER_QUERY_LIMIT_SECONDS = 60;

/** The URL with a time limit, unless it already has one (`socket_timeout=0` switches it off). */
export function withQueryLimit(url: string | undefined, seconds: number): string | undefined {
  if (!url) return undefined;
  if (/[?&]socket_timeout=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}socket_timeout=${seconds}`;
}
