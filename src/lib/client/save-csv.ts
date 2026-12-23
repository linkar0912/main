import { toReadableApiError } from "@/src/lib/api-error-message";

/** Long enough for a phone that first asks whether to download. */
const KEEP_FILE_MS = 60_000;

/** Downloads an export. Throws a readable error when it is refused, so no failed file is left behind. */
export async function saveCsv(href: string): Promise<void> {
  const response = await fetch(href);
  if (!response.ok) {
    // A refusal is JSON, except "Too many exports", which is a plain sentence.
    const answer: unknown = await response.clone().json().catch(() => (response.status === 429 ? response.text() : null));
    throw new Error(toReadableApiError(answer, "Could not export this. Try again in a moment."));
  }
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "linkar-export.csv";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), KEEP_FILE_MS);
}
