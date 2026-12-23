"use client";

import { canUseFacebookPages } from "@/src/lib/facebook/availability";
import { useAccountIdentity } from "./app-shell";
import { facebookPagesWaiting } from "./marketing/facebook-availability";

/**
 * Whether a screen offers Facebook Pages, and the sentence that says why not.
 * Until the shell knows, it is neither: nobody sees a choice that disappears.
 */
export function useFacebookOffer(hasPage = false): { offered: boolean; waiting: string | null } {
  const { facebookPages } = useAccountIdentity();
  const offered = canUseFacebookPages({ hasPage: hasPage || facebookPages === true });
  return { offered, waiting: !offered && facebookPages === false ? facebookPagesWaiting : null };
}
