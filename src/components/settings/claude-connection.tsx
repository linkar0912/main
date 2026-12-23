"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertCircle, Check, Copy, ExternalLink } from "lucide-react";
import { ChoiceCards, Disclosure } from "@/src/components/automation-builder/wizard";
import { ContextHelpLink } from "@/src/components/context-help-link";
import { InlineConfirm } from "@/src/components/inline-confirm";
import { Skeleton } from "@/src/components/skeleton";
import { LocalTime } from "@/src/components/ui/local-time";
import { RelativeTime } from "@/src/components/ui/relative-time";
import { StatusBadge, type StatusTone } from "@/src/components/ui/status-badge";
import { useUnsavedChangesGuard } from "@/src/components/unsaved-changes";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { timeLimit } from "@/src/lib/client/time-limit";
import { formatDate } from "@/src/lib/format-date";
import type { WorkspaceKeySummary } from "@/src/lib/workspace-mcp/keys";
import { PrefsGroupHead, PrefsRow, PrefsSectionHead } from "./prefs";

type KeyList = { address: string; days: number[]; seesAll: boolean; keys: WorkspaceKeySummary[] };
/** A key that was just made. `token` is the key itself: it is kept in this state only, never in the address, the browser's storage or a log. */
type MadeKey = { key: WorkspaceKeySummary; token: string };

const KEYS_URL = "/api/workspace/mcp-keys";
const DAY_MS = 86_400_000;
/** From here on a key says that it runs out soon, while there is time to make the next one. */
const SOON_MS = 7 * DAY_MS;
const FIRST_NAME = "Claude on my computer";

const CLAUDE_CODE_PAGE = "https://claude.com/claude-code";
const CLAUDE_CODE_FIRST_STEPS = "https://code.claude.com/docs/en/terminal-guide";
/** Claude Code refuses a second "linkar", so an old one goes first. Not joined to the other command: it fails when there is nothing to remove. */
const FORGET_COMMAND = "claude mcp remove linkar --scope user";
const connectCommand = (address: string, token: string) =>
  `claude mcp add --transport http --scope user linkar ${address} --header "Authorization: Bearer ${token}"`;

const EXAMPLES = [
  { title: "The same automation for your other reels", ask: "Take the automation of my latest reel and make the same one for each of my other reels, each with its own link." },
  { title: "People who are waiting for you", ask: "Who wrote to me today and is still waiting for an answer? Draft a reply to each and show me before you send." },
  { title: "What works and what does not", ask: "Which automations brought the most replies and clicks in the last 30 days, and which ones did nothing?" },
];

/** The server's reason, in a sentence. Everybody in a workspace can have keys, so a 403 means that this person is no longer in it. */
function refusal(status: number, error: unknown, fallback: string): string {
  if (status === 403) return "You no longer have access to this workspace.";
  return status >= 500 ? fallback : toReadableApiError(error, fallback);
}

async function readKeys(signal: AbortSignal): Promise<KeyList> {
  const response = await fetch(KEYS_URL, { signal: timeLimit(signal) });
  const answer = await response.json().catch(() => null) as { data?: KeyList; error?: string } | null;
  if (!response.ok || !answer?.data) throw new Error(refusal(response.status, answer?.error, "Could not load your keys. Try again in a moment."));
  return answer.data;
}

/** The usual name, with the next free number when a working key of theirs already has it. */
function freeName(keys: WorkspaceKeySummary[]): string {
  const taken = new Set(keys.filter((key) => key.owner.you && key.status === "ACTIVE").map((key) => key.label.toLowerCase()));
  let name = FIRST_NAME;
  for (let number = 2; taken.has(name.toLowerCase()); number += 1) name = `${FIRST_NAME} ${number}`;
  return name;
}

function keyStatus(key: WorkspaceKeySummary, now: number): { tone: StatusTone; label: string } {
  if (key.status === "EXPIRED") return { tone: "neutral", label: "Run out" };
  if (key.status !== "ACTIVE") return { tone: "neutral", label: "Ended" };
  return Date.parse(key.expiresAt) - now <= SOON_MS ? { tone: "warning", label: "Runs out soon" } : { tone: "success", label: "Working" };
}

/** Settings > Claude: what to ask, making a key, the key shown once with its command, and the list of keys. */
export function ClaudeSettings({ back }: { back: ReactNode }) {
  const [loaded, setLoaded] = useState<{ at: number; list: KeyList } | null>(null);
  const [failure, setFailure] = useState("");
  // Counted up to read the list again. What is on screen stays until the answer is there.
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState(-1);
  const loading = answered !== attempt;
  const [made, setMade] = useState<MadeKey | null>(null);
  // What just happened to a key in the list: a problem to read, and news for screen readers.
  const [problem, setProblem] = useState("");
  const [news, setNews] = useState("");
  const keysRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const leaving = new AbortController();
    void readKeys(leaving.signal).then(
      (list) => {
        if (leaving.signal.aborted) return;
        setLoaded({ at: Date.now(), list });
        setFailure("");
        setAnswered(attempt);
      },
      (cause: unknown) => {
        if (leaving.signal.aborted) return;
        setFailure(requestErrorMessage(cause, "Could not load your keys"));
        setAnswered(attempt);
      },
    );
    return () => leaving.abort();
  }, [attempt]);

  // A browser can keep the page it leaves and show it again on Back, but not with the key on it.
  useEffect(() => {
    const forget = () => setMade(null);
    window.addEventListener("pagehide", forget);
    return () => window.removeEventListener("pagehide", forget);
  }, []);

  const reload = () => setAttempt((count) => count + 1);

  /** Puts a key in the list as the server just gave it. */
  function keep(key: WorkspaceKeySummary) {
    setLoaded((current) => {
      if (!current) return current;
      const { keys } = current.list;
      const next = keys.some(({ id }) => id === key.id) ? keys.map((row) => (row.id === key.id ? key : row)) : [key, ...keys];
      return { ...current, list: { ...current.list, keys: next } };
    });
    setProblem("");
    // A list that is still on its way is older than this answer.
    if (loading) reload();
  }

  function ended(key: WorkspaceKeySummary) {
    keep(key);
    if (made?.key.id === key.id) setMade(null);
    setNews(`${key.label} has ended.`);
    // Its button is gone. The list stays where it is, so that the change can be seen.
    keysRef.current?.focus({ preventScroll: true });
  }

  return (
    <section className="prefs-section claude-settings" aria-labelledby="claude-title">
      <PrefsSectionHead
        id="claude-title"
        title="Claude"
        description="Tell Claude what you want in your own words, and it does it here in Linkar. Claude is an AI assistant made by Anthropic."
        back={back}
      />

      <section className="prefs-group" aria-labelledby="claude-examples-title">
        <PrefsGroupHead id="claude-examples-title" title="What you can ask" description="Write it the way you would say it to a colleague. For example:" />
        <ul className="prefs-card prefs-list">
          {EXAMPLES.map(({ title, ask }) => (
            <li className="claude-example" key={title}>
              <strong>{title}</strong>
              <CopyText text={ask} kind="ask" label="Copy" name={title} />
            </li>
          ))}
        </ul>
      </section>

      {!loaded ? (loading ? (
        <div className="prefs-group">
          <div className="prefs-card" aria-busy="true" aria-label="Loading your keys">
            {[0, 1].map((index) => (
              <div className="prefs-row" key={index}>
                <div className="prefs-row-copy"><Skeleton className="skeleton-word skeleton-row-title" /><Skeleton className="skeleton-word skeleton-row-meta" /></div>
              </div>
            ))}
          </div>
        </div>
      ) : <LoadError onRetry={reload}>{failure}</LoadError>) : (
        <>
          <section className="prefs-group" aria-labelledby="claude-connect-title">
            <PrefsGroupHead
              id="claude-connect-title"
              title="Connect Claude"
              description="Do this on the computer where you want to use Claude."
              action={<ContextHelpLink topic="claude" label="Step by step in Help" />}
            />
            {made ? (
              <KeyOnce
                made={made}
                address={loaded.list.address}
                hadOne={loaded.list.keys.some((key) => key.owner.you && key.id !== made.key.id)}
                onDone={() => {
                  setMade(null);
                  keysRef.current?.focus();
                }}
              />
            ) : (
              <div className="prefs-card">
                <PrefsRow
                  label="First, get Claude Code"
                  helper={<>It is Claude for your own computer, made by Anthropic, and needs a paid Claude plan. New to typing commands? <a href={CLAUDE_CODE_FIRST_STEPS} target="_blank" rel="noreferrer">Their guide starts from zero</a>.</>}
                >
                  <a className="button button-secondary button-small" href={CLAUDE_CODE_PAGE} target="_blank" rel="noreferrer">Get Claude Code <ExternalLink size={13} aria-hidden="true" /></a>
                </PrefsRow>
                <KeyForm
                  list={loaded.list}
                  now={loaded.at}
                  onMade={(next) => {
                    keep(next.key);
                    setMade(next);
                  }}
                  onUnsure={reload}
                />
              </div>
            )}
          </section>

          <section ref={keysRef} tabIndex={-1} className="prefs-group claude-keys" aria-labelledby="claude-keys-title">
            <PrefsGroupHead
              id="claude-keys-title"
              title={loaded.list.seesAll ? "Keys in this workspace" : "Your keys"}
              description={loaded.list.seesAll
                ? "You can end anybody’s key here. A key also ends when its owner signs out everywhere, sets a new password or leaves the team."
                : "End a key you no longer use. Your keys also end when you sign out everywhere, set a new password or leave the team."}
            />
            {problem ? <p className="form-error prefs-notice" role="alert">{problem}</p> : null}
            {failure && !loading ? <LoadError onRetry={reload}>{failure}</LoadError> : null}
            {loaded.list.keys.length > 0 ? (
              <ul className="prefs-card prefs-list">
                {loaded.list.keys.map((key) => (
                  <KeyRow
                    key={key.id}
                    row={key}
                    status={keyStatus(key, loaded.at)}
                    showOwner={loaded.list.seesAll}
                    onEnded={ended}
                    onGone={(message) => {
                      setProblem(message);
                      reload();
                    }}
                  />
                ))}
              </ul>
            ) : (
              <div className="prefs-card">
                <PrefsRow className="prefs-empty" label="No keys yet" helper="A key you make appears here, so that you can end it at any time." />
              </div>
            )}
            <p className={loading ? "claude-keys-loading" : "sr-only"} role="status">{loading ? "Reading the list again…" : news}</p>
          </section>
        </>
      )}
    </section>
  );
}

function LoadError({ onRetry, children }: { onRetry: () => void; children: string }) {
  return (
    <div className="notice-banner notice-warning settings-load-error" role="alert">
      <AlertCircle size={17} />
      <p>{children}</p>
      <button className="button button-secondary button-small" type="button" onClick={onRetry}>Retry</button>
    </div>
  );
}

/**
 * A text and the button that copies it: something to ask, or something to
 * paste exactly as it is. Where the browser blocks copying, the text is
 * selected, to copy by hand.
 */
function CopyText({ text, kind = "code", label, name, primary = false, onCopied }: {
  text: string;
  kind?: "ask" | "code";
  label: string;
  /** Tells buttons with the same label apart for screen readers. */
  name?: string;
  primary?: boolean;
  onCopied?: () => void;
}) {
  const [state, setState] = useState<{ is: "idle" | "copied" | "blocked" }>({ is: "idle" });
  const textRef = useRef<HTMLSpanElement>(null);

  // "Copied" goes after a moment: only the last text copied is on the clipboard.
  useEffect(() => {
    if (state.is !== "copied") return;
    const timer = window.setTimeout(() => setState({ is: "idle" }), 2_000);
    return () => window.clearTimeout(timer);
  }, [state]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState({ is: "copied" });
      onCopied?.();
    } catch {
      setState({ is: "blocked" });
      if (textRef.current) window.getSelection()?.selectAllChildren(textRef.current);
    }
  }

  const shown = <span ref={textRef}>{text}</span>;
  return (
    <div className="claude-copy">
      {kind === "ask" ? <q>{shown}</q> : <code translate="no">{shown}</code>}
      <button className={`button button-small ${primary ? "button-primary" : "button-secondary"}`} type="button" onClick={() => void copy()}>
        {state.is === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        {state.is === "copied" ? "Copied" : label}
        {name ? <>{" "}<span className="sr-only">“{name}”</span></> : null}
      </button>
      <p className={state.is === "blocked" ? "claude-copy-blocked" : "sr-only"} role="status">
        {state.is === "copied" ? "Copied." : state.is === "blocked" ? "Your browser did not let us copy it. Copy the selected text yourself." : ""}
      </p>
    </div>
  );
}

function KeyForm({ list, now, onMade, onUnsure }: {
  list: KeyList;
  now: number;
  onMade: (made: MadeKey) => void;
  /** Nobody can say whether the key was made, so the list has to. */
  onUnsure: () => void;
}) {
  const [label, setLabel] = useState(() => freeName(list.keys));
  const [access, setAccess] = useState<"change" | "look">("change");
  const [days, setDays] = useState(() => (list.days.includes(90) ? 90 : Math.min(...list.days)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const untilId = useId();

  async function make(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    const response = await fetch(KEYS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: label.trim(), canWrite: access === "change", days }),
      signal: timeLimit(),
    }).catch(() => null);
    const answer = await response?.json().catch(() => null) as { data?: MadeKey; error?: string } | null | undefined;
    setBusy(false);
    if (response?.ok && answer?.data?.token) {
      onMade(answer.data);
      return;
    }
    if (response && response.status >= 400 && response.status < 500) {
      setError(refusal(response.status, answer?.error, "Could not make the key. Check the name and try again."));
      return;
    }
    setError(`${response ? "Something went wrong" : "No answer came back"}, so the key may have been made without being shown to you. If there is a new one in the list below, end it and make another.`);
    onUnsure();
  }

  return (
    <form className="claude-form" onSubmit={(event) => void make(event)}>
      <label className="field">
        <span>Name of the key</span>
        <input value={label} minLength={2} maxLength={60} required autoComplete="off" onChange={(event) => setLabel(event.target.value)} />
      </label>
      <ChoiceCards
        legend="What may Claude do?"
        name="claude-access"
        value={access}
        options={[
          { value: "change", label: "Look and make changes", description: "It also makes, changes and sends things when you ask." },
          { value: "look", label: "Look only", description: "It answers your questions and changes nothing." },
        ]}
        onChange={setAccess}
      />
      <div className="claude-form-part">
        <label className="field">
          <span>How long the key works</span>
          <select value={days} aria-describedby={untilId} onChange={(event) => setDays(Number(event.target.value))}>
            {list.days.map((count) => <option key={count} value={count}>{count} days</option>)}
          </select>
        </label>
        <p id={untilId}>Until {formatDate(new Date(now + days * DAY_MS))}. After that you make a new one.</p>
      </div>
      <div className="claude-form-part">
        <p>With the key, Claude sees what you see in this workspace, messages and contacts included.</p>
        <button className="button button-primary" type="submit" disabled={busy}>{busy ? "Making…" : "Make a key"}</button>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    </form>
  );
}

/** A new key in place of the form, so that no second one is made over it. This is the one time that it can be shown. */
function KeyOnce({ made: { key, token }, address, hadOne, onDone }: {
  made: MadeKey;
  address: string;
  /** They made a key before, so Claude on this computer may still have it. */
  hadOne: boolean;
  onDone: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [asking, setAsking] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useUnsavedChangesGuard(!copied, "You have not copied your new key yet, and it is not shown again. Leave without it?");

  // Brings the start of this into view: the button that made the key was at the end of the form.
  useEffect(() => titleRef.current?.focus(), []);

  return (
    <div
      className="prefs-card claude-once"
      role="group"
      aria-labelledby="claude-once-title"
      onCopy={() => {
        // Selected and copied by hand.
        if (window.getSelection()?.toString().includes(token)) setCopied(true);
      }}
    >
      <div className="claude-once-head">
        <h4 id="claude-once-title" ref={titleRef} tabIndex={-1}>Your key is ready</h4>
        <p>
          It is in the command below. Copy it now, because it is not shown again. Treat it like a password: until <LocalTime value={key.expiresAt} dateOnly />,
          anybody who has it can {key.canWrite ? "work" : "look around"} in this workspace as you.
        </p>
      </div>
      <ol className="claude-steps">
        <li>
          <strong>Open the terminal, the window for typing commands</strong>
          <p>On a Mac, press Command and Space, type Terminal and press Enter. On Windows, press the Windows key and X, then choose Terminal or PowerShell.</p>
        </li>
        {hadOne ? (
          <li>
            <strong>Was Claude on this computer connected before?</strong>
            <p>Then paste this line first and press Enter, so that Claude forgets the old key. Not sure? Do it anyway: at worst it says that there was nothing to remove.</p>
            <CopyText text={FORGET_COMMAND} label="Copy line" />
          </li>
        ) : null}
        <li>
          <strong>Paste this command and press Enter</strong>
          <p>The terminal then says that it added linkar.</p>
          <CopyText text={connectCommand(address, token)} label="Copy command" primary={!copied} onCopied={() => setCopied(true)} />
        </li>
        <li>
          <strong>Type claude, press Enter, and ask</strong>
          <p>If Claude was open already, close it and start it again. A good first question: “Which automations do I have in Linkar?”</p>
        </li>
      </ol>
      {hadOne ? null : (
        <Disclosure summary="Does it say that linkar already exists?">
          <p>Then Claude on this computer has an older key, maybe of another workspace. Paste this line and press Enter, then paste the command again.</p>
          <CopyText text={FORGET_COMMAND} label="Copy line" />
        </Disclosure>
      )}
      <Disclosure summary="Using another app than Claude Code?">
        <p>Where the app asks for an address and a key, give it these.</p>
        <CopyText text={address} label="Copy address" />
        <CopyText text={token} label="Copy key" onCopied={() => setCopied(true)} />
      </Disclosure>
      {asking && !copied ? (
        <InlineConfirm
          label="Confirm closing without the key"
          message="You have not copied the key yet, and it is not shown again. If you close it now, end this key in the list below and make another."
          confirmLabel="Close without copying"
          cancelLabel="Keep it open"
          onConfirm={onDone}
          onCancel={() => setAsking(false)}
        />
      ) : (
        <button className={`button ${copied ? "button-primary" : "button-secondary"}`} type="button" onClick={() => (copied ? onDone() : setAsking(true))}>Done</button>
      )}
    </div>
  );
}

function KeyRow({ row, status, showOwner, onEnded, onGone }: {
  row: WorkspaceKeySummary;
  status: { tone: StatusTone; label: string };
  showOwner: boolean;
  onEnded: (key: WorkspaceKeySummary) => void;
  onGone: (message: string) => void;
}) {
  const [step, setStep] = useState<"idle" | "confirm" | "ending">("idle");
  const [error, setError] = useState("");
  // Most keys carry the same suggested name, so somebody else's is named with its owner.
  const name = row.owner.you ? row.label : `${row.label} of ${row.owner.email}`;

  async function end() {
    setStep("ending");
    setError("");
    try {
      const response = await fetch(`${KEYS_URL}/${encodeURIComponent(row.id)}`, { method: "DELETE", signal: timeLimit() });
      const answer = await response.json().catch(() => null) as { data?: WorkspaceKeySummary; error?: string } | null;
      setStep("idle");
      if (response.ok && answer?.data) {
        onEnded(answer.data);
        return;
      }
      const message = refusal(response.status, answer?.error, "Could not end the key, so it may still work. Try again in a moment.");
      if (response.status === 404) onGone(message);
      else setError(message);
    } catch (cause) {
      setStep("idle");
      setError(requestErrorMessage(cause, "No answer came back, so the key may still work"));
    }
  }

  return (
    <li className="prefs-row claude-key">
      <div className="prefs-row-copy">
        <strong>{row.label}</strong>
        <small>{row.canWrite ? "Look and make changes" : "Look only"}{showOwner ? `, ${row.owner.you ? "yours" : row.owner.email}` : ""}</small>
        <small>
          Made <LocalTime value={row.createdAt} dateOnly />
          {row.status === "ACTIVE" ? <>, works until <LocalTime value={row.expiresAt} dateOnly /></> : null}
          {row.status === "EXPIRED" ? <>, worked until <LocalTime value={row.expiresAt} dateOnly /></> : null}
          {row.status === "SIGNED_OUT" ? ", ended by signing out everywhere" : null}
          {row.lastUsedAt ? <>, last used <RelativeTime value={row.lastUsedAt} inline /></> : ", never used"}
        </small>
      </div>
      <div className="prefs-row-control">
        <StatusBadge tone={status.tone} label={status.label} />
        {row.status === "ACTIVE" ? (
          <button
            className="button button-ghost button-small prefs-danger-text"
            type="button"
            disabled={step === "ending"}
            aria-expanded={step !== "idle"}
            aria-label={`End ${name}`}
            onClick={() => setStep("confirm")}
          >
            End
          </button>
        ) : null}
      </div>
      {row.status === "ACTIVE" && step !== "idle" ? (
        <InlineConfirm
          label={`Confirm ending ${name}`}
          message={<>End <strong>{row.label}</strong>{row.owner.you ? null : <> of <strong>{row.owner.email}</strong></>}? Claude can no longer use this workspace with it, right away and for good.</>}
          confirmLabel="End key"
          busyLabel="Ending…"
          busy={step === "ending"}
          onConfirm={() => void end()}
          onCancel={() => setStep("idle")}
        />
      ) : null}
      {error ? <p className="form-error prefs-notice" role="alert">{error}</p> : null}
    </li>
  );
}
