/**
 * The day the current text of each legal page took effect. The page shows it
 * at the top and the sitemap repeats it. Move a page's date in the same change
 * as its text, to the day that change goes live.
 */
export const LEGAL_PAGE_DATES = {
  "/terms": "23 December 2026",
  "/refund-policy": "23 December 2026",
  "/acceptable-use": "10 October 2026",
  "/privacy": "23 December 2026",
  "/cookies": "23 December 2026",
  "/data-processing": "23 December 2026",
  "/service-providers": "23 December 2026",
  "/data-deletion": "23 December 2026",
} as const;

export type LegalPagePath = keyof typeof LEGAL_PAGE_DATES;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "10 October 2026", the wording on the page, as "2026-10-10" for search engines. */
export function isoLegalDate(value: string): string {
  const match = /^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/.exec(value.trim());
  const month = match ? MONTHS.indexOf(match[2]) + 1 : 0;
  if (!match || month === 0) throw new Error(`Unreadable legal date: ${value}`);
  return `${match[3]}-${String(month).padStart(2, "0")}-${match[1].padStart(2, "0")}`;
}
