import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AutomationRepository } from "@/src/lib/repository";

/** Whether a workspace has, or had, a Facebook Page, for both stores. */
export function describeFacebookAccess(name: string, getRepository: () => AutomationRepository) {
  describe(name, () => {
    async function workspace() {
      const workspaceId = `workspace_${randomUUID()}`;
      await getRepository().ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
      return workspaceId;
    }
    const page = (workspaceId: string) => ({
      workspaceId, pageId: `page_${randomUUID()}`, pageName: "Studio", facebookUserId: "facebook_user", accessTokenEncrypted: "sealed", status: "CONNECTED" as const,
    });

    it("is no for a workspace that never had one, also when another workspace does", async () => {
      const [newcomer, other] = [await workspace(), await workspace()];
      await getRepository().upsertFacebookPage(page(other));
      expect(await getRepository().hasHadFacebookPage(newcomer)).toBe(false);
      expect(await getRepository().hasHadFacebookPage(other)).toBe(true);
    });

    it("stays yes after the last one is disconnected", async () => {
      const workspaceId = await workspace();
      const { id } = await getRepository().upsertFacebookPage(page(workspaceId));
      await getRepository().deleteFacebookPage(workspaceId, id);
      expect(await getRepository().listFacebookPages(workspaceId)).toEqual([]);
      expect(await getRepository().hasHadFacebookPage(workspaceId)).toBe(true);
    });

    // Disconnected before Linkar remembered the Page: its automations, paused and without a Page, are the only trace.
    it("is yes for a workspace with automations made for a Page", async () => {
      const workspaceId = await workspace();
      await getRepository().createAutomation(workspaceId, {
        provider: "FACEBOOK", name: "Prices", status: "PAUSED" as "DRAFT", priority: 0,
        definition: { version: 1, trigger: { type: "comment", mediaIds: [], match: "any", keywords: [] }, conditions: [], actions: [{ type: "private_reply", text: "Hello" }] },
      });
      expect(await getRepository().hasHadFacebookPage(workspaceId)).toBe(true);
    });
  });
}
