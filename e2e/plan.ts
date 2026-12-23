import type { Page } from "@playwright/test";
import { tellScreens } from "./bootstrap";

/**
 * Shows the screens the way a paid plan sees them. Test workspaces are on
 * Free, where broadcasts, sequences, tracked links and exports are replaced by
 * a notice.
 */
export async function showPaidPlan(page: Page): Promise<void> {
  await tellScreens(page, ({ limits }) => ({
    limits: { ...limits, sequencesEnabled: true, sequenceLimit: 25, broadcastsEnabled: true, monthlyBroadcastLimit: 10, trackedLinksEnabled: true, exportsEnabled: true },
  }));
}
