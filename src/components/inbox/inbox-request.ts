import { toReadableApiError } from "@/src/lib/api-error-message";

export type Answer<Data> = {
  /** The HTTP status; 0 when no answer came. */
  status: number;
  data?: Data;
  /** What the server has instead of a change it refused (409). */
  current?: Data;
  /** Why there is no `data`, in words for the screen. */
  error: string;
  /** What became of a reply, where the status alone does not say it. */
  outcome?: string;
};

type AskOptions = RequestInit & {
  /** What to say when the server gives no reason. */
  fallback: string;
  /** Without an answer the request ends by itself after this long. */
  limitMs?: number;
};

/** One request that always ends, so nothing on screen can stay "loading". `signal` lets its owner drop it. */
export async function ask<Data>(url: string, { fallback, limitMs = 30_000, signal, ...init }: AskOptions): Promise<Answer<Data>> {
  const request = new AbortController();
  const drop = () => request.abort();
  if (signal?.aborted) drop();
  signal?.addEventListener("abort", drop);
  const timer = setTimeout(drop, limitMs);
  try {
    const response = await fetch(url, { ...init, signal: request.signal });
    const payload = (await response.json().catch(() => ({}))) as { data?: Data; error?: unknown; outcome?: unknown };
    return {
      status: response.status,
      ...(payload.data ? { [response.ok ? "data" : "current"]: payload.data } : {}),
      error: toReadableApiError(payload.error, fallback),
      ...(typeof payload.outcome === "string" ? { outcome: payload.outcome } : {}),
    };
  } catch {
    // The browser's own words ("Failed to fetch") help nobody.
    return { status: 0, error: `${fallback}. Check your connection and try again.` };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", drop);
  }
}
