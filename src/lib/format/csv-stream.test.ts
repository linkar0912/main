import { describe, expect, it, vi } from "vitest";
import { csvDownload, csvId } from "./csv-stream";

async function* lines(...values: string[]) {
  yield* values;
}

/** What arrives, with the mark still in front if there is one. */
const text = (bytes: ArrayBuffer) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

describe("csvId", () => {
  it("keeps every digit of a long id in a spreadsheet", () => {
    expect(csvId("17895695668004550")).toBe("'17895695668004550");
    expect(csvId("participant_1")).toBe("participant_1");
    expect(csvId("=1+1")).toBe("'=1+1");
    expect(csvId(undefined)).toBe("");
  });
});

describe("csvDownload", () => {
  it("starts with the mark Excel needs as soon as a line has Hindi in it", async () => {
    const response = await csvDownload("people.csv", lines("name", "Asha", "आशा"));
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="people.csv"');
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const bytes = await response.arrayBuffer();
    expect([...new Uint8Array(bytes).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(text(bytes)).toBe("\ufeffname\nAsha\nआशा\n");
  });

  it("leaves a plain file as it always was", async () => {
    expect(text(await (await csvDownload("people.csv", lines("name", "Asha"))).arrayBuffer())).toBe("name\nAsha\n");
  });

  it("does not read a long file to its end before sending it", async () => {
    let read = 0;
    async function* many() {
      for (; read < 1_000; read += 1) yield read === 900 ? "आशा" : "x".repeat(10_000);
    }
    const response = await csvDownload("people.csv", many());
    expect(read).toBeLessThan(200);
    const body = text(await response.arrayBuffer());
    expect(body.startsWith("\ufeffxxx")).toBe(true);
    expect(body.trimEnd().split("\n")).toHaveLength(1_000);
    expect(body).toContain("\nआशा\n");
  });

  it("says in the file that it is not complete, and breaks the download off, when reading fails halfway", async () => {
    async function* broken() {
      yield "नाम";
      yield "Asha";
      throw new Error("database gone");
    }
    const reader = (await csvDownload("people.csv", broken())).body!.getReader();
    const received: string[] = [];
    await expect((async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        received.push(new TextDecoder().decode(value));
      }
    })()).rejects.toThrow("database gone");
    expect(received.at(-1)).toContain("This file is not complete.");
  });

  it("fails before the download starts when the first rows cannot be read", async () => {
    async function* broken(): AsyncGenerator<string> {
      yield "name";
      throw new Error("database gone");
    }
    await expect(csvDownload("people.csv", broken())).rejects.toThrow("database gone");
  });

  it("stops reading when the person cancels the download", async () => {
    const stopped = vi.fn();
    async function* endless() {
      try {
        for (;;) yield "आशा";
      } finally {
        stopped();
      }
    }
    await (await csvDownload("people.csv", endless())).body!.cancel();
    expect(stopped).toHaveBeenCalledOnce();
  });
});
