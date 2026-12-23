"use client";

import { Check, Eye, Plus, X } from "lucide-react";
import {
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { EXIT_MS, Presence, prefersReducedMotion, usePresence } from "@/src/components/ui/use-presence";
import type { SaveChoices, SaveIntent } from "./saving";
import { asSent, lengthNote, type TextKind } from "@/src/lib/meta/message-limits";

/**
 * Presentational pieces shared by both automation builders (classic and
 * campaign). They own layout and accessibility only - every value, rule and
 * save stays in automation-builder.tsx.
 */

export type WizardStepInfo = { label: string };

/** Numbered progress for the wizard. Every step is clickable: earlier ones
 * for review, later ones to jump ahead (the builder stops at the first
 * unfinished step and says what is missing). Steps already reached show a
 * tick; the rest are plain numbered steps, never greyed out. */
export function BuilderStepper({ steps, active, unlocked, onSelect }: {
  steps: WizardStepInfo[];
  active: number;
  unlocked: number;
  onSelect: (index: number) => void;
}) {
  // Which way the last step change went, so the new step's card slides in
  // from that side (globals.css reads data-direction off the stepper).
  const [shown, setShown] = useState(active);
  const [direction, setDirection] = useState<"forward" | "back">("forward");
  if (active !== shown) {
    setShown(active);
    setDirection(active < shown ? "back" : "forward");
  }
  return (
    <nav className="builder-stepper" aria-label="Builder steps" data-direction={direction}>
      <ol>
        {steps.map((step, index) => {
          const state = index === active ? "is-active" : index < active || index <= unlocked ? (index < active ? "is-done" : "is-open") : "is-upcoming";
          return (
            <li key={step.label} className={`builder-stepper-item ${state}`}>
              <button
                type="button"
                aria-current={index === active ? "step" : undefined}
                aria-label={`Step ${index + 1}: ${step.label}`}
                onClick={() => onSelect(index)}
              >
                <span className="builder-stepper-dot" aria-hidden>
                  {state === "is-done" ? <Check size={13} strokeWidth={2.6} /> : index + 1}
                </span>
                <span className="builder-stepper-label">{step.label}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <p className="builder-stepper-current" aria-hidden>
        Step {active + 1} of {steps.length}: <strong>{steps[active]?.label}</strong>
      </p>
    </nav>
  );
}

/** One wizard step: a single card that asks one question. Hidden steps stay
 * mounted so their values (and the browser's form state) survive Back/Next. */
export function WizardStep({ hidden, title, description, optional, children, className = "" }: {
  hidden: boolean;
  title: ReactNode;
  description?: ReactNode;
  optional?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  return (
    <div className={`wizard-step${hidden ? " is-hidden" : ""}`}>
      <section className={`builder-card ${className}`.trim()} aria-labelledby={headingId}>
        <header className="builder-card-head">
          <h2 id={headingId}>{title}</h2>
          {optional ? <span className="builder-optional-tag">Optional</span> : null}
          {description ? <p>{description}</p> : null}
        </header>
        {children}
      </section>
    </div>
  );
}

/** A sub-question inside a step, separated by a hairline rather than another card. */
export function StepGroup({ title, description, children, className = "" }: {
  title?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`builder-group ${className}`.trim()}>
      {title ? <h3>{title}</h3> : null}
      {description ? <p className="builder-group-lede">{description}</p> : null}
      {children}
    </div>
  );
}

/** Inline validation message for a control that is not wrapped in a Field. */
export function FieldError({ message }: { message?: string | null }) {
  if (!message) return null;
  return <p className="builder-field-error" role="alert">{message}</p>;
}

/**
 * A labelled control: visible label (its accessible name), optional marker,
 * hint and inline error, wired up with aria-describedby / aria-invalid. The
 * label wraps the control (it is display: contents, so the field still lays
 * out as label row, control, hint); the "Optional" marker sits outside it so
 * it never becomes part of the control's name. The single child must be the
 * input, select or textarea.
 */
export function Field({ label, hint, error, optional, limit, className = "", children }: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  optional?: boolean;
  /** Goes out in a message: says how much still fits near Instagram's limit, and what has to go above it. */
  limit?: TextKind;
  className?: string;
  children: ReactElement<Record<string, unknown>>;
}) {
  const generatedId = useId();
  const childProps = isValidElement(children) ? children.props : {};
  const controlId = typeof childProps.id === "string" ? childProps.id : generatedId;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;
  const roomId = `${controlId}-room`;
  const value = typeof childProps.value === "string" ? childProps.value : "";
  const room = limit ? lengthNote(limit === "button" ? value : asSent(value), limit) : null;
  // The live sentence keeps up with the typing; the error is from the last press of Next.
  const problem = room?.over ? room.text : error;
  const describedBy = [hint ? hintId : "", room && !room.over ? roomId : "", problem ? errorId : ""].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`builder-field ${className}`.trim()}>
      <label className="builder-field-label">
        <span className="builder-field-text">{label}</span>
        {cloneElement(children, {
          id: controlId,
          "aria-describedby": describedBy,
          "aria-invalid": problem ? true : undefined,
        })}
      </label>
      {optional ? <span className="builder-optional">Optional</span> : null}
      {hint ? <div className="builder-field-hint" id={hintId}>{hint}</div> : null}
      {room && !room.over ? <p className="builder-field-hint" id={roomId}>{room.text}</p> : null}
      {problem ? <p className="builder-field-error" id={errorId} role={error ? "alert" : undefined}>{problem}</p> : null}
    </div>
  );
}

/** Optional extras folded away so the main question stays in front. Opens by
 * itself when it already holds a value or a problem, so neither is ever hidden. */
export function Disclosure({ summary, initiallyOpen = false, hasError = false, children }: {
  summary: string;
  initiallyOpen?: boolean;
  hasError?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  if (hasError && !open) setOpen(true);
  return (
    <details className="builder-disclosure" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{summary}</summary>
      <div className="builder-disclosure-body">{children}</div>
    </details>
  );
}

/** An on/off row: a switch-styled checkbox whose label says what "on" means. */
export function ToggleRow({ label, hint, checked, onChange, role }: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  role?: "switch";
}) {
  const id = useId();
  return (
    <div className="builder-toggle">
      <input id={id} type="checkbox" role={role} checked={checked} onChange={(event) => onChange(event.target.checked)} aria-describedby={hint ? `${id}-hint` : undefined} />
      <label htmlFor={id}>{label}</label>
      {hint ? <p className="builder-field-hint" id={`${id}-hint`}>{hint}</p> : null}
    </div>
  );
}

/** Big tappable radio choices, for decisions a creator should see side by side. */
export function ChoiceCards<Value extends string>({ legend, name, value, options, onChange, className = "" }: {
  legend: string;
  name: string;
  value: Value;
  options: { value: Value; label: string; description?: string; icon?: ReactNode }[];
  onChange: (value: Value) => void;
  className?: string;
}) {
  return (
    <fieldset className={`builder-choices ${className}`.trim()}>
      <legend>{legend}</legend>
      <div className="builder-choice-grid">
        {options.map((option) => (
          <label key={option.value} className={`builder-choice${option.value === value ? " is-selected" : ""}`}>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
            />
            {option.icon ? <span className="builder-choice-icon" aria-hidden>{option.icon}</span> : null}
            <span className="builder-choice-copy">
              <strong>{option.label}</strong>
              {option.description ? <small>{option.description}</small> : null}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function splitKeywords(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function dedupeKeywords(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Keyword chips over the same comma-separated value the builders always
 * stored: committed words render as removable chips and the word being typed
 * stays the last item, so a half-typed keyword still counts when saving. The
 * two are kept apart here: "price" is a word of its own, and stays one while
 * "price list" is being typed.
 */
export function KeywordInput({ label, value, onChange, placeholder, hint, error, suggestions = [] }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: ReactNode;
  error?: string | null;
  suggestions?: string[];
}) {
  const id = useId();
  const [typed, setTyped] = useState(() => ({ value, committed: splitKeywords(value), draft: "" }));
  // Not the value given out last: it was changed from outside, so start from it.
  if (typed.value !== value) setTyped({ value, committed: splitKeywords(value), draft: "" });
  const { committed, draft } = typed;
  const draftKey = draft.trim();
  const committedKeys = new Set(committed.map((keyword) => keyword.toLowerCase()));

  function emit(words: string[], nextDraft: string) {
    const nextCommitted = dedupeKeywords(words);
    const next = dedupeKeywords([...nextCommitted, ...(nextDraft.trim() ? [nextDraft.trim()] : [])]).join(", ");
    setTyped({ value: next, committed: nextCommitted, draft: nextDraft });
    onChange(next);
  }

  function handleInput(next: string) {
    if (!next.includes(",")) {
      emit(committed, next);
      return;
    }
    const parts = next.split(",");
    const tail = parts.pop() ?? "";
    emit([...committed, ...parts.map((part) => part.trim()).filter(Boolean)], tail.trimStart());
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      // Enter inside the classic builder's <form> would otherwise submit it.
      event.preventDefault();
      if (draftKey) emit([...committed, draftKey], "");
    } else if (event.key === "Backspace" && !draft && committed.length > 0) {
      remove(committed[committed.length - 1], "");
    }
  }

  // A removed chip lingers for one exit beat (shrinks and fades in place)
  // instead of vanishing; the value itself changes immediately.
  const [leaving, setLeaving] = useState<{ word: string; index: number } | null>(null);
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(null), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  function remove(keyword: string, nextDraft: string) {
    if (!prefersReducedMotion()) setLeaving({ word: keyword, index: committed.indexOf(keyword) });
    emit(committed.filter((item) => item !== keyword), nextDraft);
  }

  const chips: Array<{ word: string; leaving: boolean }> = committed.map((word) => ({ word, leaving: false }));
  if (leaving && !committedKeys.has(leaving.word.toLowerCase())) {
    chips.splice(Math.min(leaving.index, chips.length), 0, { word: leaving.word, leaving: true });
  }

  const remaining = suggestions.filter((suggestion) => !committedKeys.has(suggestion.toLowerCase()) && suggestion.toLowerCase() !== draftKey.toLowerCase());

  return (
    <div className="builder-field">
      <label className="builder-field-text" htmlFor={id}>{label}</label>
      <div className={`keyword-input${error ? " is-invalid" : ""}`}>
        {chips.map(({ word: keyword, leaving: isLeaving }) => isLeaving ? (
          <span className="keyword-chip" key={`leaving:${keyword.toLowerCase()}`} data-state="closing" aria-hidden>
            {keyword}
          </span>
        ) : (
          <span className="keyword-chip" key={keyword.toLowerCase()}>
            {keyword}
            <button type="button" aria-label={`Remove ${keyword}`} onClick={() => remove(keyword, draft)}>
              <X size={13} strokeWidth={2.4} />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          onChange={(event) => handleInput(event.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={() => { if (draftKey) emit([...committed, draftKey], ""); }}
          placeholder={committed.length === 0 ? placeholder : "Add another"}
          aria-describedby={[hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined}
          aria-invalid={error ? true : undefined}
        />
      </div>
      {hint ? <p className="builder-field-hint" id={`${id}-hint`}>{hint}</p> : null}
      {error ? <p className="builder-field-error" id={`${id}-error`} role="alert">{error}</p> : null}
      {remaining.length > 0 && (
        <div className="keyword-suggestions" data-testid="keyword-suggestions">
          <span className="keyword-suggestions-label">Popular</span>
          {remaining.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              className="keyword-suggestion-chip"
              onClick={() => emit([...committed, ...(draftKey ? [draftKey] : []), suggestion], "")}
            >
              + {suggestion}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const PERSONALIZE_OPTIONS = [
  { token: "{username}", label: "Their username" },
  { token: "{keyword}", label: "The word they used" },
  { token: "{media}", label: "The post" },
] as const;

/** Insert buttons for the personalisation placeholders, named for what they fill in. */
export function PersonalizeButtons({ onInsert }: { onInsert: (token: string) => void }) {
  return (
    <div className="personalize-row">
      <span>Personalize with</span>
      {PERSONALIZE_OPTIONS.map((option) => (
        <button key={option.token} type="button" className="personalize-chip" title={`Inserts ${option.token}`} onClick={() => onInsert(option.token)}>
          <Plus size={12} strokeWidth={2.4} aria-hidden /> {option.label}
        </button>
      ))}
    </div>
  );
}

/** Appends a placeholder to a message with one separating space. */
export function appendToken(text: string, token: string): string {
  if (!text) return token;
  return /\s$/.test(text) ? `${text}${token}` : `${text} ${token}`;
}

/**
 * The always-visible action bar: notices, save state, Back/Next and the two
 * save buttons on the last step. Sticky at the bottom of the viewport on
 * every breakpoint so the next move is never a scroll away.
 */
export function BuilderFooter({
  notice,
  status,
  isFirst,
  isLast,
  pendingIntent,
  choices,
  submitsForm = false,
  onBack,
  onNext,
  onSave,
  onPreview,
  previewOpen,
}: {
  notice?: ReactNode;
  status?: ReactNode;
  isFirst: boolean;
  isLast: boolean;
  pendingIntent: SaveIntent | null;
  /** The two save buttons, by what the automation is doing now. */
  choices: SaveChoices;
  /** The classic builder is a <form>: its main button submits it. */
  submitsForm?: boolean;
  onBack: () => void;
  onNext: () => void;
  onSave: (intent: SaveIntent) => void;
  onPreview: () => void;
  previewOpen: boolean;
}) {
  const { secondary, primary } = choices;
  return (
    <div className={`builder-footer${isLast ? " is-last" : ""}`}>
      <Presence>{notice ? <div className="builder-footer-notice">{notice}</div> : null}</Presence>
      <div className="builder-footer-bar">
        {/* The answer to a save can change the address or the page, and the open preview has a history entry of its own. */}
        <button type="button" className="button button-secondary builder-mobile-preview-trigger" aria-expanded={previewOpen} disabled={pendingIntent !== null} onClick={onPreview}>
          <Eye size={16} /> Preview
        </button>
        <p className="builder-save-state">{status}</p>
        <div className="builder-actions">
          {!isFirst && (
            <button type="button" className="button button-secondary" onClick={onBack}>
              Back
            </button>
          )}
          {!isLast ? (
            <button type="button" className="button button-primary" onClick={onNext}>
              Next
            </button>
          ) : (
            <>
              <button type="button" className="button button-secondary" disabled={pendingIntent !== null} onClick={() => onSave(secondary.intent)}>
                {pendingIntent === secondary.intent ? secondary.busyLabel : secondary.label}
              </button>
              <button
                type={submitsForm ? "submit" : "button"}
                className="button button-primary"
                disabled={pendingIntent !== null}
                onClick={submitsForm ? undefined : () => onSave(primary.intent)}
              >
                {pendingIntent === primary.intent ? primary.busyLabel : primary.label}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Save state shown in the footer: quiet text with an icon, never green. */
export function SaveState({ dirty, saved }: { dirty: boolean; saved: boolean }) {
  if (dirty) return <span className="builder-save-dirty"><span aria-hidden className="builder-save-dot" /> Unsaved changes</span>;
  if (saved) return <span><Check size={14} aria-hidden /> All changes saved</span>;
  return null;
}

/** The phone preview: a sticky side panel on desktop, a full-screen sheet on phones. */
export function PreviewPanel({ open, onClose, panelRef, closeRef, hint, children }: {
  open: boolean;
  onClose: () => void;
  panelRef: RefObject<HTMLElement | null>;
  closeRef: RefObject<HTMLButtonElement | null>;
  hint?: ReactNode;
  children: ReactNode;
}) {
  // On phones the sheet slides back down before it hides (ui/use-presence).
  const sheet = usePresence(open);
  return (
    <>
      {sheet.mounted ? <button type="button" className="builder-preview-scrim" aria-label="Close phone mockup backdrop" data-state={sheet.state} onClick={onClose} /> : null}
      <aside
        ref={panelRef}
        tabIndex={-1}
        className={`builder-preview${sheet.mounted ? " is-open" : ""}`}
        data-state={sheet.mounted ? sheet.state : undefined}
        aria-label="Message preview"
        {...(open ? { role: "dialog", "aria-modal": true } : {})}
      >
        <div className="builder-preview-heading">
          <div>
            <h2>Preview</h2>
            {hint ? <p>{hint}</p> : null}
          </div>
          <button ref={closeRef} type="button" className="icon-button builder-preview-close" aria-label="Close phone mockup" onClick={onClose}><X size={18} /></button>
        </div>
        {children}
      </aside>
    </>
  );
}
