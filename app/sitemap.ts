import type { MetadataRoute } from "next";
import { LEGAL_PAGE_DATES, isoLegalDate, type LegalPagePath } from "@/src/lib/legal-page-dates";
import { HELP_PAGES_UPDATED, MARKETING_PAGES_UPDATED } from "@/src/lib/seo-pages";
import { publicSiteOrigin } from "@/src/lib/site-url";
import { SEO_SITEMAP_COLLECTIONS, seoCollectionSitemap } from "./seo-sitemap-entries";

/** The effective date the legal page shows, which is when its text last changed. */
const legalPageUpdated = (path: LegalPagePath) => isoLegalDate(LEGAL_PAGE_DATES[path]);

/**
 * Every public, indexable page on the marketing host. Auth, app, and status
 * pages are left out on purpose; robots.ts disallows them. The catalogue is
 * also split into /features/sitemap.xml and the like, but this sitemap stays
 * complete because it is the one already submitted to search engines.
 *
 * lastModified is the date each page's content last changed, kept in code.
 * Never use the build or request time: a date that moves on every deploy
 * teaches search engines to ignore it.
 */
const PUBLIC_PAGES: Array<{ path: string; changeFrequency: "weekly" | "monthly" | "yearly"; priority: number; lastModified: string }> = [
  { path: "/", changeFrequency: "weekly", priority: 1, lastModified: MARKETING_PAGES_UPDATED },
  { path: "/pricing", changeFrequency: "monthly", priority: 0.9, lastModified: MARKETING_PAGES_UPDATED },
  { path: "/support", changeFrequency: "monthly", priority: 0.6, lastModified: HELP_PAGES_UPDATED },
  { path: "/contact", changeFrequency: "yearly", priority: 0.5, lastModified: HELP_PAGES_UPDATED },
  { path: "/terms", changeFrequency: "yearly", priority: 0.3, lastModified: legalPageUpdated("/terms") },
  { path: "/refund-policy", changeFrequency: "yearly", priority: 0.3, lastModified: legalPageUpdated("/refund-policy") },
  { path: "/privacy", changeFrequency: "yearly", priority: 0.3, lastModified: legalPageUpdated("/privacy") },
  { path: "/cookies", changeFrequency: "yearly", priority: 0.2, lastModified: legalPageUpdated("/cookies") },
  { path: "/acceptable-use", changeFrequency: "yearly", priority: 0.2, lastModified: legalPageUpdated("/acceptable-use") },
  { path: "/data-processing", changeFrequency: "yearly", priority: 0.2, lastModified: legalPageUpdated("/data-processing") },
  { path: "/service-providers", changeFrequency: "yearly", priority: 0.2, lastModified: legalPageUpdated("/service-providers") },
  { path: "/data-deletion", changeFrequency: "yearly", priority: 0.2, lastModified: legalPageUpdated("/data-deletion") },
];

export default function sitemap(): MetadataRoute.Sitemap {
  const origin = publicSiteOrigin();
  return [...PUBLIC_PAGES.map(({ path, changeFrequency, priority, lastModified }) => ({
    url: path === "/" ? origin : `${origin}${path}`,
    lastModified,
    changeFrequency,
    priority,
  })),
  ...SEO_SITEMAP_COLLECTIONS.flatMap((collection) => seoCollectionSitemap(collection, origin))];
}
