/**
 * What "The words as one phrase" looks for. Words listed one by one are read
 * together, in the order they were typed ("free", "guide" is "free guide");
 * once an entry holds several words, each entry is a phrase of its own.
 */
export function keywordPhrases(keywords: string[]): string[] {
  const entries = keywords.map((keyword) => keyword.trim()).filter(Boolean);
  return entries.length > 1 && entries.every((entry) => !/\s/u.test(entry)) ? [entries.join(" ")] : entries;
}
