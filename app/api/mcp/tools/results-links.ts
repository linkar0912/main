import { z } from "zod";

import * as statsRoute from "@/app/api/links/[slug]/stats/route";
import * as linkRoute from "@/app/api/links/[slug]/route";
import * as linksRoute from "@/app/api/links/route";
import { getServerEnv } from "@/src/lib/env";
import { plural } from "@/src/lib/insights-summary";
import type { TrackedLinkRecord, TrackedLinkStats } from "@/src/lib/repository";

import { answer, askFirst, CONFIRM, defineTool, fromRoute, refuse, type Fields } from "../tool";

type ListedLink = TrackedLinkRecord & { totalClicks?: number };

const LINK_NAME = z.string().min(1).describe("The name at the end of the short link: summer-sale for …/r/summer-sale. The whole address works too.");

/** Names are stored in small letters. */
function nameOf(link: string): string {
  return (/\/r\/([^/?#]+)/.exec(link)?.[1] ?? link).trim().toLowerCase();
}

function addressOf(slug: string): string {
  return `${getServerEnv().appUrl}/r/${slug}`;
}

function stateOf(link: TrackedLinkRecord): string {
  if (link.deletedAt) return "deleted";
  if (link.disabledAt) return "switched_off_by_linkar";
  return link.expiresAt && Date.parse(link.expiresAt) <= Date.now() ? "expired" : "working";
}

/** The conversion address stays out, as in the app: it can hold a secret of the customer's. */
function shownLink(link: ListedLink): Fields {
  const { slug, destination, totalClicks, utmSource, utmMedium, utmCampaign, utmTerm, utmContent, notes, conversionUrl, expiresAt, createdAt, deletedAt } = link;
  return {
    slug, address: addressOf(slug), destination, state: stateOf(link), clicks: totalClicks,
    utmSource, utmMedium, utmCampaign, utmTerm, utmContent, notes,
    ...(conversionUrl ? { conversionUrlSet: true } : {}),
    expiresAt, createdAt, deletedAt,
  };
}

const listTrackedLinks = defineTool({
  name: "list_tracked_links",
  title: "List tracked links",
  description: "The workspace's short links, newest first: address, where each goes, how often it was opened, its tags, and whether it still works. Deleted links keep their clicks: ask for them with deleted. People and countries of one link are in get_tracked_link_stats. The links that comment-to-link automations send are not in this list; get_insights counts their clicks.",
  access: "read",
  input: {
    deleted: z.boolean().optional().describe("true lists the deleted links instead of the ones in use."),
    limit: z.int().min(1).max(100).optional().describe("How many, 25 when left out."),
    offset: z.int().min(0).optional().describe("How many to skip: nextOffset of the answer before."),
  },
  async run({ deleted = false, limit = 25, offset = 0 }, { call }) {
    const result = await call(linksRoute.GET, { method: "GET", route: "/api/links", query: { include: "clicks", limit, offset, ...(deleted ? { deleted: 1 } : {}) } });
    return fromRoute(result, (body) => {
      const { data, total, deletedCount } = body as { data: ListedLink[]; total: number; deletedCount: number };
      const next = offset + data.length;
      return { links: data.map(shownLink), total, deletedLinks: deletedCount, ...(data.length > 0 && next < total ? { nextOffset: next } : {}) };
    });
  },
});

// What the route would cut off without a word is refused here instead.
const TAG = z.string().max(200).optional();

const createTrackedLink = defineTool({
  name: "create_tracked_link",
  title: "Create a tracked link",
  description: "Makes a short link that counts clicks and tags where visitors came from. It works at once for everybody who has it. A name can be used only once in all of Linkar. The name of a link this workspace deleted brings that link back, with its earlier clicks. A link cannot be changed later, only deleted and made again.",
  access: "write",
  input: {
    slug: z.string().min(1).describe("The name at the end of the short link: small letters, numbers, - and _, at most 41, such as summer-sale."),
    destination: z.string().min(1).describe("The page it opens: a public address starting with https:// or http://."),
    expiresAt: z.iso.datetime({ offset: true }).optional().describe("When it stops working, with the time zone, such as 2027-01-31T23:59:00+05:30. Leave it out for a link that keeps working."),
    utmSource: TAG.describe("Source tag (utm_source) added to the page's address, such as instagram."),
    utmMedium: TAG.describe("Medium tag (utm_medium), such as dm."),
    utmCampaign: TAG.describe("Campaign tag (utm_campaign), such as summer."),
    utmTerm: TAG.describe("Term tag (utm_term)."),
    utmContent: TAG.describe("Content tag (utm_content)."),
    conversionUrl: z.string().optional().describe("An address of the customer's own server that is told about every click. Only when they ask for it."),
    notes: z.string().max(240).optional().describe("A note for the team. Visitors never see it."),
  },
  async run(input, { call }) {
    const result = await call(linksRoute.POST, { method: "POST", route: "/api/links", body: { ...input, slug: nameOf(input.slug) } });
    return fromRoute(result, (body) => ({ done: true, link: shownLink(body.data as ListedLink) }));
  },
});

const getTrackedLinkStats = defineTool({
  name: "get_tracked_link_stats",
  title: "Clicks of a tracked link",
  description: "How one short link does: clicks, people (each counted once), the last click, and the five countries with the most clicks. Works for deleted links too.",
  access: "read",
  input: { slug: LINK_NAME },
  async run({ slug }, { call }) {
    const result = await call(statsRoute.GET, { method: "GET", route: "/api/links/[slug]/stats", params: { slug: nameOf(slug) } });
    return fromRoute(result, (body) => {
      const { link, totalClicks, uniqueClicks, lastClickedAt, topCountries } = body.data as TrackedLinkStats;
      return {
        link: shownLink({ ...link, totalClicks }),
        people: uniqueClicks,
        lastClickAt: lastClickedAt ?? null,
        topCountries: topCountries.map(({ country, count }) => ({ country, clicks: count })),
      };
    });
  },
});

const deleteTrackedLink = defineTool({
  name: "delete_tracked_link",
  title: "Delete a tracked link",
  description: "Deletes a short link: it stops opening everywhere it was shared, also in messages already sent. Its clicks are kept, and nobody else can take its name. For owners and admins.",
  access: "write",
  destructive: true,
  input: { slug: LINK_NAME, ...CONFIRM },
  async run({ slug, confirm }, { key, call }) {
    // As on the page, where a member has no Delete button: nobody is asked about something that is refused afterwards.
    if (key.role === "MEMBER") return fromRoute({ ok: false, status: 403, body: { error: "forbidden" } });
    const params = { slug: nameOf(slug) };
    const found = await call(statsRoute.GET, { method: "GET", route: "/api/links/[slug]/stats", params });
    if (!found.ok) return fromRoute(found);
    const { link, totalClicks, uniqueClicks } = (found.body as { data: TrackedLinkStats }).data;
    const address = addressOf(link.slug);
    if (link.deletedAt) return refuse("already_deleted", "This link is deleted already. Its clicks are still in get_tracked_link_stats.");
    if (!confirm) {
      const opened = totalClicks === 0 ? "Nobody has opened it yet." : `It was opened ${plural(totalClicks, "time", "times")} by ${plural(uniqueClicks, "person", "people")}.`;
      return askFirst(`This deletes the short link “${address}”, which opens “${link.destination}”. ${opened} It stops working everywhere it was shared, also in messages already sent. Its clicks stay under “Deleted links”, and nobody else can take its name.`);
    }
    const result = await call(linkRoute.DELETE, { method: "DELETE", route: "/api/links/[slug]", params });
    return fromRoute(result, () => ({ done: true, message: `The short link “${address}” no longer works. Its clicks stay under “Deleted links” on the Insights page.` }));
  },
});

export const LINK_TOOLS = [listTrackedLinks, createTrackedLink, getTrackedLinkStats, deleteTrackedLink];
