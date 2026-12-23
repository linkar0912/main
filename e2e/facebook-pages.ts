import type { Page } from "@playwright/test";

/**
 * Shows the screens of a workspace that is offered Facebook Pages. A new
 * workspace, as the tests make them, is not until Meta approves Pages
 * (src/lib/facebook/availability.ts). Only what the screens are told changes.
 */
export async function offerFacebookPages(page: Page): Promise<void> {
  await page.route("**/api/workspace/bootstrap", async (route) => {
    const response = await route.fetch();
    const { data } = (await response.json()) as { data: object };
    await route.fulfill({ response, json: { data: { ...data, facebookPages: true } } });
  });
}
