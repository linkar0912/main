import type { Page } from "@playwright/test";

type Workspace = { limits?: object };

/** Changes what the screens are told about their workspace. The server itself still decides everything. */
export async function tellScreens(page: Page, change: (workspace: Workspace) => object): Promise<void> {
  await page.route("**/api/workspace/bootstrap", async (route) => {
    // A test can be over, and its page gone, while this answer is on its way.
    const answer = await route.fetch()
      .then(async (response) => ({ response, workspace: (await response.json() as { data: Workspace }).data }))
      .catch(() => null);
    if (!answer) return route.abort().catch(() => undefined);
    const { response, workspace } = answer;
    await route.fulfill({ response, json: { data: { ...workspace, ...change(workspace) } } }).catch(() => undefined);
  });
}
