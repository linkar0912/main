"use client";

import { Presence } from "@/src/components/ui/use-presence";
import { useLayoutEffect, useState } from "react";

import type { AdminOperationDetail } from "@/src/lib/admin/operations/types";
import { AdminDialog } from "../shared/admin-dialog";
import { adminCommand, adminCommandResponse, adminErrorMessage, downloadAdminFile } from "../shared/admin-request";
import { ReasonDialog } from "../shared/reason-dialog";
import { actionLabel } from "./labels";

const warning: Record<string, string> = {
  archive: "This takes it out of use without deleting its history.",
  restore_version: "This brings back everything as it was then, also whether it was on. What is there now is saved as a new version first.",
  delete: "This only works when nothing else depends on it.",
  retry: "Retry is blocked if Meta already confirmed this message.",
  reprocess: "Only what certainly never reached the person is sent again. An event can be replayed 3 times.",
  release_stale_claim: "This send stopped without a result from Meta. Releasing it marks the outcome unknown so it is never sent twice.",
  cancel_pending: "Only messages that have not been sent yet are cancelled.",
};

const versionState: Record<string, string> = { ACTIVE: "On", PAUSED: "Off", DRAFT: "Draft" };
const savedAt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
function savedAtLabel(value: string): string {
  return savedAt.format(new Date(value));
}

const destructiveActions = new Set(["delete", "archive", "cancel_pending", "suppress", "disable"]);

type CommandResult = { retried?: number; rejected?: number; message?: string };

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

  // What the action would do to this very record. A refused one may name another to use instead.
  const effect = action ? detail.effects?.[action] : undefined;
  const command = effect?.refused ? effect.instead ?? null : action;
  const close = () => { setAction(null); setError(null); };

  // "update" has no operator form here; editing happens in the workspace itself.
  const actions = detail.allowedActions.filter((item) => item !== "update");

  async function execute(reason: string) {
    if (!command || busy) return;
    setBusy(true);
    setError(null);
    try {
      const input = command === "update_destination"
        ? { destination }
        : command === "restore_version" ? { versionNumber } : {};
      const url = `/api/admin/operations/${detail.kind}/${detail.id}`;
      const request = { method: "PATCH" as const, body: { action: command, version: detail.version, input }, reason, fallback: "operation_failed" };
      let data: CommandResult | undefined;
      if (command === "export_one") {
        // The export answers with the CSV file itself, not JSON, like the
        // workspace and audit exports.
        const response = await adminCommandResponse(url, request);
        downloadAdminFile(await response.blob(), `linkar-contact-${detail.id}.csv`);
      } else {
        data = await adminCommand<CommandResult>(url, request);
      }
      setAction(null);
      onComplete(data?.message ?? (command === "retry_failed"
        ? `${data?.retried ?? 0} sends queued again; ${data?.rejected ?? 0} could not be retried yet.`
        : `Done: ${actionLabel(command)}.`));
    } catch (cause) {
      setError(adminErrorMessage(cause, command === "export_one" ? "Export unavailable" : "Operation failed"));
    } finally {
      setBusy(false);
    }
  }

  const effectLines = effect?.lines.map((line) => <p className="admin-dialog-intro" key={line}>{line}</p>);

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
      <Presence>{action && !command ? (
        <AdminDialog title={`${actionLabel(action)}: ${detail.title}`} onClose={close} footer={<button className="button button-primary" type="button" onClick={close}>Close</button>}>
          {effectLines}
        </AdminDialog>
      ) : action && command ? (
        <ReasonDialog
          title={`${actionLabel(action)}: ${detail.title}`}
          warning={effect?.refused ? undefined : warning[action]}
          error={error}
          busy={busy}
          danger={destructiveActions.has(command)}
          confirmLabel={effect?.refused ? actionLabel(command) : undefined}
          onCancel={close}
          onConfirm={execute}
        >
          {effectLines}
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
