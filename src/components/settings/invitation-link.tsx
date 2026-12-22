"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

export type SharedInvitation = {
  email: string;
  link: string;
  /** Whether Linkar's own email with this link went out. */
  emailed: boolean;
  /** They had an earlier link, which this one replaces. */
  replaced: boolean;
};

/** An invitation's link, for the inviter to pass on. Linkar keeps no copy, so this is the one time it can be shown. */
export function InvitationLink({ invitation: { email, link, emailed, replaced } }: { invitation: SharedInvitation }) {
  const [state, setState] = useState<"idle" | "copied" | "blocked">("idle");
  const inputRef = useRef<HTMLInputElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);

  // Brings it into view, wherever on the page it was asked for.
  useEffect(() => copyRef.current?.focus(), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setState("copied");
    } catch {
      setState("blocked");
      inputRef.current?.select();
    }
  }

  return (
    <div className="prefs-card prefs-invite-link" role="group" aria-label={`Invitation link for ${email}`}>
      <p>
        <strong>Share this link with {email}.</strong>{" "}
        {emailed ? "We emailed it to them too." : "We did not email it, so send it to them yourself."}{" "}
        It works for 7 days, and only for that address.{replaced ? " Their earlier link no longer works." : ""}
      </p>
      <div className="prefs-invite-link-row">
        <input ref={inputRef} aria-label="Invitation link" readOnly value={link} onFocus={(event) => event.target.select()} />
        <button ref={copyRef} className="button button-secondary" type="button" onClick={() => void copy()}>
          {state === "copied" ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
          {state === "copied" ? "Copied" : "Copy link"}
        </button>
      </div>
      <p className="prefs-invite-link-state" role="status">{state === "copied" ? <span className="sr-only">Link copied.</span> : state === "blocked" ? "Your browser did not let us copy it. Copy the selected link yourself." : ""}</p>
    </div>
  );
}
