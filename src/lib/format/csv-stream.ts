import { logger } from "../logger";
import { PRIVATE_DOWNLOAD_CACHE_CONTROL } from "../security/export-rate-limit";
import { csvCell } from "./csv";

/** Excel reads Hindi, and anything else beyond plain English letters, only right after this mark. */
const BYTE_ORDER_MARK = "\ufeff";
/** A longer file gets the mark without looking further ahead; it does a plain one no harm. */
const LOOK_AHEAD_CHARS = 1_000_000;
/** What is sent at a time. */
const CHUNK_CHARS = 64_000;
const NOT_COMPLETE = csvCell("This file is not complete. Something went wrong while it was being made, so please export it again.");

/** An id as text. Without the apostrophe a spreadsheet takes one made of digits for a number, and rounds it. */
export function csvId(id: string | undefined): string {
  return csvCell(id && /^\d+$/.test(id) ? `'${id}` : id);
}

/**
 * A CSV that is sent while its rows are still being read, so it can hold all
 * of them. When reading fails halfway the last line says so and the download
 * breaks off, instead of ending in a file that only looks complete.
 */
export async function csvDownload(filename: string, lines: AsyncGenerator<string>): Promise<Response> {
  let head = "";
  let plain = true;
  let ended = false;
  while (!ended && plain && head.length < LOOK_AHEAD_CHARS) {
    const next = await lines.next();
    if (next.done) ended = true;
    else {
      plain = !/\P{ASCII}/u.test(next.value);
      head += `${next.value}\n`;
    }
  }
  const encoder = new TextEncoder();
  let failure: unknown;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(ended && plain ? head : `${BYTE_ORDER_MARK}${head}`));
      if (ended) controller.close();
    },
    async pull(controller) {
      if (failure) {
        controller.error(failure);
        return;
      }
      let chunk = "";
      try {
        while (!ended && chunk.length < CHUNK_CHARS) {
          const next = await lines.next();
          if (next.done) ended = true;
          else chunk += `${next.value}\n`;
        }
      } catch (error) {
        logger.error("Export stopped halfway", { error: error instanceof Error ? error.message : String(error) });
        failure = error;
        chunk += `${NOT_COMPLETE}\n`;
      }
      if (chunk) controller.enqueue(encoder.encode(chunk));
      if (ended) controller.close();
    },
    async cancel() {
      await lines.return(undefined);
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": PRIVATE_DOWNLOAD_CACHE_CONTROL,
      "content-disposition": `attachment; filename="${filename}"`,
    },
  });
}
