// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { basicAutomationTemplates } from "@/src/lib/automation/templates";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
// Facebook Pages are offered here; facebook-offer.test.tsx has the workspaces where they are not.
vi.mock("./facebook-offer", () => ({ useFacebookOffer: () => ({ offered: true, waiting: null }) }));

const { TemplatePickerModal } = await import("./template-picker-modal");

describe("TemplatePickerModal", () => {
  afterEach(() => {
    cleanup();
    push.mockClear();
    vi.unstubAllGlobals();
  });

  it("opens as a titled dialog with the channel switch beside the search", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ pageId: "page_1", pageName: "Linkar Demo", status: "CONNECTED" }] }),
    })));
    render(<TemplatePickerModal onClose={() => {}} />);

    expect(screen.getByRole("dialog", { name: "Choose a template" })).toBeTruthy();
    const channel = screen.getByRole("group", { name: "Automation channel" });
    const instagram = within(channel).getByRole("button", { name: "Instagram" });
    const facebook = within(channel).getByRole("button", { name: "Facebook" });

    expect(instagram.getAttribute("aria-pressed")).toBe("true");
    expect(facebook.getAttribute("aria-pressed")).toBe("false");
    expect(channel.querySelector('[data-brand-logo="instagram"]')).toBeTruthy();
    expect(channel.querySelector('[data-brand-logo="facebook"]')).toBeTruthy();
    // The old "Build for / Works with" runway is gone; the hint lives above the grid.
    expect(screen.queryByText("Build for")).toBeNull();
    expect(screen.getByText("Works with comments and messages on Instagram")).toBeTruthy();

    fireEvent.click(facebook);

    expect(instagram.getAttribute("aria-pressed")).toBe("false");
    expect(facebook.getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByLabelText("Facebook Page")).toBeTruthy();
    expect(document.querySelector(".template-channel-select-chevron")).toBeTruthy();
    expect(screen.getByText("Works with comments on your Facebook Page")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Template results" })).toBeTruthy();
  });

  it("switches to a connected Facebook Page and shows only compatible Page-comment recipes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ pageId: "page_1", pageName: "Linkar Demo", status: "CONNECTED" }] }),
    })));
    render(<TemplatePickerModal onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Facebook" }));
    expect(screen.queryByText("Reply when a comment includes chosen words")).toBeNull();
    const pageSelect = await screen.findByLabelText("Facebook Page");
    // The only connected Page is picked for you.
    await waitFor(() => expect((pageSelect as HTMLSelectElement).value).toBe("page_1"));

    expect(await screen.findByText("Reply when a comment includes chosen words")).toBeTruthy();
    expect(screen.queryByText(/Answer common questions/)).toBeNull();
    // Facebook's comment cards say "Page comments", like the category list.
    const fbCard = screen.getByText("Reply when a comment includes chosen words").closest(".template-picker-tile") as HTMLElement;
    expect(fbCard.querySelector(".template-picker-tile-foot > span:first-child")?.textContent).toBe("Page comments");
    fireEvent.click(screen.getByText("Reply when a comment includes chosen words"));

    await waitFor(() => expect(push).toHaveBeenCalledWith(
      "/automations/new?type=classic&template=facebook-keyword-comment-reply&provider=facebook&surface=comment&connection=page_1",
    ));
  });

  it("carries the selected Facebook Page into a blank Page-comment builder", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ pageId: "page_1", pageName: "Linkar Demo", status: "CONNECTED" }] }),
    })));
    render(<TemplatePickerModal onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Facebook" }));
    // The list is on screen before the Pages in it are.
    await screen.findByRole("option", { name: "Linkar Demo" });
    fireEvent.change(screen.getByLabelText("Facebook Page"), { target: { value: "page_1" } });
    fireEvent.click(screen.getByText("Start from scratch"));

    expect(push).toHaveBeenCalledWith("/automations/new?type=classic&provider=facebook&surface=comment&connection=page_1");
  });

  it("lists the campaign quick-start and every premade recipe", () => {
    render(<TemplatePickerModal onClose={() => {}} />);

    expect(screen.getByText("Write your own comment campaign")).toBeTruthy();
    expect(screen.getByText(/Welcome someone’s first message/)).toBeTruthy();
    expect(screen.getByText(/Answer common questions/)).toBeTruthy();
    expect(screen.getByText(/Thank people who mention you in a Story/)).toBeTruthy();
    expect(screen.getByText(/Collect email addresses in messages/)).toBeTruthy();
    expect(screen.getByText("Reply to every new message", { selector: "strong" })).toBeTruthy();
    expect(screen.getAllByText("How it works").length).toBeGreaterThan(0);
    expect(document.querySelector(".template-picker")?.textContent).not.toContain("→");
    expect(screen.getByText(/Send a menu of helpful links/)).toBeTruthy();
    // Template tiles carry no icons anymore.
    expect(document.querySelector(".template-picker-tile-icon")).toBeNull();
  });

  it("narrows to matching templates as you search", () => {
    render(<TemplatePickerModal onClose={() => {}} />);

    fireEvent.change(screen.getByLabelText("Search templates"), { target: { value: "story" } });

    expect(screen.getByText(/Thank people who mention you in a Story/)).toBeTruthy();
    expect(screen.queryByText(/Collect email addresses in messages/)).toBeNull();
    expect(screen.queryByText("Write your own comment campaign")).toBeNull();
  });

  it("navigates to the builder with the template id when a recipe is chosen", () => {
    render(<TemplatePickerModal onClose={() => {}} />);

    fireEvent.click(screen.getByText(/Collect email addresses in messages/));

    expect(push).toHaveBeenCalledWith(
      `/automations/new?type=classic&template=${basicAutomationTemplates.find((t) => t.id === "email-capture")?.id}`,
    );
  });

  it("navigates to a blank classic builder from Start from scratch", () => {
    render(<TemplatePickerModal onClose={() => {}} />);

    fireEvent.click(screen.getByText("Start from scratch"));

    expect(push).toHaveBeenCalledWith("/automations/new?type=classic");
  });

  it("navigates to the campaign builder from the quick-start card", () => {
    render(<TemplatePickerModal onClose={() => {}} />);

    const card = screen.getByText("Write your own comment campaign").closest("button")!;
    // A new campaign starts without the follow check, so the card does not promise one.
    expect(within(card).getByText("When they tap the button, Linkar sends your link.")).toBeTruthy();
    expect(card.textContent).toContain("You can also ask people to follow you first.");
    fireEvent.click(card);

    expect(push).toHaveBeenCalledWith("/automations/new?type=campaign");
  });

  it("filters to one category when a sidebar filter is picked", () => {
    render(<TemplatePickerModal onClose={() => {}} />);
    const categories = within(screen.getByLabelText("Template categories"));

    fireEvent.click(categories.getByText("Story mentions"));

    expect(screen.getByText(/Thank people who mention you in a Story/)).toBeTruthy();
    expect(screen.queryByText(/Collect email addresses in messages/)).toBeNull();
    expect(screen.queryByText("Write your own comment campaign")).toBeNull();

    fireEvent.click(categories.getByText("All templates"));
    expect(screen.getByText(/Collect email addresses in messages/)).toBeTruthy();
  });

  it("groups the comment campaign under Comments, since that's its real trigger", () => {
    render(<TemplatePickerModal onClose={() => {}} />);
    const categories = within(screen.getByLabelText("Template categories"));

    fireEvent.click(categories.getByText("Comments"));

    expect(screen.getByText("Write your own comment campaign")).toBeTruthy();
    expect(screen.queryByText(/Collect email addresses in messages/)).toBeNull();
  });

  it("keeps category labels short and marks the selected one as pressed", () => {
    render(<TemplatePickerModal onClose={() => {}} />);
    const nav = screen.getByLabelText("Template categories");
    const labels = [...nav.querySelectorAll(".template-picker-category-label")].map((label) => label.textContent);

    expect(labels).toEqual(["All templates", "Comments", "Messages", "Story replies", "Story mentions", "First message", "From ads", "Button taps"]);
    for (const long of ["Post & Reel comments", "Instagram messages", "People arriving from ads"]) {
      expect(within(nav).queryByText(long)).toBeNull();
    }

    const all = within(nav).getByRole("button", { name: /All templates/ });
    const messages = within(nav).getByRole("button", { name: /Messages/ });
    expect(all.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(messages);
    expect(messages.getAttribute("aria-pressed")).toBe("true");
    expect(all.getAttribute("aria-pressed")).toBe("false");
    // The full category name heads the results.
    expect(screen.getByRole("heading", { name: "Instagram messages" })).toBeTruthy();
  });

  it("labels each card's type with the same short names as the category list", () => {
    render(<TemplatePickerModal onClose={() => {}} />);
    const short = new Set(["Quick automation", "Comments", "Messages", "Story replies", "Story mentions", "First message", "From ads", "Button taps"]);
    const types = [...document.querySelectorAll(".template-picker-tile-foot > span:first-child")].map((label) => label.textContent ?? "");

    expect(types.length).toBeGreaterThan(1);
    for (const type of types) expect(short.has(type), type).toBe(true);
    expect(types).toContain("Comments");
    expect(types).not.toContain("Post & Reel comments");
  });

  it("puts popular templates first in one grid, each card with at most three numbered steps", () => {
    render(<TemplatePickerModal onClose={() => {}} />);
    const cards = [...document.querySelectorAll<HTMLElement>(".template-picker-grid > .template-picker-tile")];
    const popular = cards.map((card) => Boolean(card.querySelector(".template-picker-badge")));

    expect(cards).toHaveLength(basicAutomationTemplates.filter((t) => t.provider === "INSTAGRAM").length + 1);
    expect(popular.indexOf(false)).toBeGreaterThan(0);
    expect(popular.slice(popular.indexOf(false))).not.toContain(true);
    expect(document.querySelectorAll(".template-picker-grid")).toHaveLength(1);
    for (const card of cards) {
      expect(card.querySelectorAll(".template-picker-steps li").length).toBeLessThanOrEqual(3);
    }
    const first = within(cards[0]);
    expect(first.getByText("Write your own comment campaign")).toBeTruthy();
    expect(first.getByText("Quick automation")).toBeTruthy();
    expect(first.getByText("Popular")).toBeTruthy();
    expect(cards[0].querySelector(".template-picker-step-number")?.textContent).toBe("1");
  });

  it("offers a way out when a search matches nothing", () => {
    render(<TemplatePickerModal onClose={() => {}} />);
    const search = screen.getByLabelText("Search templates") as HTMLInputElement;

    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No templates match “zzz”.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(search.value).toBe("");
    expect(screen.getByText("Write your own comment campaign")).toBeTruthy();
    expect(document.activeElement).toBe(search);
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(<TemplatePickerModal onClose={onClose} />);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalled();
  });

  it("focuses search on open, traps Tab inside, locks scroll, and returns focus on close", () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(<TemplatePickerModal onClose={() => {}} />);
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(screen.getByLabelText("Search templates"));
    expect(document.body.style.overflow).toBe("hidden");

    const focusables = dialog.querySelectorAll<HTMLElement>("button:not([disabled]), input, select, [tabindex]:not([tabindex='-1'])");
    const last = focusables[focusables.length - 1];
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(focusables[0]);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    unmount();
    expect(document.body.style.overflow).toBe("");
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("shows a loading state while the Facebook Pages load", async () => {
    let resolve: (value: unknown) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise((done) => { resolve = done; })));
    render(<TemplatePickerModal onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Facebook" }));
    const select = screen.getByLabelText("Facebook Page") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(screen.getAllByText(/Loading your/i).length).toBeGreaterThan(0);

    resolve({ ok: true, json: async () => ({ data: [{ pageId: "page_1", pageName: "Linkar Demo", status: "CONNECTED" }] }) });
    await waitFor(() => expect((screen.getByLabelText("Facebook Page") as HTMLSelectElement).disabled).toBe(false));
  });

  it("points to Settings instead of a dead end when no Page is connected", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      // A disconnected Page doesn't count as connected.
      json: async () => ({ data: [{ pageId: "page_old", pageName: "Old Page", status: "DISCONNECTED" }] }),
    })));
    const onClose = vi.fn();
    render(<TemplatePickerModal onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: "Facebook" }));

    const links = await screen.findAllByRole("link", { name: /connect one in settings/i });
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("/settings");
    expect(screen.queryByLabelText("Facebook Page")).toBeNull();
    expect(screen.getByText("No Page connected yet")).toBeTruthy();
  });

  it("shows an error with a retry when the Facebook Pages fail to load", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, json: async () => ({ error: "boom" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ pageId: "page_1", pageName: "Linkar Demo", status: "CONNECTED" }] }) });
    vi.stubGlobal("fetch", fetchMock);
    render(<TemplatePickerModal onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Facebook" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not load/i);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("option", { name: "Linkar Demo" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("leads with templates that fit the goals saved in onboarding", () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })));
    render(<TemplatePickerModal onClose={() => {}} goals={["giveaways"]} />);
    const tiles = within(screen.getByRole("region", { name: "Template results" })).getAllByRole("button");
    expect(tiles[0].textContent).toMatch(/Confirm giveaway comments/);
    expect(tiles[0].textContent).toMatch(/Recommended for you/);
  });

  it("keeps popular-first ordering without saved goals", () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })));
    render(<TemplatePickerModal onClose={() => {}} />);
    const tiles = within(screen.getByRole("region", { name: "Template results" })).getAllByRole("button");
    expect(tiles[0].textContent).toMatch(/Popular/);
    expect(screen.queryByText("Recommended for you")).toBeNull();
  });
});
