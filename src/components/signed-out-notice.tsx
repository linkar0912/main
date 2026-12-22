"use client";

import { useEffect } from "react";
import { LogIn } from "lucide-react";
import { signInHref } from "@/src/lib/client/session";
import { notifyWorkspaceChanged } from "@/src/lib/client/workspace-data";
import { presenceProps, usePresenceState } from "./ui/use-presence";
import { useHasUnsavedChanges } from "./unsaved-changes";

/**
 * Shown on every screen once the session has ended. With something unsaved,
 * signing in opens in a new tab, and this one carries on afterwards.
 */
export function SignedOutNotice() {
  const unsaved = useHasUnsavedChanges();
  const presence = usePresenceState();

  // Signed in again elsewhere: look as soon as this tab is back in front.
  useEffect(() => {
    const check = () => {
      if (!document.hidden) notifyWorkspaceChanged();
    };
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, []);

  return (
    <div className="action-notice signed-out-notice" role="alert" {...presenceProps(presence)}>
      <LogIn size={19} aria-hidden="true" />
      <p>
        You’ve been signed out. {unsaved ? "Your changes are still here: sign in, then come back to this tab and save." : "Sign in again to carry on."}
      </p>
      <a
        href={signInHref()}
        {...(unsaved ? { target: "_blank", rel: "noopener" } : {})}
        // The page may have changed its address since this was drawn.
        onClick={(event) => { event.currentTarget.href = signInHref(); }}
      >
        Sign in
      </a>
    </div>
  );
}
