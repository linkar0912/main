import type { Page } from "@playwright/test";

/**
 * Shows the screens the way a paid plan sees them. Test workspaces are on
 * Free, where broadcasts, sequences, tracked links and exports are replaced by
 * a notice. Only what the screens are told changes; the server still refuses.
 */
export async function showPaidPlan(page: Page): Promise<void> {
  await page.route("**/api/workspace/bootstrap", async (route) => {
    const response = await route.fetch();
    const { data } = (await response.json()) as { data: { limits?: object } };
    await route.fulfill({
      response,
      json: {
        data: {
          ...data,
          limits: { ...data.limits, sequencesEnabled: true, sequenceLimit: 25, broadcastsEnabled: true, monthlyBroadcastLimit: 10, trackedLinksEnabled: true, exportsEnabled: true },
        },
      },
    });
  });
}
