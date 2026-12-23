// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TrackedLinksPanel } from "./tracked-links-panel";

type FetchResponse = Response & { ok: boolean; json: () => Promise<unknown> };

function jsonResponse(payload: unknown, ok = true): FetchResponse {
  return {
    ok,
    status: ok ? 200 : 400,
    json: async () => payload,
  } as FetchResponse;
}

describe("TrackedLinksPanel", () => {
  const originalFetch = global.fetch;
  let clipboardWrite: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboardWrite }, configurable: true });
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
  });

  it("says in plain words when a link was made, and whether it still opens", async () => {
    const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const link = (slug: string, expiresAt?: string) => ({ id: slug, slug, destination: "https://example.com/sale", createdAt: daysFromNow(0), ...(expiresAt ? { expiresAt } : {}) });
    global.fetch = vi.fn(async () => jsonResponse({ data: [link("over", daysFromNow(-3)), link("open", daysFromNow(3)), link("plain")] })) as unknown as typeof fetch;

    render(<TrackedLinksPanel />);

    await screen.findByText("/r/over");
    const lines = [...document.querySelectorAll(".tracked-link-copy small")].map((line) => line.textContent);
    expect(lines[0]).toMatch(/^Expired .+\. Created just now$/);
    expect(lines[1]).toMatch(/^Expires .+\. Created just now$/);
    expect(lines[2]).toBe("No tracking tags. Created just now");
  });

  it("renders the list returned by /api/links and supports view-stats + delete", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/links?limit=50") {
        return jsonResponse({
          data: [
            {
              id: "link_1",
              slug: "summer-sale",
              destination: "https://example.com/sale",
              utmSource: "instagram",
              utmCampaign: "summer",
              createdAt: "2026-08-20T10:00:00.000Z",
            },
          ],
        });
      }
      if (url === "/api/links/summer-sale/stats") {
        return jsonResponse({
          data: {
            totalClicks: 12,
            uniqueClicks: 9,
            lastClickedAt: "2026-08-20T11:00:00.000Z",
            topCountries: [{ country: "US", count: 5 }, { country: "IN", count: 4 }],
          },
        });
      }
      // Links are addressed by slug; the old id-based URL 404'd in production.
      if (url === "/api/links/summer-sale") {
        return jsonResponse({ data: { id: "link_1", slug: "summer-sale" } });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<TrackedLinksPanel />);

    expect(await screen.findByText("/r/summer-sale")).toBeTruthy();
    // The destination URL is shown on the row; the same text also lives in the
    // form placeholder, so use the list container to find a unique match.
    const lists = document.querySelectorAll("ul.tracked-link-list");
    expect(lists.length).toBe(1);
    expect(lists[0].textContent).toContain("https://example.com/sale");

    fireEvent.click(screen.getByRole("button", { name: /View stats/i }));
    await waitFor(() => {
      expect(screen.getByText("12 clicks")).toBeTruthy();
    });
    expect(screen.getByText("9 people")).toBeTruthy();
    // Country names, not ISO codes.
    expect(screen.getByText(/Top countries: United States \(5\), India \(4\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Copy URL/i }));
    expect(clipboardWrite).toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: /Copied/i })).toBeTruthy();

    // Delete asks in place (no browser confirm box) and Cancel backs out.
    fireEvent.click(screen.getByRole("button", { name: "Delete /r/summer-sale" }));
    expect(screen.getByRole("group", { name: "Confirm deleting /r/summer-sale" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Confirm deleting /r/summer-sale" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/links/summer-sale", { method: "DELETE" });

    fireEvent.click(screen.getByRole("button", { name: "Delete /r/summer-sale" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete link" }));
    await waitFor(() => expect(screen.queryByText("/r/summer-sale")).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith("/api/links/summer-sale", { method: "DELETE" });
  });

  it("explains a missing name or destination next to the field instead of posting", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [] }));
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<TrackedLinksPanel />);
    await screen.findByText(/No tracked links yet/);

    fireEvent.click(screen.getByRole("button", { name: /New link/ }));
    fireEvent.change(screen.getByLabelText("Short link"), { target: { value: "summer sale!" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));

    expect(screen.getByText("Use only letters, numbers and dashes.")).toBeTruthy();
    expect(screen.getByText("Add the page this link should open.")).toBeTruthy();
    expect(screen.getByLabelText("Short link").getAttribute("aria-invalid")).toBe("true");
    // The first field with a mistake may be off the screen on a phone.
    expect(document.activeElement).toBe(screen.getByLabelText("Short link"));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("Short link"), { target: { value: "summer-sale" } });
    fireEvent.change(screen.getByLabelText("Opens this page"), { target: { value: "example.com/sale" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(screen.getByText("Start the address with https://, like https://example.com/sale.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Opens this page"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says next to the name that it is taken, and anything else right above the button", async () => {
    const answers = [
      { ...jsonResponse({ error: "That short link is already taken. Choose another name." }, false), status: 409 } as Response,
      jsonResponse({ error: "Could not create the link" }, false),
    ];
    global.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === "POST" ? answers.shift()! : jsonResponse({ data: [] })) as unknown as typeof fetch;
    render(<TrackedLinksPanel />);
    await screen.findByText(/No tracked links yet/);
    fireEvent.click(screen.getByRole("button", { name: /New link/ }));
    fireEvent.change(screen.getByLabelText("Short link"), { target: { value: "sale" } });
    fireEvent.change(screen.getByLabelText("Opens this page"), { target: { value: "https://example.com/sale" } });

    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect((await screen.findByText("That short link is already taken. Choose another name.")).id).toBe("tracked-link-slug-error");
    expect(document.activeElement).toBe(screen.getByLabelText("Short link"));

    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Could not create the link");
    expect(alert.nextElementSibling?.contains(screen.getByRole("button", { name: "Create link" }))).toBe(true);
  });

  it("does not make a link that has already expired", async () => {
    const posted: { expiresAt?: string }[] = [];
    global.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return jsonResponse({ data: [] });
      posted.push(JSON.parse(String(init.body)));
      return jsonResponse({ data: { id: "link_1", slug: "sale", destination: "https://example.com/sale", createdAt: new Date().toISOString() } });
    }) as unknown as typeof fetch;
    render(<TrackedLinksPanel />);
    await screen.findByText(/No tracked links yet/);
    fireEvent.click(screen.getByRole("button", { name: /New link/ }));
    fireEvent.change(screen.getByLabelText("Short link"), { target: { value: "sale" } });
    fireEvent.change(screen.getByLabelText("Opens this page"), { target: { value: "https://example.com/sale" } });
    fireEvent.change(screen.getByLabelText("Expires at (optional)"), { target: { value: "2026-01-31T18:00" } });

    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(screen.getByText("Choose a time in the future, or leave this empty.").id).toBe("tracked-link-expires-error");
    expect(document.activeElement).toBe(screen.getByLabelText("Expires at (optional)"));
    expect(posted).toEqual([]);

    fireEvent.change(screen.getByLabelText("Expires at (optional)"), { target: { value: "2199-01-31T18:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await screen.findByText("/r/sale");
    expect(posted).toEqual([expect.objectContaining({ expiresAt: new Date("2199-01-31T18:00").toISOString() })]);
  });

  it("loads the links beyond the first page, and keeps the clicks of deleted ones readable", async () => {
    const link = (id: number, more: object = {}) => ({ id: `link_${id}`, slug: `sale-${id}`, destination: "https://example.com/", createdAt: "2026-08-20T10:00:00.000Z", ...more });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/links?limit=50") return jsonResponse({ data: [link(1), link(2)], total: 3, deletedCount: 1 });
      // A link made in the meantime moved link 2 to this page.
      if (url === "/api/links?limit=50&offset=2") return jsonResponse({ data: [link(2), link(3)], total: 3, deletedCount: 1 });
      if (url === "/api/links?limit=50&deleted=1&offset=0") return jsonResponse({ data: [link(9, { deletedAt: "2026-08-21T10:00:00.000Z" })], total: 1, deletedCount: 1 });
      if (url === "/api/links/sale-9/stats") return jsonResponse({ data: { totalClicks: 25, uniqueClicks: 20, topCountries: [] } });
      throw new Error(`Unexpected fetch ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<TrackedLinksPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Load more (showing 2 of 3)" }));
    expect(await screen.findByText("/r/sale-3")).toBeTruthy();
    expect(screen.getAllByText("/r/sale-2")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Deleted links (1)" }));
    expect(await screen.findByText("/r/sale-9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View stats for deleted link /r/sale-9" }));
    expect(await screen.findByText("25 clicks")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide deleted links" }));
    expect(screen.queryByText("/r/sale-9")).toBeNull();
  });

  it("surfaces server errors from /api/links", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: "workspace required" }, false),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<TrackedLinksPanel />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("workspace required");
  });
});

