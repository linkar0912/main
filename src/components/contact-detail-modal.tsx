"use client";

import { Collapse } from "@/src/components/ui/collapse";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, X } from "lucide-react";
import { InlineContentSkeleton } from "./skeleton";
import { SocialAvatar } from "./social-avatar";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { timeLimit } from "@/src/lib/client/time-limit";
import type { ContactPause } from "@/src/lib/automation/contact-pause";
import { useBackToClose, useNarrowScreen } from "@/src/lib/client/back-to-close";
import { contactEdits, parseTags, sameEntry, withEntry, type ContactField } from "@/src/lib/client/contact-edits";
import { useTeam } from "@/src/lib/client/team-members";
import { PauseNote } from "./inbox/pause-note";
import { RelativeTime } from "./ui/relative-time";
import { presenceProps, usePresenceState } from "./ui/use-presence";

type LeadStatus = "NEW" | "ENGAGED" | "QUALIFIED" | "CUSTOMER";

type ContactDetail = {
  id: string;
  instagramUsername?: string;
  email?: string;
  state: string;
  tags: string[];
  score: number;
  leadStatus: LeadStatus;
  assigneeUserId?: string;
  notes?: string;
  /** What they answered to an automation's questions. */
  answers?: { question: string; answer: string; at?: string }[];
  sourceAutomationId?: string;
  suppressedAt?: string;
  lastSeenAt: string;
  createdAt: string;
  /** True while automated messages are paused for this person; `pause` says why. */
  automationsPaused?: boolean;
  pause?: ContactPause;
};

const MAX_NOTES_LENGTH = 4_000;

/** The fields "Save profile" saves together, and the ones a handoff saves. */
const PROFILE_FIELDS = ["leadStatus", "assigneeUserId", "notes"] as const;
const HANDOFF_FIELDS = ["assigneeUserId", "notes"] as const;
type ProfileField = (typeof PROFILE_FIELDS)[number];

function fieldsOf(contact: ContactDetail): Record<ContactField, string> {
  return {
    leadStatus: contact.leadStatus,
    assigneeUserId: contact.assigneeUserId ?? "",
    notes: contact.notes ?? "",
    tags: contact.tags.join(", "),
    handoffReason: "",
  };
}

/** Fields the Contacts table mirrors after an edit in the drawer. */
export type ContactUpdate = Partial<Pick<ContactDetail, "leadStatus" | "assigneeUserId" | "tags" | "score" | "pause">>;

const LEAD_STATUS_LABELS: Record<LeadStatus, string> = {
  NEW: "New",
  ENGAGED: "Engaged",
  QUALIFIED: "Qualified",
  CUSTOMER: "Customer",
};

const LEAD_STATUS_ORDER: LeadStatus[] = ["NEW", "ENGAGED", "QUALIFIED", "CUSTOMER"];

type TimelineEntry = {
  id: string;
  kind: string;
  at: string;
  label: string;
  detail?: string;
};

// Campaign participant states arrive raw (e.g. "OPENING_SENT").
const PARTICIPANT_STATE_LABELS: Record<string, string> = {
  COMMENT_MATCHED: "Comment matched",
  OPENING_SENT: "Opening DM sent",
  OPTED_IN: "Opted in",
  FOLLOW_REQUIRED: "Asked to follow",
  FOLLOW_VERIFIED: "Follow verified",
  LINK_SENT: "Link delivered",
  FAILED: "Delivery failed",
  EXPIRED: "Expired before finishing",
};

function timelineDetail(detail: string): string {
  if (PARTICIPANT_STATE_LABELS[detail]) return PARTICIPANT_STATE_LABELS[detail];
  if (/^[A-Z_]+$/.test(detail)) return detail.charAt(0) + detail.slice(1).toLowerCase().replaceAll("_", " ");
  return detail;
}

/**
 * Contact 360: profile chips, engagement score, editable manual tags, and the
 * interaction timeline. Automatic labels ("email_captured", "opted_out",
 * "clicked") are set by the engine and cannot be removed here.
 */
/** What the Contacts table already knows, so the drawer paints instantly. */
export type ContactPreview = Pick<ContactDetail, "id" | "instagramUsername" | "email" | "tags" | "score" | "leadStatus" | "assigneeUserId" | "lastSeenAt" | "createdAt" | "suppressedAt" | "state">;

type ContactDetailModalProps = {
  contactId: string;
  initial?: ContactPreview;
  onClose: () => void;
  /** Lets the Contacts table reflect stage, owner and tag edits without a refetch. */
  onUpdated?: (update: ContactUpdate) => void;
};

/** One window per person: what was loaded or typed for one can never show, or be saved, under another. */
export function ContactDetailModal(props: ContactDetailModalProps) {
  return <ContactDetailWindow key={props.contactId} {...props} />;
}

function ContactDetailWindow({ contactId, initial, onClose, onUpdated }: ContactDetailModalProps) {
  const [contact, setContact] = useState<ContactDetail | null>(initial ?? null);
  const presence = usePresenceState();
  useBackToClose(useNarrowScreen() && presence === "open", onClose);
  // Notes, timeline and the pause only exist in the full record; saving waits
  // for it so nothing is decided on values that had not loaded yet.
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [error, setError] = useState("");
  // The full record failed to load. Kept apart from `error` (a failed save)
  // so the panel can offer Retry instead of a skeleton that never resolves.
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState<"" | "profile" | "tags" | "handoff" | "resume">("");
  const [notice, setNotice] = useState("");
  const { members, loaded: membersLoaded } = useTeam();
  // Only what this person changed, on top of the saved record: a record that
  // arrives later, or a teammate's save, never overwrites what they picked.
  const edits = contactEdits.use(contactId);
  /** What a teammate saved meanwhile in fields this person is changing too. */
  const [theirs, setTheirs] = useState<Partial<Record<ProfileField, string>>>({});
  const [showHandoffForm, setShowHandoffForm] = useState(false);
  const [handoffPause, setHandoffPause] = useState(true);
  const saved = contact ? fieldsOf(contact) : null;
  const shown = (field: ContactField) => edits[field]?.value ?? saved?.[field] ?? "";
  const isChanged = (field: ContactField) => Boolean(saved && edits[field] && !sameEntry(field, edits[field].value, saved[field]));
  const profileDirty = PROFILE_FIELDS.some(isChanged);
  const contactLabel = contact?.instagramUsername
    ? `@${contact.instagramUsername.replace(/^@+/, "")}`
    : contact?.email ?? "Instagram contact";

  function edit(field: ContactField, value: string) {
    if (!saved) return;
    contactEdits.change(contactId, (current) =>
      withEntry(current, field, value === saved[field] ? undefined : { value, base: current[field]?.base ?? saved[field] }));
  }

  /**
   * Shows a newer record. A field this person is changing keeps their entry;
   * if somebody else changed it meanwhile, the window says what it holds now.
   * Returns whether there is any such field.
   */
  function showRecord(next: ContactDetail): boolean {
    const now = fieldsOf(next);
    const changed: typeof theirs = {};
    contactEdits.change(contactId, (current) => PROFILE_FIELDS.reduce((kept, field) => {
      const mine = kept[field];
      if (!mine || mine.base === now[field]) return kept;
      if (sameEntry(field, mine.value, now[field])) return withEntry(kept, field, undefined);
      changed[field] = now[field];
      return withEntry(kept, field, { value: mine.value, base: now[field] });
    }, current));
    setContact(next);
    setTheirs((current) => ({ ...current, ...changed }));
    return Object.keys(changed).length > 0;
  }

  /** What this person changed as a request, with what those fields held when they began. */
  function changesIn(among: readonly ProfileField[]) {
    const mine = contactEdits.get(contactId);
    const fields = among.filter(isChanged);
    return {
      body: {
        ...Object.fromEntries(fields.map((field) => [field, mine[field]!.value.trim() || null])),
        base: Object.fromEntries(fields.map((field) => [field, mine[field]!.base])),
      },
      /** Once saved: forgets those changes, except what was typed since. */
      saved(next: ContactDetail) {
        const now = fieldsOf(next);
        contactEdits.change(contactId, (current) => fields.reduce((kept, field) => withEntry(kept, field, !kept[field] || kept[field].value === mine[field]!.value
          ? undefined
          : { value: kept[field].value, base: now[field] }), current));
        setTheirs((current) => fields.reduce((left, field) => ({ ...left, [field]: undefined }), current));
        showRecord(next);
      },
    };
  }

  function takeTheirs() {
    contactEdits.change(contactId, (current) => PROFILE_FIELDS.reduce((kept, field) => (theirs[field] === undefined ? kept : withEntry(kept, field, undefined)), current));
    setTheirs({});
  }

  const bothNotes = theirs.notes?.trim() && shown("notes").trim() ? `${theirs.notes.trim()}\n${shown("notes").trim()}` : "";

  function keepBothNotes() {
    edit("notes", bothNotes);
    setTheirs((current) => ({ ...current, notes: undefined }));
  }

  const showLoaded = useEffectEvent((next: ContactDetail) => {
    // Keep the table's handle when the drawer skipped the lookup.
    showRecord({ ...next, instagramUsername: next.instagramUsername ?? initial?.instagramUsername });
  });

  useEffect(() => {
    let active = true;
    fetch(`/api/contacts/${contactId}${initial?.instagramUsername ? "?profile=0" : ""}`, { signal: timeLimit() })
      .then(async (response) => {
        const payload = (await response.json().catch(() => ({}))) as {
          data?: { contact: ContactDetail; timeline: TimelineEntry[] };
          error?: string;
        };
        if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not load this contact"));
        if (!active) return;
        showLoaded(payload.data.contact);
        setDetailLoaded(true);
        setTimeline(payload.data.timeline);
        setLoadError("");
      })
      .catch((caught: unknown) => {
        if (active) setLoadError(requestErrorMessage(caught, "Could not load this contact"));
      });
    return () => {
      active = false;
    };
    // `initial` is a first-paint hint for this contactId, not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contactId, loadAttempt]);

  function retryLoad() {
    setLoadError("");
    setLoadAttempt((attempt) => attempt + 1);
  }

  // Long enough to read: a handoff has more to say than "Tags saved".
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), Math.max(2_500, notice.length * 70));
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Focus moves into the panel when it opens and back to whatever opened it
  // when it closes. On phones the panel covers the page, so the page behind
  // stops scrolling while it is open.
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    const covers = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 600px)").matches;
    const previousOverflow = document.body.style.overflow;
    if (covers) document.body.style.overflow = "hidden";
    return () => {
      if (covers) document.body.style.overflow = previousOverflow;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function saveTags() {
    const mine = edits.tags;
    if (!contact || !mine) return;
    setSaving("tags");
    setError("");
    try {
      const response = await fetch(`/api/contacts/${contact.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        // With the tags as they were, so one a teammate added meanwhile stays.
        body: JSON.stringify({ tags: parseTags(mine.value), base: { tags: parseTags(mine.base) } }),
      });
      const payload = (await response.json().catch(() => ({}))) as { data?: ContactDetail; error?: string };
      if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not save tags"));
      const tags = payload.data.tags;
      setContact((current) => (current ? { ...current, tags } : current));
      contactEdits.change(contactId, (current) => withEntry(current, "tags", !current.tags || current.tags.value === mine.value
        ? undefined
        : { value: current.tags.value, base: tags.join(", ") }));
      onUpdated?.({ tags });
      setNotice("Tags saved");
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not save tags"));
    } finally {
      setSaving("");
    }
  }

  async function saveProfile() {
    if (!contact) return;
    const changes = changesIn(PROFILE_FIELDS);
    setSaving("profile");
    setError("");
    try {
      const response = await fetch(`/api/contacts/${contact.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(changes.body),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        data?: { leadStatus: LeadStatus; assigneeUserId?: string; notes?: string; score: number };
        error?: string;
      };
      // 409: a teammate changed the same field. Nothing was saved, and the
      // answer holds what the contact looks like now.
      const conflict = response.status === 409 && Boolean(payload.data);
      if ((!response.ok && !conflict) || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not save profile"));
      const { leadStatus, assigneeUserId, notes, score } = payload.data;
      const next = { ...contact, leadStatus, assigneeUserId, notes, score };
      if (!conflict) changes.saved(next);
      else if (!showRecord(next)) setError(toReadableApiError(payload.error, "Could not save profile"));
      onUpdated?.({ leadStatus, assigneeUserId, score });
      if (!conflict) setNotice("Profile saved");
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not save profile"));
    } finally {
      setSaving("");
    }
  }

  async function handoff() {
    if (!contact) return;
    const reason = shown("handoffReason").trim();
    if (!reason) {
      setError("Add a short reason before handing this off.");
      return;
    }
    const changes = changesIn(HANDOFF_FIELDS);
    setSaving("handoff");
    setError("");
    try {
      const response = await fetch(`/api/contacts/${contact.id}/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason, pauseAutomations: handoffPause, ...changes.body }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        data?: { contact: ContactDetail; automationsPaused: boolean; pause?: ContactPause; noteAdded: boolean; told?: string; notSaved?: boolean };
        error?: string;
      };
      if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not hand off this contact"));
      const { contact: record, automationsPaused, pause, noteAdded, told, notSaved } = payload.data;
      const next = { ...contact, assigneeUserId: record.assigneeUserId, notes: record.notes, automationsPaused, pause };
      if (notSaved) showRecord(next);
      else changes.saved(next);
      edit("handoffReason", "");
      onUpdated?.({ assigneeUserId: record.assigneeUserId, pause });
      setShowHandoffForm(false);
      const owner = members.find((member) => member.userId === record.assigneeUserId)?.email;
      setNotice([
        told ? `Handed off. ${told} is told in Linkar.` : owner ? `Handed off. The owner is ${owner}.` : "Handed off. Nobody owns this chat yet, so nobody was told.",
        automationsPaused ? "Automations are paused." : "",
        noteAdded ? "" : "The notes are full, so your reason is not in them.",
      ].filter(Boolean).join(" "));
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not hand off this contact"));
    } finally {
      setSaving("");
    }
  }

  async function resumeAutomations() {
    if (!contact) return;
    setSaving("resume");
    setError("");
    try {
      const response = await fetch(`/api/contacts/${contact.id}/handoff`, { method: "DELETE" });
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(toReadableApiError(payload.error, "Could not resume automations"));
      setContact((current) => (current ? { ...current, automationsPaused: false, pause: undefined } : current));
      onUpdated?.({ pause: undefined });
      setNotice("Automations resumed");
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not resume automations"));
    } finally {
      setSaving("");
    }
  }

  const assigneeDraft = shown("assigneeUserId");
  const knownAssignee = !assigneeDraft || members.some((member) => member.userId === assigneeDraft);

  return portal(
    // A side panel, not a modal: the list behind stays visible and clickable,
    // so picking another contact switches the panel instead of closing it.
    <div className="contact-detail-scrim" role="presentation" {...presenceProps(presence)}>
      <div
        className="modal-panel contact-detail-drawer"
        role="dialog"
        aria-modal="false"
        aria-label="Contact details"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Always rendered: the drawer is full screen on phones, so the close
            button cannot wait for the record to load (or fail to). */}
        <header className="contact-detail-header">
          {contact ? <SocialAvatar channel="instagram" name={contactLabel} src={`/api/contacts/${contact.id}/avatar`} size="large" /> : <span aria-hidden="true" />}
          <div className="contact-detail-identity">
            <h2>{contact ? contactLabel : "Contact details"}</h2>
            {contact ? (
              <p className="muted contact-detail-meta">
                <span>Last seen <RelativeTime value={contact.lastSeenAt} inline /></span>
                <span>First seen <RelativeTime value={contact.createdAt} inline /></span>
                {contact.suppressedAt ? <span>Opted out <RelativeTime value={contact.suppressedAt} inline /></span> : null}
              </p>
            ) : null}
          </div>
          <button ref={closeRef} className="icon-button" type="button" aria-label="Close contact details" onClick={onClose}><X size={18} /></button>
        </header>
        {loadError && (
          <div className="form-error contact-detail-load-error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            <span>{loadError}</span>
            <button className="button button-secondary button-small" type="button" onClick={retryLoad}>Retry</button>
          </div>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        {notice && <p className="form-success contact-detail-notice" role="status">{notice}</p>}
        {!contact && !loadError && (
          <InlineContentSkeleton label="Loading contact details" rows={4} />
        )}
        {contact && (
          <>
            <div className="contact-chips contact-detail-chips">
              <span className="contact-detail-score" title="Engagement score: rises with clicks, captured details and stage changes">{contact.score} {contact.score === 1 ? "point" : "points"}</span>
              {contact.tags.map((tag) => (
                <span className="tag-chip" key={tag}>{tag}</span>
              ))}
            </div>
            {contact.suppressedAt ? <p className="muted">They opted out, so automations stay off. If they send START, automations answer them again.</p> : null}

            <section className="contact-detail-section" aria-labelledby="contact-profile-title">
              <h3 id="contact-profile-title">Profile</h3>
            <div className="field-grid">
              <label className="field">
                <span>Pipeline stage</span>
                <select
                  aria-label="Lead status"
                  value={shown("leadStatus")}
                  onChange={(event) => edit("leadStatus", event.target.value)}
                >
                  {LEAD_STATUS_ORDER.map((value) => (
                    <option key={value} value={value}>{LEAD_STATUS_LABELS[value]}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Owner</span>
                <select
                  aria-label="Assignee"
                  value={assigneeDraft}
                  onChange={(event) => edit("assigneeUserId", event.target.value)}
                >
                  <option value="">Unassigned</option>
                  {members.map((member) => (
                    <option key={member.userId} value={member.userId}>{member.email}</option>
                  ))}
                  {!knownAssignee ? <option value={assigneeDraft}>{membersLoaded ? "Former member" : "Loading…"}</option> : null}
                </select>
              </label>
            </div>
            <label className="field field-spaced">
              <span>Internal notes</span>
              <textarea
                aria-label="Internal notes"
                value={shown("notes")}
                onChange={(event) => edit("notes", event.target.value)}
                rows={3}
                maxLength={MAX_NOTES_LENGTH}
                disabled={!detailLoaded}
                placeholder="Follow up next week, prefers SMS, ..."
              />
            </label>
            {PROFILE_FIELDS.some((field) => theirs[field] !== undefined && isChanged(field)) ? (
              <div className="contact-theirs" role="alert">
                <p>Not saved yet: someone else changed this contact meanwhile.</p>
                <ul>
                  {theirs.leadStatus !== undefined ? <li>The stage is now {LEAD_STATUS_LABELS[theirs.leadStatus as LeadStatus]}.</li> : null}
                  {theirs.assigneeUserId !== undefined ? <li>{theirs.assigneeUserId ? `The owner is now ${members.find((member) => member.userId === theirs.assigneeUserId)?.email ?? "someone else"}.` : "It has no owner now."}</li> : null}
                  {theirs.notes !== undefined ? <li>{theirs.notes ? <>The notes now say: <q>{theirs.notes}</q></> : "The notes are empty now."}</li> : null}
                </ul>
                <p>“Save profile” puts yours in their place.</p>
                <div className="button-row">
                  <button className="button button-secondary button-small" type="button" onClick={takeTheirs} disabled={Boolean(saving)}>Use theirs</button>
                  {bothNotes && bothNotes.length <= MAX_NOTES_LENGTH ? <button className="button button-secondary button-small" type="button" onClick={keepBothNotes} disabled={Boolean(saving)}>Keep both notes</button> : null}
                </div>
              </div>
            ) : null}
            <div className="button-row">
              <button
                className="button button-primary button-small"
                type="button"
                onClick={saveProfile}
                disabled={Boolean(saving) || !profileDirty || !detailLoaded}
              >
                {saving === "profile" ? "Saving…" : profileDirty ? "Save profile" : "Saved"}
              </button>
              <button
                className="button button-secondary button-small"
                type="button"
                onClick={() => setShowHandoffForm((value) => !value)}
                disabled={Boolean(saving) || !detailLoaded}
                aria-expanded={showHandoffForm}
              >
                {showHandoffForm ? "Cancel handoff" : "Hand off to team"}
              </button>
            </div>
            {contact.automationsPaused ? (
              <div className="contact-paused-note" role="status">
                {contact.pause
                  ? <PauseNote pause={contact.pause} name={contactLabel} members={members} membersLoaded={membersLoaded} />
                  : <span>Automated messages are paused for this person while your team handles the conversation.</span>}
                <button className="button button-secondary button-small" type="button" onClick={resumeAutomations} disabled={Boolean(saving)}>
                  {saving === "resume" ? "Resuming…" : "Resume automations"}
                </button>
              </div>
            ) : null}
            <Collapse open={showHandoffForm}>{showHandoffForm && (
              <form
                className="field-spaced"
                onSubmit={async (event) => {
                  event.preventDefault();
                  await handoff();
                }}
              >
                <label className="field">
                  <span>Why are you taking this conversation?</span>
                  <textarea
                    aria-label="Handoff reason"
                    value={shown("handoffReason")}
                    onChange={(event) => edit("handoffReason", event.target.value)}
                    rows={2}
                    maxLength={500}
                    required
                    placeholder="Premium customer, asked for refund, ..."
                  />
                </label>
                <label className="field-row">
                  <input
                    type="checkbox"
                    checked={handoffPause}
                    onChange={(event) => setHandoffPause(event.target.checked)}
                  />
                  <span>Pause automated messages until I resume this contact</span>
                </label>
                <button
                  className="button button-primary button-small"
                  type="submit"
                  disabled={Boolean(saving) || !shown("handoffReason").trim()}
                >
                  {saving === "handoff" ? "Saving…" : "Confirm handoff"}
                </button>
              </form>
            )}</Collapse>
            </section>

            {contact.answers?.length ? (
              <section className="contact-detail-section" aria-labelledby="contact-answers-title">
                <h3 id="contact-answers-title">Answers</h3>
                <dl className="contact-answers">
                  {contact.answers.map(({ question, answer, at }, index) => (
                    <div key={index}>
                      <dt>{question}</dt>
                      <dd>{answer}{at ? <RelativeTime value={at} className="muted" /> : null}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            ) : null}

            <section className="contact-detail-section" aria-labelledby="contact-tags-title">
            <h3 id="contact-tags-title">Tags</h3>
            <label className="field field-spaced">
              <span>Your tags</span>
              <input
                aria-label="Contact tags"
                aria-describedby="contact-tags-hint"
                value={shown("tags")}
                onChange={(event) => edit("tags", event.target.value)}
                placeholder="vip, webinar-lead"
                maxLength={300}
              />
              <small id="contact-tags-hint" className="field-hint">Separate tags with commas. Use letters, numbers and dashes. Automatic tags stay.</small>
            </label>
            <button className="button button-secondary button-small" type="button" onClick={saveTags} disabled={Boolean(saving) || !detailLoaded || !isChanged("tags")}>
              {saving === "tags" ? "Saving…" : "Save tags"}
            </button>
            </section>

            <section className="contact-detail-section contact-detail-timeline" aria-labelledby="contact-timeline-title">
            <h3 id="contact-timeline-title">Timeline</h3>
            {!detailLoaded ? (
              loadError ? <p className="muted">The timeline could not load. Use Retry above.</p> : <InlineContentSkeleton label="Loading timeline" rows={2} />
            ) : timeline.length === 0 ? (
              <p className="muted">No interactions recorded yet.</p>
            ) : (
              <ul className="timeline-list">
                {timeline.map((entry) => (
                  <li key={entry.id}>
                    <div className="activity-row">
                      <span>{entry.label}</span>
                      <RelativeTime value={entry.at} />
                    </div>
                    {entry.detail && <p className="muted activity-summary">{timelineDetail(entry.detail)}</p>}
                  </li>
                ))}
              </ul>
            )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

// Rendered on <body> so no page stacking context (the sticky mobile top bar,
// animated content slots) can paint over the panel.
function portal(node: ReactNode) {
  return typeof document === "undefined" ? node : createPortal(node, document.body);
}
