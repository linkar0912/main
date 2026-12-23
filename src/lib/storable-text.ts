/** Postgres takes neither a zero character nor half an emoji, and nothing may be lost over one. */
export function storableText(text: string): string {
  return text.toWellFormed().replaceAll("\u0000", "");
}
