"use client";

import { useState } from "react";
import { InlineConfirm } from "./inline-confirm";
import type { MediaInfo } from "./top-posts";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import type { AutomationRecord } from "@/src/lib/repository";

/**
 * "My next post" on the Overview: still waiting, or the post it is attached
 * to. Editing and pausing keep it there, so moving on to a newer post is a
 * button of its own.
 */
export function NextPostBeat({ automation, post, onChanged }: {
  automation: AutomationRecord;
  /** Caption and link of the attached post, when Instagram still lists it. */
  post?: MediaInfo;
  onChanged: (automation: AutomationRecord) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!automation.boundMediaId) {
    return (
      <p>{automation.status === "ACTIVE"
        ? "Linkar watches the next post you publish. It’s waiting for that post now."
        : "Linkar watches the next post you publish after you turn it on."}</p>
    );
  }

  async function waitAgain() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/automations/${encodeURIComponent(automation.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ waitForNextPost: true }),
      });
      const payload = (await response.json().catch(() => ({}))) as { data?: AutomationRecord; error?: string };
      if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "That didn’t work. Try again."));
      setAsking(false);
      onChanged(payload.data);
    } catch (caught) {
      setError(requestErrorMessage(caught, "That didn’t work. Try again."));
    } finally {
      setBusy(false);
    }
  }

  const caption = post?.caption?.trim();
  const name = caption ? `“${caption.length > 60 ? `${caption.slice(0, 60).trimEnd()}…` : caption}”` : "that post";
  return (
    <>
      <p>
        Linkar watches the post you published after turning it on:{" "}
        {post?.permalink ? <a className="text-link" href={post.permalink} target="_blank" rel="noreferrer">{name}</a> : name}. Editing or pausing keeps it there.
      </p>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {asking ? (
        <InlineConfirm
          label="Confirm waiting for the next post"
          message="Stop replying on this post and wait for the next one you publish?"
          confirmLabel="Wait for my next post"
          busyLabel="Saving…"
          busy={busy}
          tone="primary"
          onConfirm={() => void waitAgain()}
          onCancel={() => setAsking(false)}
        />
      ) : (
        <button className="button button-secondary button-small" type="button" onClick={() => setAsking(true)}>Wait for my next post</button>
      )}
    </>
  );
}
