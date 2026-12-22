/** How long a screen waits for an answer before it says that none came. */
export const ANSWER_LIMIT_MS = 15_000;

/**
 * The signal for a request that a screen shows as loading. On a connection
 * that hangs it gives up, so the screen says "didn’t load, try again" and does
 * not load for ever. `signal` still cancels the request, and is not itself
 * aborted by the limit: a caller can tell leaving the page from a failure.
 *
 * Not AbortSignal.any, which Safari only knows since 17.4.
 */
export function timeLimit(signal?: AbortSignal, limitMs = ANSWER_LIMIT_MS): AbortSignal {
  const request = new AbortController();
  const timer = setTimeout(() => request.abort(new DOMException("No answer in time", "TimeoutError")), limitMs);
  const cancel = () => {
    clearTimeout(timer);
    request.abort(signal?.reason);
  };
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  return request.signal;
}
