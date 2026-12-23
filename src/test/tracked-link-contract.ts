import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { AutomationRepository } from "@/src/lib/repository";

/**
 * What both stores do with short links. `newWorkspace` returns the id of a
 * fresh, active workspace.
 */
export function describeDeletedLinks(store: { repository: () => AutomationRepository; newWorkspace: () => Promise<string> }) {
  it("keeps a deleted link's clicks and name, and never serves it", async () => {
    const repository = store.repository();
    const [own, other] = [await store.newWorkspace(), await store.newWorkspace()];
    const slug = `sale-${randomUUID().slice(0, 8)}`;
    const link = await repository.createTrackedLink(own, { slug, destination: "https://example.com/first" });
    await repository.recordTrackedLinkClick(link.id, { workspaceId: own, ipHash: "visitor" });

    expect(await repository.deleteTrackedLink(other, link.id)).toBe(false);
    expect(await repository.deleteTrackedLink(own, link.id)).toBe(true);
    expect(await repository.deleteTrackedLink(own, link.id)).toBe(false);

    expect(await repository.getTrackedLinkBySlugPublic(slug)).toBeNull();
    expect(await repository.listTrackedLinks(own, 10)).toEqual([]);
    expect(await repository.listTrackedLinks(own, 10, { deleted: true })).toMatchObject([{ id: link.id, slug, deletedAt: expect.any(String) }]);
    expect(await repository.countTrackedLinks(own)).toEqual({ inUse: 0, deleted: 1 });
    expect((await repository.getTrackedLinkStats(own, link.id))?.totalClicks).toBe(1);
    await expect(repository.createTrackedLink(other, { slug, destination: "https://elsewhere.example/" })).rejects.toThrow(/already used/);

    // Its own workspace may use the name again, and finds the old clicks there.
    const again = await repository.createTrackedLink(own, { slug, destination: "https://example.com/second" });
    expect(again).toMatchObject({ id: link.id, destination: "https://example.com/second" });
    expect(again.deletedAt).toBeUndefined();
    expect((await repository.getTrackedLinkBySlugPublic(slug))?.destination).toBe("https://example.com/second");
    expect((await repository.getTrackedLinkStats(own, link.id))?.totalClicks).toBe(1);
  });

  it("counts every click, and every visitor once", async () => {
    const repository = store.repository();
    const own = await store.newWorkspace();
    const [link, other] = await Promise.all(["bio", "story"].map((name) =>
      repository.createTrackedLink(own, { slug: `${name}-${randomUUID().slice(0, 8)}`, destination: "https://example.com/" })));
    expect(await repository.getTrackedLinkStats(own, link.id)).toMatchObject({ totalClicks: 0, uniqueClicks: 0, topCountries: [] });

    for (const [ipHash, country] of [["asha", "IN"], ["asha", "IN"], ["ravi", "IN"], ["li", "SG"], ["zoya", undefined]] as const) {
      await repository.recordTrackedLinkClick(link.id, { workspaceId: own, ipHash, country });
    }
    await repository.recordTrackedLinkClick(other.id, { workspaceId: own, ipHash: "meera" });

    expect(await repository.getTrackedLinkStats(own, link.id)).toMatchObject({
      totalClicks: 5, uniqueClicks: 4, lastClickedAt: expect.any(String), topCountries: [{ country: "IN", count: 3 }, { country: "SG", count: 1 }],
    });
    const stranger = await store.newWorkspace();
    expect(await repository.getTrackedLinkStats(stranger, link.id)).toBeNull();

    // The same numbers for a page of links at once.
    const unopened = await repository.createTrackedLink(own, { slug: `new-${randomUUID().slice(0, 8)}`, destination: "https://example.com/" });
    expect(await repository.countTrackedLinkClicks(own, [link.id, other.id, unopened.id])).toEqual({ [link.id]: 5, [other.id]: 1, [unopened.id]: 0 });
    expect(await repository.countTrackedLinkClicks(own, [])).toEqual({});
    expect(await repository.countTrackedLinkClicks(stranger, [link.id])).toEqual({ [link.id]: 0 });
  });

  it("does not bring back a link that was taken offline before it was deleted", async () => {
    const repository = store.repository();
    const own = await store.newWorkspace();
    const slug = `off-${randomUUID().slice(0, 8)}`;
    const link = await repository.createTrackedLink(own, { slug, destination: "https://example.com/", disabledAt: "2026-10-01T00:00:00.000Z" });
    expect(await repository.deleteTrackedLink(own, link.id)).toBe(true);

    await expect(repository.createTrackedLink(own, { slug, destination: "https://example.com/" })).rejects.toThrow(/already used/);
    expect(await repository.getTrackedLinkBySlugPublic(slug)).toBeNull();
  });

  it("pages through the links in use, newest first", async () => {
    const repository = store.repository();
    const own = await store.newWorkspace();
    const slugs: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const { slug } = await repository.createTrackedLink(own, { slug: `p${index}-${randomUUID().slice(0, 8)}`, destination: "https://example.com/" });
      slugs.unshift(slug);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const pages = [await repository.listTrackedLinks(own, 2), await repository.listTrackedLinks(own, 2, { offset: 2 }), await repository.listTrackedLinks(own, 2, { offset: 4 })];
    expect(pages.map((page) => page.map((link) => link.slug))).toEqual([slugs.slice(0, 2), slugs.slice(2, 4), slugs.slice(4)]);
  });
}
