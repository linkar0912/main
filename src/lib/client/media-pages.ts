import { timeLimit } from "./time-limit";

/**
 * Pages of an account's posts, from /api/meta/media, which asks Instagram
 * each time. They are kept in memory, so opening the picker again, or going a
 * step back in the builder, shows the posts at once and does not ask again
 * within a minute. After that the kept ones still show while newer ones load:
 * someone who has just published a Reel comes here to pick it.
 */
const FRESH_FOR_MS = 60_000;
/** Instagram's picture addresses stop working after a while; older posts are not shown. */
const KEPT_FOR_MS = 30 * 60_000;

export type MediaAnswer<T> = { ok: boolean; status: number; payload: T };

/** Where one page of an account's posts is. "" is for when the accounts did not load: the server then takes the first connected one. */
export function mediaPageUrl(accountId: string, after?: string): string {
  const query = new URLSearchParams({ ...(accountId ? { accountId } : {}), ...(after ? { after } : {}) }).toString();
  return `/api/meta/media${query ? `?${query}` : ""}`;
}

const kept = new Map<string, { payload: unknown; at: number; fetcher: typeof fetch }>();

/** What this address answered last, unless that is too long ago. */
export function keptMedia<T>(url: string): T | undefined {
  const page = kept.get(url);
  return page && page.fetcher === fetch && Date.now() - page.at < KEPT_FOR_MS ? (page.payload as T) : undefined;
}

/** After an account was connected or disconnected. */
export function forgetMedia(): void {
  kept.clear();
}

/** Asks now, and keeps the answer. */
export async function fetchMedia<T>(url: string, signal?: AbortSignal): Promise<MediaAnswer<T>> {
  const response = await fetch(url, { signal: timeLimit(signal) });
  // An answer that breaks off is a failure, not an account without posts.
  const payload = (response.ok ? await response.json() : await response.json().catch(() => ({}))) as T;
  if (response.ok) kept.set(url, { payload, at: Date.now(), fetcher: fetch });
  return { ok: response.ok, status: response.status, payload };
}

/** Hands over the posts that were kept, and newer ones as well when those are over a minute old. */
export async function loadMedia<T>(url: string, take: (answer: MediaAnswer<T>) => void): Promise<void> {
  const earlier = keptMedia<T>(url);
  if (earlier === undefined) {
    take(await fetchMedia<T>(url));
    return;
  }
  take({ ok: true, status: 200, payload: earlier });
  if (Date.now() - kept.get(url)!.at < FRESH_FOR_MS) return;
  const answer = await fetchMedia<T>(url).catch(() => null);
  // The posts on screen are still good when only this look at newer ones
  // failed. 409: the account they came from is no longer connected.
  if (answer && (answer.ok || answer.status === 409)) take(answer);
}
