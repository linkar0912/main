import { useMemo, useSyncExternalStore } from "react";
import { act } from "@testing-library/react";

/**
 * next/navigation for tests that move through real history entries: the
 * address decides what the hooks return, pushState and replaceState with an
 * address are followed, and going back drops a navigation still under way,
 * all as the Next.js router does.
 *
 *   vi.mock("next/navigation", () => import("@/src/test/next-navigation"));
 */
const listeners = new Set<() => void>();
const tell = () => { for (const listener of listeners) listener(); };
let pending: ReturnType<typeof setTimeout> | undefined;

if (typeof window !== "undefined") {
  for (const method of ["pushState", "replaceState"] as const) {
    const original = window.history[method].bind(window.history);
    window.history[method] = (data, unused, url) => {
      original(data, unused, url);
      if (url) tell();
    };
  }
  window.addEventListener("popstate", () => {
    clearTimeout(pending);
    tell();
  });
}

function useAddress(read: () => string): string {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, read, () => "");
}

export const usePathname = () => useAddress(() => window.location.pathname);

export function useSearchParams(): URLSearchParams {
  const search = useAddress(() => window.location.search);
  return useMemo(() => new URLSearchParams(search), [search]);
}

function navigate(method: "pushState" | "replaceState", href: string): void {
  clearTimeout(pending);
  pending = setTimeout(() => act(() => window.history[method]({}, "", href)), 10);
}

const router = {
  push: (href: string) => navigate("pushState", href),
  replace: (href: string) => navigate("replaceState", href),
  prefetch: () => undefined,
  refresh: () => undefined,
};
export const useRouter = () => router;

/** Lets history events, navigations and the renders they cause happen. */
export const settled = (ms = 60) => act(() => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));

/** The browser's Back button. */
export async function pressBack(): Promise<void> {
  window.history.back();
  await settled();
}

/** Answers matchMedia like a phone (every max-width matches) with reduced motion, so closing is immediate. */
export function phoneMatchMedia(query: string) {
  return { matches: /max-width|reduced-motion/.test(query), addEventListener: () => undefined, removeEventListener: () => undefined };
}
