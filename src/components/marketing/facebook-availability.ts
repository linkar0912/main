import { FACEBOOK_PAGES_OPEN } from "@/src/lib/facebook/availability";

/**
 * What the website says about Facebook Pages while Meta's approval is still
 * missing, and null once it is there. Every place that names Pages asks here,
 * so the one switch in src/lib/facebook/availability.ts changes them all.
 */
export const facebookPagesWaiting: string | null = FACEBOOK_PAGES_OPEN
  ? null
  : "Facebook Pages are waiting for Meta’s approval, so a new Page cannot be connected yet.";
