import { MAX_RESULT_CHARACTERS } from "@/src/lib/mcp/tool-result";

type Row = { text: string; cells: string[] };

const unquoted = (cell: string) => /^"[\s\S]*"$/.test(cell) ? cell.slice(1, -1).replaceAll('""', '"') : cell;

/** The complete rows of a CSV. A cell in quotes may hold commas and line breaks; a row without its end is left out. */
function rowsOf(csv: string): Row[] {
  const rows: Row[] = [];
  let cells: string[] = [];
  let quoted = false;
  let row = 0;
  let cell = 0;
  for (let at = 0; at < csv.length; at += 1) {
    const char = csv[at];
    if (char === '"') quoted = !quoted;
    if (quoted || (char !== "," && char !== "\n")) continue;
    cells.push(unquoted(csv.slice(cell, at)));
    cell = at + 1;
    if (char === ",") continue;
    rows.push({ text: csv.slice(row, cell), cells });
    cells = [];
    row = cell;
  }
  return rows;
}

/**
 * As many contacts of an export as one answer holds, in whole rows.
 * `continueBefore` is where the next part begins: the last_seen_at that none
 * of the rows here has come down to. Rows that share a time stay together, so
 * no contact is left out or given twice.
 */
export function firstContacts(csv: string, cut: boolean): { csv: string; count: number; more: boolean; continueBefore?: string } {
  const [header, ...rows] = rowsOf(csv.replace(/^\ufeff/, ""));
  if (!header) return { csv: "", count: 0, more: false };
  let length = header.text.length;
  const fitting = rows.filter((row) => (length += row.text.length) <= MAX_RESULT_CHARACTERS);
  const more = cut || fitting.length < rows.length;
  const seen = header.cells.indexOf("last_seen_at");
  const last = fitting.at(-1)?.cells[seen] ?? "";
  const older = fitting.filter((row) => row.cells[seen] !== last);
  // Every row has the same time: then there is no place to continue from.
  const kept = more && older.length ? older : fitting;
  return {
    csv: [header, ...kept].map((row) => row.text).join(""),
    count: kept.length,
    more,
    ...(more && older.length ? { continueBefore: new Date(Date.parse(last) + 1).toISOString() } : {}),
  };
}
