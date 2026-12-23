import { useSyncExternalStore } from "react";

/**
 * Whether the sign-in ended while the app is open. Every screen calls fetch
 * by itself, so this listens there, in the one place that sees every answer:
 * a 401 from the app's own API means whatever is tried next is refused too.
 */
let ended = false;
const listeners = new Set<() => void>();

function setEnded(next: boolean) {
  if (ended === next) return;
  ended = next;
  for (const listener of listeners) listener();
}

function isAppApi(input: RequestInfo | URL): boolean {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
  return url.origin === window.location.origin && url.pathname.startsWith("/api/") && url.pathname !== "/api/health";
}

let asking: Promise<void> | undefined;

/**
 * Routes also answer 401 when Supabase could not check a sign-in for a moment.
 * GET /api/account tells the two apart, so nobody reads that they were signed
 * out while they were not.
 */
function askWhetherEnded(send: typeof window.fetch): void {
  if (ended) return;
  asking ??= send.call(window, "/api/account", { cache: "no-store" })
    .then((response) => { if (response.status === 401) setEnded(true); }, () => undefined)
    .finally(() => { asking = undefined; });
}

/**
 * Starts listening. The app shell calls it as its module loads, before any
 * screen asks for anything: the caches in workspace-data.ts start over when
 * fetch is replaced under them.
 */
export function watchSession(): void {
  const send = window.fetch;
  window.fetch = async function watchedFetch(input: RequestInfo | URL, init?: RequestInit) {
    const askedAfterwards = ended;
    const response = await send.call(window, input, init);
    if (response.status === 401 && isAppApi(input)) {
      // Other 401s, such as a payment that does not check out, name their reason.
      void response.clone().json().then(
        (payload: { error?: unknown }) => {
          if (/^unauthorized$/i.test(String(payload?.error))) askWhetherEnded(send);
        },
        () => undefined,
      );
    } else if (askedAfterwards && response.ok && isAppApi(input)) {
      setEnded(false);
    }
    return response;
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSessionEnded(): boolean {
  return useSyncExternalStore(subscribe, () => ended, () => false);
}

/** The sign-in page, coming back to the page that is open now. */
export function signInHref(): string {
  return `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
}
