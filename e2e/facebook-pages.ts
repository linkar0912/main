import type { Page } from "@playwright/test";
import { tellScreens } from "./bootstrap";

/**
 * Shows the screens of a workspace that is offered Facebook Pages. A new
 * workspace, as the tests make them, is not until Meta approves Pages
 * (src/lib/facebook/availability.ts).
 */
export async function offerFacebookPages(page: Page): Promise<void> {
  await tellScreens(page, () => ({ facebookPages: true }));
}
