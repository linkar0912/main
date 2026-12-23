"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { AlertCircle, Check } from "lucide-react";
import { InlineConfirm } from "@/src/components/inline-confirm";
import { Skeleton } from "@/src/components/skeleton";
import { forgetThisWorkspace, workspaceName } from "@/src/components/workspace-switcher";
import { CLOSED_WORKSPACE_DAYS, DEFAULT_WORKSPACE_NAME, WORKSPACE_NAME_MAX, isWorkspaceLabel } from "@/src/lib/auth/membership";
import { messageFor } from "@/src/lib/auth/page-params";
import { getWorkspaceBootstrap, notifyWorkspaceChanged } from "@/src/lib/client/workspace-data";
import { PrefsGroupHead, PrefsRow, PrefsSectionHead } from "./prefs";

type Workspace = { name: string; role: string };

/** Settings > General: what the workspace is called, and leaving or closing it. */
export function GeneralSettings({ back, openPage = (path) => window.location.assign(path) }: {
  back: ReactNode;
  /** A full load, so nothing of this workspace stays in memory. */
  openPage?: (path: string) => void;
}) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    getWorkspaceBootstrap().then(
      (data) => {
        if (active) setWorkspace({ name: workspaceName(data.workspaces ?? [], data.workspaceId) ?? "", role: data.role });
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => { active = false; };
  }, [attempt]);

  return (
    <section className="prefs-section" aria-labelledby="general-title">
      <PrefsSectionHead id="general-title" title="General" description="What this workspace is called, and leaving or closing it." back={back} />
      {failed ? (
        <div className="notice-banner notice-warning settings-load-error" role="alert">
          <AlertCircle size={17} />
          <p>Could not load this workspace. Check your connection and try again.</p>
          <button className="button button-secondary button-small" type="button" onClick={() => { setFailed(false); setAttempt((count) => count + 1); }}>Retry</button>
        </div>
      ) : !workspace ? (
        <div className="prefs-group">
          <div className="prefs-card" aria-busy="true" aria-label="Loading workspace"><div className="prefs-row"><Skeleton className="skeleton-word skeleton-row-title" /></div></div>
        </div>
      ) : (
        <>
          <section className="prefs-group" aria-labelledby="workspace-name-title">
            <PrefsGroupHead id="workspace-name-title" title="Name" description="Your team sees it in the account menu, and people you invite see it before they join." />
            {workspace.role === "OWNER" || workspace.role === "ADMIN"
              ? <WorkspaceName name={workspace.name} onSaved={(name) => setWorkspace({ ...workspace, name })} />
              : <div className="prefs-card"><PrefsRow label={workspace.name || "Linkar workspace"} helper="Owners and admins can change the name." /></div>}
          </section>
          <section className="prefs-group" aria-labelledby="leave-title">
            <PrefsGroupHead id="leave-title" title="Leave" />
            <div className="prefs-card">
              {workspace.role === "OWNER" ? (
                <PrefsRow label="You own this workspace" helper="To leave it, first make someone else the owner: choose Owner as their role in Team.">
                  <Link className="button button-secondary button-small" href="/settings?section=team">Open Team</Link>
                </PrefsRow>
              ) : <LeaveWorkspace name={workspace.name} onLeft={() => openPage("/dashboard")} />}
            </div>
          </section>
          {workspace.role === "OWNER" ? (
            <section className="prefs-group" aria-labelledby="close-title">
              <PrefsGroupHead id="close-title" title="Close" />
              <div className="prefs-card">
                <CloseWorkspace name={workspace.name || DEFAULT_WORKSPACE_NAME} onClosed={() => openPage("/workspaces")} />
              </div>
            </section>
          ) : null}
        </>
      )}
    </section>
  );
}

function WorkspaceName({ name, onSaved }: { name: string; onSaved: (name: string) => void }) {
  const [draft, setDraft] = useState(name);
  const [saved, setSaved] = useState(name);
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  const next = draft.trim();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (state === "saving" || !next || next === saved) return;
    setState("saving");
    setError("");
    const response = await fetch("/api/workspace/name", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: next }),
    }).catch(() => null);
    if (response?.ok) {
      setSaved(next);
      setDraft(next);
      setState("saved");
      onSaved(next);
      // The sidebar and the account menu show it.
      notifyWorkspaceChanged();
      return;
    }
    setState("idle");
    setError(response?.status === 403
      ? "Only the owner and admins can change the name."
      : response?.status === 400 ? "Use a name with letters or numbers, up to 80 characters." : "Could not save the name. Try again in a moment.");
  }

  return (
    <>
      <form className="prefs-card prefs-invite" onSubmit={(event) => void save(event)}>
        <label className="field prefs-invite-email">
          <span>Workspace name</span>
          <input value={draft} maxLength={WORKSPACE_NAME_MAX} autoComplete="organization" required onChange={(event) => { setDraft(event.target.value); setState("idle"); }} />
        </label>
        <button className="button button-primary" type="submit" disabled={state === "saving" || !next || next === saved}>{state === "saving" ? "Saving…" : "Save name"}</button>
        {state === "saved" ? <span className="prefs-role-saved" role="status"><Check size={14} aria-hidden="true" /> Saved</span> : null}
      </form>
      {error ? <p className="form-error prefs-notice" role="alert">{error}</p> : null}
    </>
  );
}

function LeaveWorkspace({ name, onLeft }: { name: string; onLeft: () => void }) {
  const [step, setStep] = useState<"idle" | "confirm" | "leaving">("idle");
  const [error, setError] = useState("");

  async function leave() {
    setStep("leaving");
    setError("");
    const response = await fetch("/api/team/members/me", { method: "DELETE" }).catch(() => null);
    if (response?.ok) {
      forgetThisWorkspace();
      onLeft();
      return;
    }
    setStep("idle");
    const payload = await response?.json().catch(() => null) as { error?: string } | null;
    setError(payload?.error === "owner_cannot_leave"
      ? "You own this workspace now. Reload to see what that changes."
      : "Could not leave the workspace. Try again in a moment.");
  }

  return (
    <div className="prefs-row">
      <div className="prefs-row-copy">
        <strong>Leave this workspace</strong>
        <small>What you built here stays with the team.</small>
      </div>
      <div className="prefs-row-control">
        <button className="button button-secondary button-small" type="button" disabled={step === "leaving"} aria-expanded={step !== "idle"} onClick={() => setStep("confirm")}>Leave workspace</button>
      </div>
      {step !== "idle" ? (
        <InlineConfirm
          label="Confirm leaving the workspace"
          message={<>Leave <strong>{name || "this workspace"}</strong>? You lose access right away, and only an owner or admin can invite you back.</>}
          confirmLabel="Leave"
          busyLabel="Leaving…"
          busy={step === "leaving"}
          onConfirm={() => void leave()}
          onCancel={() => setStep("idle")}
        />
      ) : null}
      {error ? <p className="form-error prefs-notice" role="alert">{error}</p> : null}
    </div>
  );
}

const CLOSE_ERRORS: Record<string, string> = {
  payment_processing: "Your last payment is still being confirmed, so the workspace is still open. Try again in a few minutes. With a bank mandate this can take a day or two.",
  renewal_unavailable: "We could not stop your plan from renewing just now, so the workspace is still open. Try again in a few minutes.",
  renewal_refused: "We could not stop your plan from renewing, so the workspace is still open. Cancel the plan under Billing, or write to support.",
  forbidden: "Only the owner can close this workspace. Reload to see who that is now.",
};

function CloseWorkspace({ name, onClosed }: { name: string; onClosed: () => void }) {
  const [step, setStep] = useState<"idle" | "confirm" | "closing">("idle");
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const wrongName = `Type the name exactly: ${name}`;

  async function close(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step !== "confirm") return;
    if (!isWorkspaceLabel(typed, name)) {
      setError(wrongName);
      return;
    }
    setStep("closing");
    setError("");
    const response = await fetch("/api/workspace/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: typed }),
    }).catch(() => null);
    if (response?.ok) {
      forgetThisWorkspace();
      onClosed();
      return;
    }
    setStep("confirm");
    const code = (await response?.json().catch(() => null) as { error?: string } | null)?.error ?? "";
    setError(code === "name_mismatch" ? wrongName : messageFor(CLOSE_ERRORS, code) || "Could not close the workspace. Try again in a moment.");
  }

  return (
    <form className="prefs-row" onSubmit={(event) => void close(event)}>
      <div className="prefs-row-copy">
        <strong>Close this workspace</strong>
        <small>Ends it for everyone. You can undo that for {CLOSED_WORKSPACE_DAYS} days, then everything in it is deleted.</small>
      </div>
      <div className="prefs-row-control">
        <button className="button button-secondary button-small" type="button" disabled={step === "closing"} aria-expanded={step !== "idle"} onClick={() => setStep("confirm")}>Close workspace</button>
      </div>
      {step !== "idle" ? (
        <InlineConfirm
          label="Confirm closing the workspace"
          message={(
            <>
              Everyone in the team loses access right away, the automations and tracked links stop working, and the connected accounts are
              disconnected. A paid plan no longer renews, and the time left on it is not refunded. After {CLOSED_WORKSPACE_DAYS} days the
              automations, contacts, conversations and reports are deleted for good. Until then you can reopen the workspace.
              <label className="field field-spaced">
                <span>Type {name} to confirm</span>
                <input value={typed} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => { setTyped(event.target.value); setError(""); }} />
              </label>
            </>
          )}
          confirmLabel="Close for everyone"
          confirmType="submit"
          busyLabel="Closing…"
          busy={step === "closing"}
          onCancel={() => { setStep("idle"); setTyped(""); setError(""); }}
        />
      ) : null}
      {error ? <p className="form-error prefs-notice" role="alert">{error}</p> : null}
    </form>
  );
}
