"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Building2, Check, Rows3 } from "lucide-react";
import { notifyWorkspaceChanged, type WorkspaceBootstrap } from "@/src/lib/client/workspace-data";
import { clearOnboardingTabFlags } from "@/src/lib/onboarding/redirect";
import { WORKSPACE_RECENT_KEY } from "./command-palette-items";
import { MenuDivider, menuItemProps } from "./top-bar";
import { useFocusTrap } from "./use-focus-trap";

type Workspaces = NonNullable<WorkspaceBootstrap["workspaces"]>;

export function workspaceName(workspaces: Workspaces, id: string | null | undefined): string | null {
  return workspaces.find((workspace) => workspace.id === id)?.name ?? null;
}

/** What this browser keeps for one workspace must not follow into the next. */
export function forgetThisWorkspace(): void {
  clearOnboardingTabFlags();
  try {
    window.localStorage.removeItem(WORKSPACE_RECENT_KEY);
  } catch {
    // Storage is off, so nothing was kept.
  }
}

/** The account menu's list of workspaces, for people who are in more than one. */
export function WorkspaceMenuRows({ currentId, workspaces, onClose }: { currentId: string; workspaces: Workspaces; onClose: () => void }) {
  if (workspaces.length < 2) return null;
  return (
    <>
      {workspaces.filter(({ open }) => open).map(({ id, name }) => {
        const current = id === currentId;
        const Icon = current ? Check : Building2;
        return (
          // A plain form: the next page loads afresh, so nothing of the last
          // workspace stays on screen or in memory.
          <form key={id} action="/api/workspace/choice" method="post" onSubmit={() => forgetThisWorkspace()}>
            <input type="hidden" name="workspaceId" value={id} />
            <button
              className="menu-item"
              {...menuItemProps}
              type={current ? "button" : "submit"}
              role="menuitemradio"
              aria-checked={current}
              onClick={current ? onClose : undefined}
            >
              <Icon size={16} strokeWidth={1.9} aria-hidden />
              <span className="menu-item-label" title={name}>{name}</span>
            </button>
          </form>
        );
      })}
      <a className="menu-item" href="/workspaces" {...menuItemProps}>
        <Rows3 size={16} strokeWidth={1.9} aria-hidden />
        <span className="menu-item-label">All workspaces</span>
      </a>
      <MenuDivider />
    </>
  );
}

/** localStorage: the workspace (its id) this browser opened last, so its other tabs notice. */
export const OPEN_WORKSPACE_KEY = "linkar-open-workspace";

function readOpenWorkspace(): string | null {
  try {
    return window.localStorage.getItem(OPEN_WORKSPACE_KEY);
  } catch {
    return null;
  }
}

function rememberOpenWorkspace(id: string): void {
  try {
    window.localStorage.setItem(OPEN_WORKSPACE_KEY, id);
  } catch {
    // Storage is off: this tab still notices through its own bootstrap.
  }
}

/**
 * A browser has one workspace open at a time (a cookie). A tab that still
 * shows another one stops until the person says which they want: what they
 * saved there would land in the workspace opened since.
 */
export function WorkspaceTabGuard({ currentId, workspaces }: { currentId: string; workspaces: Workspaces }) {
  // What this tab's screens were loaded for: the first answer's workspace.
  const [shownId, setShownId] = useState("");
  const [openedId, setOpenedId] = useState<string | null>(null);
  if (currentId && !shownId) setShownId(currentId);

  useEffect(() => {
    if (!currentId) return;
    rememberOpenWorkspace(currentId);
    const check = () => setOpenedId(readOpenWorkspace());
    const onStorage = (event: StorageEvent) => {
      if (event.key === OPEN_WORKSPACE_KEY) check();
    };
    // Focus and pageshow: a tab that slept, or came back with the Back button.
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    };
  }, [currentId]);

  if (!shownId) return null;
  const elsewhere = currentId !== shownId ? currentId : openedId && openedId !== shownId ? openedId : null;
  if (!elsewhere) return null;
  return (
    <OtherWorkspaceOpen
      shown={{ id: shownId, name: workspaceName(workspaces, shownId) }}
      openedName={workspaceName(workspaces, elsewhere)}
      onKept={() => {
        rememberOpenWorkspace(shownId);
        setOpenedId(shownId);
        if (currentId !== shownId) notifyWorkspaceChanged();
      }}
    />
  );
}

function OtherWorkspaceOpen({ shown, openedName, onKept }: { shown: { id: string; name: string | null }; openedName: string | null; onKept: () => void }) {
  const titleId = useId();
  const textId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useFocusTrap(panelRef);

  async function keep() {
    setBusy(true);
    setFailed(false);
    const kept = await fetch("/api/workspace/choice", {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({ workspaceId: shown.id }),
    }).then((response) => response.ok, () => false);
    setBusy(false);
    if (kept) onKept();
    else setFailed(true);
  }

  return createPortal(
    <div className="modal-scrim workspace-notice-scrim">
      <div ref={panelRef} tabIndex={-1} className="modal-panel workspace-notice" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={textId}>
        <h2 id={titleId}>You opened another workspace</h2>
        <p id={textId}>
          This tab still shows {shown.name ?? "the one from before"}, but {openedName ?? "another workspace"} is open now. Choose one to go on, so your changes end up in the right place.
        </p>
        {failed ? <p className="form-error" role="alert">We could not go back to {shown.name ?? "it"}. You may no longer have access, or be signed in with another account.</p> : null}
        <div className="button-row">
          <button className="button button-secondary" type="button" disabled={busy} onClick={() => void keep()}>
            {busy ? "Going back..." : `Go back to ${shown.name ?? "this one"}`}
          </button>
          {/* A full load: nothing of this workspace stays in memory. */}
          <a className="button button-primary" href="/dashboard" onClick={() => forgetThisWorkspace()}>Open {openedName ?? "the other one"}</a>
        </div>
      </div>
    </div>,
    document.body,
  );
}
