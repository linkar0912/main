"use client";

import { useState, type MouseEvent } from "react";
import { Download } from "lucide-react";
import { requestErrorMessage } from "@/src/lib/api-error-message";
import { saveCsv } from "@/src/lib/client/save-csv";
import { ActionNotice } from "./action-notice";
import { LockedAction, useCanManage, usePlanRefusal } from "./plan-notice";
import { Presence } from "./ui/use-presence";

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
