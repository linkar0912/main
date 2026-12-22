"use client";

import { useState, type MouseEvent } from "react";
import { Download } from "lucide-react";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { ActionNotice } from "./action-notice";
import { LockedAction, useCanManage, usePlanRefusal } from "./plan-notice";
import { Presence } from "./ui/use-presence";

/** Long enough for a phone that first asks whether to download. */
const KEEP_FILE_MS = 60_000;

async function saveCsv(href: string): Promise<void> {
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

/**
 * "Export CSV" for owners and admins. Where the plan has no exports it says
 * which one does and opens Billing. A refused download says why instead of
 * leaving a failed file behind.
 */
export function ExportCsvButton({ href, className = "button button-secondary", iconSize = 16 }: { href: string; className?: string; iconSize?: number }) {
  const canManage = useCanManage();
  const refusal = usePlanRefusal("exports");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!canManage) return null;
  if (refusal) return <LockedAction refusal={refusal} className={className} iconSize={iconSize}>Export CSV</LockedAction>;

  function download(event: MouseEvent) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    saveCsv(href)
      .catch((caught: unknown) => setError(requestErrorMessage(caught, "Could not export this")))
      .finally(() => setBusy(false));
  }

  return (
    <>
      <a className={className} href={href} download aria-busy={busy || undefined} onClick={download}>
        <Download size={iconSize} aria-hidden /> {busy ? "Exporting…" : "Export CSV"}
      </a>
      <Presence>{error ? <ActionNotice tone="error" message={error} onDismiss={() => setError("")} /> : null}</Presence>
    </>
  );
}
