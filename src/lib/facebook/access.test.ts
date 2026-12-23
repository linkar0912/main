import { beforeEach, describe, expect, it, vi } from "vitest";
import { describeFacebookAccess } from "@/src/test/facebook-access-cases";
import { createMemoryRepository } from "../memory-repository";
import type { AutomationRepository } from "../repository";
import { FACEBOOK_PAGES_OPEN } from "./availability";

const mocks = vi.hoisted(() => ({ repository: null as unknown }));
vi.mock("../repository-provider", () => ({ getRepository: () => mocks.repository }));
vi.mock("../env", () => ({ getServerEnv: () => ({ platformOwnerUserIds: ["0a1b-owner"] }) }));

const { mayConnectFacebookPages } = await import("./access");
let repository: AutomationRepository;
beforeEach(() => { mocks.repository = repository = createMemoryRepository(); });

describeFacebookAccess("having had a Facebook Page", () => repository);

describe("mayConnectFacebookPages", () => {
  it("waits for Meta's approval in a new workspace, not for Linkar's owner or whoever has a Page", async () => {
    await repository.ensureWorkspace("w1", "me@example.test");
    expect(await mayConnectFacebookPages({ workspaceId: "w1", userId: "someone" })).toBe(FACEBOOK_PAGES_OPEN);
    expect(await mayConnectFacebookPages({ workspaceId: "w1", userId: "0A1B-OWNER" })).toBe(true);

    await repository.upsertFacebookPage({ workspaceId: "w1", pageId: "p1", pageName: "Studio", facebookUserId: "f1", accessTokenEncrypted: "sealed", status: "CONNECTED" });
    expect(await mayConnectFacebookPages({ workspaceId: "w1", userId: "someone" })).toBe(true);
  });
});
