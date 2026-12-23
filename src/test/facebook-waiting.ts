import { vi } from "vitest";

/**
 * Stands in for src/lib/facebook/availability with Meta's approval still
 * missing, so that the tests of what customers see until then also pass once
 * the switch in that file is turned on.
 */
const real = await vi.importActual<typeof import("@/src/lib/facebook/availability")>("@/src/lib/facebook/availability");

export const FACEBOOK_PAGES_OPEN: boolean = false;
export const canUseFacebookPages: typeof real.canUseFacebookPages = (who, open = FACEBOOK_PAGES_OPEN) => real.canUseFacebookPages(who, open);
