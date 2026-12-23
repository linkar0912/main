/** The largest number an integer column or a page offset may be compared with. */
export const MAX_DATABASE_INTEGER = 2_147_483_647;

/** Postgres takes neither a zero character nor half an emoji, and nothing may be lost over one. */
export function storableText(text: string): string {
  return text.toWellFormed().replaceAll("\u0000", "");
}
