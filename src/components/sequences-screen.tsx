"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ListOrdered, Pause, Pencil, Play, Plus, RotateCw, Trash2 } from "lucide-react";
import { firstLateStep, hoursAfterJoining, nextStepDelay } from "@/src/lib/automation/sequence-timing";
import { InlineConfirm } from "./inline-confirm";
import { ErrorText } from "./error-text";
import { LinkarLineNote } from "./linkar-line";
import { PlanNotice, useCanManage, usePlanRefusal } from "./plan-notice";
import { InlineContentSkeleton } from "./skeleton";
import { MessageRoom } from "./message-room";
import { prefersReducedMotion } from "./ui/use-presence";
import { mayLeave, useUnsavedChangesGuard } from "./unsaved-changes";
import { LocalStatusBadge, lifecycleStatus } from "./workspace-primitives";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { timeLimit } from "@/src/lib/client/time-limit";
import { tooLong } from "@/src/lib/meta/message-limits";

type SequenceStepView = { id: string; delayHours: number | string; text: string };
type SequenceRow = {
  id: string;
  name: string;
  status: "DRAFT" | "ACTIVE" | "PAUSED";
  steps: SequenceStepView[];
  sourceAutomationId?: string;
  /** Still in it or finished. */
  enrolledCount: number;
  finishedCount?: number;
  /** Left before the end: STOP, 24 hours without a message, or a refused message. */
  stoppedCount?: number;
};
type AutomationOption = { id: string; name: string; asksForEmail: boolean };

const EMPTY_STEPS: SequenceStepView[] = [{ id: "step-initial", delayHours: 0, text: "" }];

/**
 * Mirrors MAX_STEP_DELAY_HOURS in src/lib/automation/sequence.ts: Meta only
 * accepts an automated DM inside the 24-hour messaging window, so the API
 * rejects any gap of 24 hours or more.
 */
const MAX_STEP_DELAY_HOURS = 23;

/**
 * Step ids only have to be unique within one submitted sequence, but they used to
 * be `step-${Date.now()}` - two clicks inside the same millisecond produced a
 * duplicate pair, which the API rejects outright. The counter makes that
 * impossible regardless of how fast the steps are added.
 */
let stepCounter = 0;
function nextStepId(): string {
  stepCounter += 1;
  return `step-${Date.now()}-${stepCounter}`;
}

/** What the form holds, to tell whether anything was changed. */
function formContent(name: string, sourceAutomationId: string, steps: SequenceStepView[]): string {
  return JSON.stringify([name, sourceAutomationId, steps.map((step) => [String(step.delayHours), step.text])]);
}

/** Timed drip campaigns: ordered DM steps sent to enrolled email leads. */
export function SequencesScreen() {
  const [sequences, setSequences] = useState<SequenceRow[]>([]);
  const [automations, setAutomations] = useState<AutomationOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState("");
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [editingId, setEditingId] = useState("");
  const [name, setName] = useState("");
  const [sourceAutomationId, setSourceAutomationId] = useState("");
  const [steps, setSteps] = useState<SequenceStepView[]>(EMPTY_STEPS);
  const [formError, setFormError] = useState("");
  // Field-level problems sit under the field they belong to.
  const [nameError, setNameError] = useState("");
  const [stepErrors, setStepErrors] = useState<Record<number, { delay?: string; text?: string }>>({});
  const formRef = useRef<HTMLFormElement>(null);
  // Deleting takes two clicks, like automations: a sequence can have people
  // enrolled mid-way, and one stray click used to remove it outright.
  const [confirmDeleteId, setConfirmDeleteId] = useState("");
  const [deletingId, setDeletingId] = useState("");
  const canManage = useCanManage();
  const refusal = usePlanRefusal("sequences", sequences.length);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!justSaved) return;
    const timer = window.setTimeout(() => setJustSaved(false), 2500);
    return () => window.clearTimeout(timer);
  }, [justSaved]);

  async function refresh(signal?: AbortSignal) {
    setPageError("");
    try {
      const [sequenceResponse, automationResponse] = await Promise.all([
        fetch("/api/sequences", { signal: timeLimit(signal) }),
        fetch("/api/automations", { signal: timeLimit(signal) }),
      ]);
      const [sequencePayload, automationPayload] = await Promise.all([
        sequenceResponse.json().catch(() => ({})) as Promise<{ data?: SequenceRow[]; error?: string }>,
        automationResponse.json().catch(() => ({})) as Promise<{ data?: { id: string; name: string; definition?: { version?: number; emailCapture?: unknown } }[]; error?: string }>,
      ]);
      if (signal?.aborted) return;
      if (!sequenceResponse.ok || !sequencePayload.data) throw new Error(toReadableApiError(sequencePayload.error, "Could not load sequences."));
      if (!automationResponse.ok) throw new Error(toReadableApiError(automationPayload.error, "Could not load automations."));
      setSequences(sequencePayload.data);
      setAutomations(
        // People join a sequence when an automation gets their email, which only
        // classic (definition v1) flows can ask for. `Automation.version` is an
        // edit counter, not the flow shape.
        (automationPayload.data ?? []).map(({ id, name, definition }) => ({
          id,
          name,
          asksForEmail: definition?.version === 1 && Boolean(definition.emailCapture),
        })),
      );
    } catch (error) {
      if (signal?.aborted) return;
      setPageError(requestErrorMessage(error, "Could not load sequences."));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  const saved = sequences.find((row) => row.id === editingId);
  const dirty = formContent(name, sourceAutomationId, steps)
    !== formContent(saved?.name ?? "", saved?.sourceAutomationId ?? "", saved?.steps ?? EMPTY_STEPS);
  useUnsavedChangesGuard(dirty, "You have unsaved changes to this sequence. Discard them?");

  function resetForm() {
    setEditingId("");
    setName("");
    setSourceAutomationId("");
    setSteps([{ id: nextStepId(), delayHours: 0, text: "" }]);
    setFormError("");
    setNameError("");
    setStepErrors({});
  }

  function loadForEdit(row: SequenceRow) {
    if (row.id !== editingId) {
      if (!mayLeave()) return;
      setEditingId(row.id);
      setName(row.name);
      setSourceAutomationId(row.sourceAutomationId ?? "");
      setSteps(row.steps.map((step) => ({ ...step })));
      setFormError("");
      setNameError("");
      setStepErrors({});
    }
    // The form sits beside the list on desktop but below it on phones, so
    // bring the form itself into view rather than the top of the page.
    formRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  }

  function updateStep(index: number, patch: Partial<SequenceStepView>) {
    setSteps((current) => current.map((step, i) => (i === index ? { ...step, ...patch } : step)));
  }

  function moveStep(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= steps.length) return;
    setSteps((current) => {
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function addStep() {
    setSteps((current) => [
      ...current,
      { id: nextStepId(), delayHours: nextStepDelay(current), text: "" },
    ]);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setFormError("");
    const nextNameError = name.trim() ? "" : "Give the sequence a name.";
    const nextStepErrors: Record<number, { delay?: string; text?: string }> = {};
    steps.forEach((step, index) => {
      const problems: { delay?: string; text?: string } = {};
      if (!step.text.trim()) problems.text = "Write the message for this step.";
      if (Number(step.delayHours) > MAX_STEP_DELAY_HOURS) {
        problems.delay = `Wait at most ${MAX_STEP_DELAY_HOURS} hours - Meta only allows automated messages within 24 hours of the person's last message.`;
      }
      if (problems.text || problems.delay) nextStepErrors[index] = problems;
    });
    setNameError(nextNameError);
    setStepErrors(nextStepErrors);
    if (nextNameError || Object.keys(nextStepErrors).length > 0 || steps.some((step) => tooLong(step.text))) return;

    const payload = {
      name: name.trim(),
      // An edit leaves on or off alone: a teammate may have changed it since this page loaded.
      ...(editingId ? {} : { status: "DRAFT" }),
      ...(editingId
        ? { sourceAutomationId: sourceAutomationId || null }
        : sourceAutomationId
          ? { sourceAutomationId }
          : {}),
      steps: steps.map((step) => ({
        id: step.id,
        delayHours: Math.max(0, Math.round(Number(step.delayHours) || 0)),
        text: step.text.trim(),
      })),
    };

    setSaving(true);
    try {
      const response = await fetch(editingId ? `/api/sequences/${editingId}` : "/api/sequences", {
        method: editingId ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(toReadableApiError(result, "Could not save this sequence."));
      }
      setJustSaved(true);
      resetForm();
      await refresh();
    } catch (error) {
      setFormError(requestErrorMessage(error, "Could not save this sequence."));
    } finally {
      setSaving(false);
    }
  }

  async function toggleStatus(row: SequenceRow) {
    const status = row.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
    setPageError("");
    // Only reflect the new status once the server has accepted it - otherwise a
    // rejected pause keeps running while the UI claims it stopped.
    try {
      const response = await fetch(`/api/sequences/${row.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!response.ok) throw new Error(toReadableApiError(await response.json().catch(() => ({})), "Could not update this sequence."));
      setSequences((current) => current.map((s) => (s.id === row.id ? { ...s, status } : s)));
    } catch (error) {
      setPageError(requestErrorMessage(error, "Could not update this sequence."));
    }
  }

  async function remove(row: SequenceRow) {
    setPageError("");
    setDeletingId(row.id);
    try {
      const response = await fetch(`/api/sequences/${row.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(toReadableApiError(await response.json().catch(() => ({})), "Could not delete this sequence."));
      setSequences((current) => current.filter((s) => s.id !== row.id));
      setConfirmDeleteId("");
      if (editingId === row.id) resetForm();
    } catch (error) {
      setPageError(requestErrorMessage(error, "Could not delete this sequence."));
    } finally {
      setDeletingId("");
    }
  }

  /** What the owner should know about a saved sequence, or null. */
  function rowNote(row: SequenceRow): string | null {
    const source = automations.find((automation) => automation.id === row.sourceAutomationId);
    if (source && !source.asksForEmail) return `Nobody joins, because “${source.name}” doesn’t ask for an email.`;
    const late = firstLateStep(row.steps);
    return late ? `From step ${late} on, only people who write to you again get the messages.` : null;
  }

  const sources = automations.filter((automation) => automation.asksForEmail || automation.id === sourceAutomationId);
  const dueHours = hoursAfterJoining(steps);

  return (
    <>
      <div className="automation-section">
        {pageError && <p className="form-error" role="alert"><ErrorText>{pageError}</ErrorText></p>}

        <div className="split-layout">
            <section className="surface is-flush" aria-label="Your sequences">
              <div className="surface-head">
                <div className="surface-head-copy"><h2>Your sequences</h2><p>{loading || sequences.length === 0 ? "Follow-ups that run on their own." : `${sequences.length} ${sequences.length === 1 ? "sequence" : "sequences"}, running on their own.`}</p></div>
                {/* A Link here pointed at the page it already sits on, so the soft
                    navigation never remounted the screen and nothing refetched. */}
                <button className="text-link" type="button" onClick={() => void refresh()}>
                  <RotateCw size={14} aria-hidden /> Refresh
                </button>
              </div>
              <div className="surface-body">
              {loading && sequences.length === 0 && <InlineContentSkeleton label="Loading sequences" rows={3} />}
              {!loading && !pageError && sequences.length === 0 && (
                <div className="empty-state is-inline">
                  <span className="empty-icon"><ListOrdered size={22} /></span>
                  <h3>No sequences yet</h3>
                  <p>{refusal ? "They follow up with new leads automatically." : "Use the form to create one and follow up with new leads automatically."}</p>
                </div>
              )}
              {sequences.map((row) => (
                <article className="automation-row" key={row.id}>
                  <div className="automation-icon"><ListOrdered size={19} strokeWidth={1.7} /></div>
                  <div className="automation-copy">
                    <div className="automation-title">
                      <strong>{row.name}</strong>
                      <LocalStatusBadge {...lifecycleStatus(row.status)} />
                    </div>
                    <p>
                      {row.steps.length} {row.steps.length === 1 ? "step" : "steps"}
                      <span className="row-divider">·</span> {row.enrolledCount + (row.stoppedCount ?? 0)} enrolled
                      {row.finishedCount ? <><span className="row-divider">·</span> {row.finishedCount} finished</> : null}
                      {row.stoppedCount ? <><span className="row-divider">·</span> {row.stoppedCount} stopped early</> : null}
                      {row.sourceAutomationId && (
                        <>
                          <span className="row-divider">·</span>
                          from {automations.find((a) => a.id === row.sourceAutomationId)?.name ?? "a deleted automation"}
                        </>
                      )}
                    </p>
                    {rowNote(row) ? <small className="muted">{rowNote(row)}</small> : null}
                  </div>
                  <div className="automation-actions">
                  <button className="icon-button" type="button" title="Edit sequence" aria-label={`Edit ${row.name}`} onClick={() => loadForEdit(row)}><Pencil size={16} /></button>
                  <button
                    className="icon-button"
                    type="button"
                    aria-label={`${row.status === "ACTIVE" ? "Pause" : "Activate"} ${row.name}`}
                    title={row.status === "ACTIVE" ? "Pause" : "Activate"}
                    onClick={() => void toggleStatus(row)}
                  >
                    {row.status === "ACTIVE" ? <Pause size={16} /> : <Play size={16} />}
                  </button>
                  {canManage ? <button className="icon-button icon-danger" type="button" aria-label={`Delete ${row.name}`} aria-expanded={confirmDeleteId === row.id} title="Delete" onClick={() => setConfirmDeleteId(row.id)}>
                    <Trash2 size={16} />
                  </button> : null}
                  </div>
                  {confirmDeleteId === row.id ? (
                    <InlineConfirm
                      label={`Confirm deleting ${row.name}`}
                      message={<>Delete <strong>{row.name}</strong>? {row.enrolledCount > 0 ? "Anyone still in it stops getting its messages. " : ""}This can’t be undone.</>}
                      confirmLabel="Delete sequence"
                      busyLabel="Deleting…"
                      busy={deletingId === row.id}
                      onConfirm={() => void remove(row)}
                      onCancel={() => setConfirmDeleteId("")}
                    />
                  ) : null}
                </article>
              ))}
              {sequences.some((row) => row.stoppedCount) ? (
                <p className="muted field-spaced">
                  <small>Finished means they got every message. Stopped early means they replied STOP, or 24 hours passed since they last wrote.</small>
                </p>
              ) : null}
              </div>
            </section>
            {refusal && !editingId && !dirty && !justSaved ? (
              <section className="surface composer-card" aria-label="New sequence"><PlanNotice refusal={refusal} /></section>
            ) : <form ref={formRef} className="surface composer-card sequence-composer" onSubmit={save} noValidate aria-label={editingId ? "Edit sequence" : "New sequence"}>
              <div className="surface-head">
                <div className="surface-head-copy"><h2>{editingId ? "Edit sequence" : "New sequence"}</h2><p>Timed DMs sent one after another.</p></div>
                {justSaved && <span className="form-success" role="status"><Check size={14} /> Saved.</span>}
              </div>
              <div className="surface-body">
              {formError && <p className="form-error" role="alert"><ErrorText>{formError}</ErrorText></p>}
              <label className="field">
                <span>Sequence name</span>
                <input
                  value={name}
                  onChange={(e) => { setName(e.target.value); setNameError(""); }}
                  maxLength={120}
                  placeholder="e.g. New lead nurture"
                  aria-invalid={nameError ? true : undefined}
                />
                {nameError ? <small className="field-error" role="alert">{nameError}</small> : null}
              </label>
              <label className="field field-spaced">
                <span>Enroll leads captured by</span>
                <select value={sourceAutomationId} onChange={(e) => setSourceAutomationId(e.target.value)}>
                  <option value="">No automatic enrollment</option>
                  {sources.map((automation) => (
                    <option key={automation.id} value={automation.id}>{automation.name}{automation.asksForEmail ? "" : " (doesn’t ask for an email)"}</option>
                  ))}
                </select>
                <small>
                  {loading || pageError || automations.some((automation) => automation.asksForEmail)
                    ? "People join when this automation gets their email, so only automations that ask for one are listed. Anyone who replied STOP is skipped."
                    : "None of your automations asks for an email yet. Turn on “Ask for their email?” in one, and it appears here."}
                </small>
              </label>

              <h3 className="composer-subhead field-spaced">Steps</h3>
              <LinkarLineNote />
              {steps.map((step, index) => (
                <div className="sequence-step-row field-spaced" key={step.id}>
                  <div className="sequence-step-head">
                    <strong>Step {index + 1}</strong>
                    <span className="sequence-step-actions">
                      <button type="button" className="icon-button" aria-label={`Move step ${index + 1} up`} disabled={index === 0} onClick={() => moveStep(index, -1)}><ArrowUp size={14} /></button>
                      <button type="button" className="icon-button" aria-label={`Move step ${index + 1} down`} disabled={index === steps.length - 1} onClick={() => moveStep(index, 1)}><ArrowDown size={14} /></button>
                      <button type="button" className="icon-button icon-danger" aria-label={`Remove step ${index + 1}`} disabled={steps.length === 1} onClick={() => setSteps((cur) => cur.filter((_, i) => i !== index))}><Trash2 size={14} /></button>
                    </span>
                  </div>
                  <label className="field">
                    <span>Send after (hours)</span>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={MAX_STEP_DELAY_HOURS}
                      value={String(step.delayHours)}
                      aria-invalid={stepErrors[index]?.delay ? true : undefined}
                      onChange={(e) => updateStep(index, { delayHours: e.target.value })}
                    />
                    {stepErrors[index]?.delay ? (
                      <small className="field-error" role="alert">{stepErrors[index].delay}</small>
                    ) : (
                      <small>
                        {index === 0 ? "0 sends it right after enrollment" : "Hours after the previous step"}
                        {`, up to ${MAX_STEP_DELAY_HOURS}. Meta only allows automated messages within 24 hours of the person’s last message.`}
                      </small>
                    )}
                  </label>
                  {dueHours[index] >= 24 ? (
                    <p className="builder-callout is-warning" role="status">
                      This is {dueHours[index]} hours after they join, so only people who write to you again get it. To reach everyone, keep the waits under 24 hours in total.
                    </p>
                  ) : null}
                  <label className="field">
                    <span>Message</span>
                    <textarea
                      rows={2}
                      maxLength={1000}
                      value={step.text}
                      onChange={(e) => updateStep(index, { text: e.target.value })}
                      placeholder="Write the exact DM to send"
                      aria-invalid={stepErrors[index]?.text ? true : undefined}
                    />
                  </label>
                  <MessageRoom text={step.text} error={stepErrors[index]?.text} />
                </div>
              ))}
              <div className="sequence-form-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={steps.length >= 10}
                  onClick={addStep}
                >
                  <Plus size={15} /> Add step
                </button>
                <div className="sequence-submit-actions">
                  {editingId && <button type="button" className="text-link" onClick={() => { if (mayLeave()) resetForm(); }}>Cancel editing</button>}
                  <button className="button button-primary" type="submit" disabled={saving}>
                    {saving ? "Saving…" : editingId ? "Save changes" : "Create sequence"}
                  </button>
                </div>
              </div>
              </div>
            </form>}
        </div>
      </div>
    </>
  );
}
