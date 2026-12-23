import { describe, expect, it } from "vitest";

import { csvCell } from "@/src/lib/format/csv";
import { MAX_RESULT_CHARACTERS } from "@/src/lib/mcp/tool-result";

import { firstContacts } from "./people-csv";

const HEADER = "contact_id,tags,last_seen_at,Which city?";
const at = (minutes: number) => new Date(Date.parse("2026-12-20T00:00:00.000Z") - minutes * 60_000).toISOString();
const row = (id: string, seen: string, city = "Pune") => [id, "vip;new", seen, city].map(csvCell).join(",");
const file = (...rows: string[]) => `${[HEADER, ...rows].join("\n")}\n`;

describe("the part of an export that fits in one answer", () => {
  it("is the whole file when it fits, without the mark for spreadsheets", () => {
    const csv = file(row("a", at(1), "पुणे, or\n\"Mumbai\""), row("b", at(2)));
    expect(firstContacts(`\ufeff${csv}`, false)).toEqual({ csv, count: 2, more: false });
    expect(firstContacts(file(), false)).toEqual({ csv: file(), count: 0, more: false });
    expect(firstContacts("", false)).toEqual({ csv: "", count: 0, more: false });
  });

  it("ends with a whole row, also when a cell holds line breaks, and says where the next part begins", () => {
    const long = `one\ntwo, "three"\n${"x".repeat(1_000)}`;
    const rows = Array.from({ length: 100 }, (_none, index) => row(`c${index}`, at(index), long));
    const part = firstContacts(file(...rows), false);
    expect(part.more).toBe(true);
    expect(part.csv.length).toBeLessThanOrEqual(MAX_RESULT_CHARACTERS);
    expect(part.csv).toBe(file(...rows.slice(0, part.count)));
    // The one that was left out to be safe is the first of the next part.
    expect(part.continueBefore).toBe(new Date(Date.parse(at(part.count)) + 1).toISOString());
  });

  it("keeps people seen at the same moment together, so none is missing between two parts", () => {
    const rows = Array.from({ length: 1_500 }, (_none, index) => row(`contact_${index}`, at(Math.floor(index / 7))));
    const all: string[] = [];
    let before = "";
    for (let parts = 0; parts < 20; parts += 1) {
      const rest = rows.filter((one) => !before || one.split(",")[2] < before);
      const part = firstContacts(file(...rest), false);
      all.push(...part.csv.trimEnd().split("\n").slice(1));
      if (!part.more) break;
      before = part.continueBefore!;
    }
    expect(all).toEqual(rows);
  });

  it("does not trust a row that was cut off while the file was read", () => {
    const csv = `${file(row("a", at(1)), row("b", at(2)))}c,vip,2026-12-1`;
    expect(firstContacts(csv, true)).toMatchObject({ count: 1, more: true, csv: file(row("a", at(1))) });
  });

  it("names no place to continue from when everybody was seen at the same moment", () => {
    const rows = Array.from({ length: 2_000 }, (_none, index) => row(`contact_${index}`, at(1)));
    const part = firstContacts(file(...rows), false);
    expect(part).toMatchObject({ more: true });
    expect(part.count).toBeGreaterThan(500);
    expect(part).not.toHaveProperty("continueBefore");
  });
});
