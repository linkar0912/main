const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * The start of a text, at most `max` long, never cut through the middle of a
 * character: half an emoji is not valid text, and the database refuses it.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = 0;
  for (const { index, segment } of characters.segment(text)) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  if (end > 0) return text.slice(0, end);
  // One "character" longer than the whole limit: cut between its parts.
  const splitsAPair = /[\uD800-\uDBFF]/.test(text.charAt(max - 1));
  return text.slice(0, splitsAPair ? max - 1 : max);
}
