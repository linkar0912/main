"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { AlertCircle, Check } from "lucide-react";
import { InlineConfirm } from "@/src/components/inline-confirm";
import { Skeleton } from "@/src/components/skeleton";
import { forgetThisWorkspace, workspaceName } from "@/src/components/workspace-switcher";
import { WORKSPACE_NAME_MAX } from "@/src/lib/auth/membership";
import { getWorkspaceBootstrap, notifyWorkspaceChanged } from "@/src/lib/client/workspace-data";
import { PrefsGroupHead, PrefsRow, PrefsSectionHead } from "./prefs";

type Workspace = { name: string; role: string };

/** Settings > General: what the workspace is called, and leaving it. */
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
      <PrefsSectionHead id="general-title" title="General" description="What this workspace is called, and leaving it." back={back} />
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
              ? <WorkspaceName name={workspace.name} />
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
        </>
      )}
    </section>
  );
}

function WorkspaceName({ name }: { name: string }) {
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
