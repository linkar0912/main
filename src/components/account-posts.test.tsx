// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";
import { clearWorkspaceDataCache } from "@/src/lib/client/workspace-data";
import type { AutomationRecord } from "@/src/lib/repository";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/automations/new",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
}));

const { AutomationBuilder } = await import("./automation-builder");
const { QuickAutomationScreen } = await import("./quick-automation-screen");
const { usePostMedia } = await import("./top-posts");

const shop = { id: "c1", igUserId: "ig_shop", username: "shop", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" };
const studio = { ...shop, id: "c2", igUserId: "ig_studio", username: "studio" };
let accounts: object[];
/** What a save is answered; by default it is kept as sent. */
let answerSave: (body: Record<string, unknown>) => Response;
let saves: Array<Record<string, unknown>>;
let asked: string[];

const post = (id: string, caption: string) => ({ id, caption, mediaType: "VIDEO", mediaProductType: "REELS", permalink: `https://www.instagram.com/reel/${id}/`, timestamp: "2026-12-01T10:00:00.000Z" });
const posts: Record<string, object[]> = {
  ig_shop: [post("shop_1", "Shop sale"), post("shop_2", "Shop tour")],
  ig_studio: [post("studio_1", "Studio launch")],
};

beforeEach(() => {
  accounts = [shop, studio];
  answerSave = (body) => Response.json({ data: { id: "automation_1", status: "DRAFT", ...body } });
  saves = [];
  asked = [];
  push.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (init?.method === "POST" || init?.method === "PATCH") {
      saves.push(JSON.parse(String(init.body)));
      return answerSave(saves.at(-1)!);
    }
    if (url.pathname === "/api/meta/connection") return Response.json({ data: accounts });
    if (url.pathname !== "/api/meta/media") return Response.json({ data: [] });
    const accountId = url.searchParams.get("accountId") ?? "";
    asked.push(accountId);
    return posts[accountId] && accounts.some((account) => (account as typeof shop).igUserId === accountId)
      ? Response.json({ data: posts[accountId], paging: {} })
      : Response.json({ error: "That Instagram account is not connected to this workspace" }, { status: 409 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearWorkspaceDataCache();
});

const tile = (name: RegExp) => screen.findByRole("checkbox", { name });
const account = () => screen.getByLabelText("Instagram account") as HTMLSelectElement;
const choose = (id: string) => fireEvent.change(account(), { target: { value: id } });
/** On to the last step, and save there. */
function save() {
  for (let step = 0; step < 6 && !screen.queryByRole("button", { name: /save draft|save changes/i }); step += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
  fireEvent.click(screen.getByRole("button", { name: /save draft|save changes/i }));
}
const NOTICE = "The post you picked is on @shop. Comments there don’t reach @studio, so pick a post on @studio instead.";

const classic: FlowDefinitionV1 = {
  version: 1, trigger: { type: "comment", match: "any", keywords: [], mediaIds: ["shop_1"] }, conditions: [],
  actions: [{ type: "private_reply", text: "Here you go" }],
};
const campaign: FlowDefinitionV2 = {
  version: 2,
  trigger: { type: "comment", source: "specific_media", mediaIds: ["shop_1"], mediaSnapshots: [{ id: "shop_1", caption: "Shop sale", mediaType: "VIDEO", permalink: "https://www.instagram.com/reel/shop_1/", timestamp: "2026-12-01T10:00:00.000Z" }], match: "any", keywords: [] },
  publicReplies: [],
  openingMessage: { text: "Tap below", optInButtonLabel: "Get it" },
  followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
  delivery: { text: "Here it is", url: "https://example.com/a" },
};

describe.each([["classic", classic], ["campaign", campaign]] as const)("the %s builder with two accounts", (_kind, definition) => {
  it("offers the posts of the account it runs on, and clears the ones picked on another", async () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Sale" initialDefinition={definition} initialInstagramAccountId="ig_shop" />);
    expect((await tile(/Shop sale/)).getAttribute("aria-checked")).toBe("true");
    expect(asked).toEqual(["ig_shop"]);

    choose("ig_studio");
    expect((await tile(/Studio launch/)).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("checkbox", { name: /Shop sale/ })).toBeNull();
    expect(screen.getByText(NOTICE)).toBeTruthy();

    // Back to the first account: what was picked there is still picked.
    choose("ig_shop");
    expect((await tile(/Shop sale/)).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText(NOTICE)).toBeNull();

    choose("ig_studio");
    fireEvent.click(await tile(/Studio launch/));
    expect(screen.queryByText(NOTICE)).toBeNull();
    save();
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toMatchObject({ instagramAccountId: "ig_studio", definition: { trigger: { mediaIds: ["studio_1"] } } });
  });

  // Saved like this before, when the list only showed the first account's posts.
  it("takes out posts the save was refused for, and says why where they are picked", async () => {
    answerSave = () => Response.json({ error: NOTICE, code: "posts_on_another_account", mediaIds: ["shop_1"] }, { status: 400 });
    render(<AutomationBuilder automationId="automation_1" initialName="Sale" initialDefinition={definition} initialInstagramAccountId="ig_studio" />);
    await tile(/Studio launch/);
    expect(screen.getByText("1 selected")).toBeTruthy();
    save();

    expect((await screen.findByRole("alert")).textContent).toBe(NOTICE);
    expect(screen.getByText("Tap a post or Reel to select it.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /step 1/i }).getAttribute("aria-current")).toBe("step");
  });

  it("names no other account when its own is not connected any more, and a save asks for one", async () => {
    accounts = [studio];
    render(<AutomationBuilder automationId="automation_1" initialName="Sale" initialDefinition={definition} initialInstagramAccountId="ig_shop" />);
    expect(await screen.findByText(/The account this ran on isn’t connected any more/)).toBeTruthy();
    expect(screen.queryByText(/Runs on/)).toBeNull();
    expect(account().value).toBe("");
    save();
    expect((await screen.findByRole("alert")).textContent).toBe("Choose a connected Instagram account.");
    expect(screen.getByRole("button", { name: /step 1/i }).getAttribute("aria-current")).toBe("step");
    expect(screen.queryByText(/@studio/, { ignore: "option" })).toBeNull();
    expect(saves).toEqual([]);

    choose("ig_studio");
    await tile(/Studio launch/);
    expect(screen.getByText(/^The post you picked is on an account that isn’t connected any more\./)).toBeTruthy();
  });
});

describe("the classic builder", () => {
  it("does the same with the posts of the extra check", async () => {
    const checked: FlowDefinitionV1 = { ...classic, trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] }, conditions: [{ type: "media_is", mediaIds: ["shop_1"] }] };
    render(<AutomationBuilder automationId="automation_1" initialName="Sale" initialDefinition={checked} initialInstagramAccountId="ig_shop" />);
    await screen.findByLabelText("Instagram account");
    choose("ig_studio");
    expect(screen.getByText(NOTICE).closest(".wizard-step")?.textContent).toContain("Only these posts");
    choose("ig_shop");
    expect(screen.queryByText(NOTICE)).toBeNull();

    answerSave = () => Response.json({ error: NOTICE, code: "posts_on_another_account", mediaIds: ["shop_1"] }, { status: 400 });
    save();
    expect((await screen.findByRole("alert")).textContent).toBe(NOTICE);
    expect(saves[0]).toMatchObject({ instagramAccountId: "ig_shop", definition: { conditions: [{ mediaIds: ["shop_1"] }] } });
    expect(screen.getByRole("button", { name: /step 2/i }).getAttribute("aria-current")).toBe("step");
  });

  it("asks for a Page when its own is not connected any more", async () => {
    render(<AutomationBuilder automationId="automation_1" initialName="Sale" initialDefinition={{ ...classic, trigger: { type: "comment", match: "any", keywords: [], mediaIds: [] } }} initialFacebookPageId="page_1" />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/facebook/connection", expect.anything()));
    await screen.findByText(/No Facebook Page is connected yet/);
    save();
    expect((await screen.findByRole("alert")).textContent).toBe("Select a connected Facebook Page.");
    expect(saves).toEqual([]);
  });
});

describe("Quick automation with two accounts", () => {
  it("shows the Reels of the chosen account and hands that account to the builder", async () => {
    render(<QuickAutomationScreen />);
    fireEvent.click(await screen.findByRole("button", { name: "Select Reel Shop sale" }));
    choose("ig_studio");
    expect(await screen.findByRole("button", { name: "Select Reel Studio launch" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Shop sale/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Choose what happens next" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Select Reel Studio launch" }));
    fireEvent.click(screen.getByRole("button", { name: /write your own comment campaign/i }));
    expect(push).toHaveBeenCalledWith("/automations/new?type=campaign&media=studio_1&account=ig_studio");
  });

  it("asks nothing about accounts when there is one", async () => {
    accounts = [studio];
    render(<QuickAutomationScreen />);
    expect(await screen.findByRole("button", { name: "Select Reel Studio launch" })).toBeTruthy();
    expect(screen.queryByLabelText("Instagram account")).toBeNull();
  });
});

describe("the posts in the numbers", () => {
  it("get their pictures from every account that has automations", async () => {
    const automations = [{ id: "a", instagramAccountId: "ig_shop", definition: classic }, { id: "b", instagramAccountId: "ig_studio", definition: classic }] as AutomationRecord[];
    function Captions() {
      return <p>{[...usePostMedia(automations, true)].map(([, info]) => info.caption).join(", ")}</p>;
    }
    render(<Captions />);
    await waitFor(() => expect(document.body.textContent).toMatch(/Shop sale.*Shop tour.*Studio launch/));
  });
});
