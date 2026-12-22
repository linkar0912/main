"use client";

import { Presence } from "@/src/components/ui/use-presence";
import { useLayoutEffect, useState } from "react";

import type { AdminOperationDetail } from "@/src/lib/admin/operations/types";
import { adminCommand, adminCommandResponse, adminErrorMessage, downloadAdminFile } from "../shared/admin-request";
import { ReasonDialog } from "../shared/reason-dialog";
import { actionLabel } from "./labels";

const warning: Record<string, string> = {
  archive: "This takes it out of use without deleting its history.",
  restore_version: "This brings back everything as it was then, also whether it was on. What is there now is saved as a new version first.",
  delete: "This only works when nothing else depends on it.",
  retry: "Retry is blocked if Meta already confirmed this message.",
  reprocess: "The original event and its time are kept. Only complete stored events can be replayed, and replays are capped.",
  release_stale_claim: "This send stopped without a result from Meta. Releasing it marks the outcome unknown so it is never sent twice.",
  cancel_pending: "Only messages that have not been sent yet are cancelled.",
};

const versionState: Record<string, string> = { ACTIVE: "On", PAUSED: "Off", DRAFT: "Draft" };
const savedAt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
function savedAtLabel(value: string): string {
  return savedAt.format(new Date(value));
}

const destructiveActions = new Set(["delete", "archive", "cancel_pending", "suppress", "disable"]);

type CommandResult = { retried?: number; rejected?: number };

export function OperationActions({
  detail,
  onComplete,
  onPendingChange,
}: {
  detail: AdminOperationDetail;
  onComplete: (message: string) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const [action, setAction] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [destination, setDestination] = useState(String(detail.attributes.destination ?? ""));
  const versions = detail.versions ?? [];
  const [versionNumber, setVersionNumber] = useState(versions[0]?.number ?? 0);

  useLayoutEffect(() => {
    onPendingChange?.(action !== null);
    return () => onPendingChange?.(false);
  }, [action, onPendingChange]);

  // "update" has no operator form here; editing happens in the workspace itself.
  const actions = detail.allowedActions.filter((item) => item !== "update");

  async function execute(reason: string) {
    if (!action || busy) return;
    setBusy(true);
    setError(null);
    try {
      const input = action === "update_destination"
        ? { destination }
        : action === "restore_version" ? { versionNumber } : {};
      const url = `/api/admin/operations/${detail.kind}/${detail.id}`;
      const command = { method: "PATCH" as const, body: { action, version: detail.version, input }, reason, fallback: "operation_failed" };
      let data: CommandResult | undefined;
      if (action === "export_one") {
        // The export answers with the CSV file itself, not JSON, like the
        // workspace and audit exports.
        const response = await adminCommandResponse(url, command);
        downloadAdminFile(await response.blob(), `linkar-contact-${detail.id}.csv`);
      } else {
        data = await adminCommand<CommandResult>(url, command);
      }
      setAction(null);
      onComplete(action === "retry_failed"
        ? `${data?.retried ?? 0} sends queued again; ${data?.rejected ?? 0} could not be retried yet.`
        : `Done: ${actionLabel(action)}.`);
    } catch (cause) {
      setError(adminErrorMessage(cause, action === "export_one" ? "Export unavailable" : "Operation failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h3>What you can do</h3>
      {actions.length === 0 ? <p className="admin-hint">Nothing can be changed on this record right now.</p> : null}
      <div className="admin-actions">
        {actions.map((item) => (
          <button className="button button-secondary button-small" type="button" disabled={busy} onClick={() => { setAction(item); setError(null); }} key={item}>
            {actionLabel(item)}
          </button>
        ))}
      </div>
      <Presence>{action ? (
        <ReasonDialog
          title={`${actionLabel(action)}: ${detail.title}`}
          warning={warning[action]}
          error={error}
          busy={busy}
          danger={destructiveActions.has(action)}
          onCancel={() => { setAction(null); setError(null); }}
          onConfirm={execute}
        >
          {action === "update_destination" ? (
            <label className="field">
              <span>New link address</span>
              <input required type="url" maxLength={2048} value={destination} onChange={(event) => setDestination(event.target.value)} />
            </label>
          ) : null}
          {action === "restore_version" ? (
            <label className="field">
              <span>Version to restore</span>
              <select value={versionNumber} onChange={(event) => setVersionNumber(Number(event.target.value))}>
                {versions.map((item) => <option key={item.number} value={item.number}>{`${savedAtLabel(item.savedAt)} · ${versionState[item.status] ?? item.status} · ${item.name}`}</option>)}
              </select>
            </label>
          ) : null}
        </ReasonDialog>
      ) : null}</Presence>
    </div>
  );
}
