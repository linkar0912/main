"use client";

import { Presence } from "@/src/components/ui/use-presence";
import { useCallback, useMemo, useState } from "react";
import { KeyRound, Mail, Plus, Trash2 } from "lucide-react";

import { PageHeader } from "@/src/components/page-header";
import { StatusBadge } from "@/src/components/ui/status-badge";
import type { AdminMcpKeySummary } from "@/src/lib/admin/mcp/keys";
import { AdminMcpKeysPanel } from "./admin-mcp-keys-panel";
import { encodeAdminReason } from "./shared/admin-request";
import { AdminDialog } from "./shared/admin-dialog";
import { ReasonField } from "./shared/reason-dialog";

type Factor = {
  id: string;
  friendlyName: string;
  factorType: string;
  status: "verified" | "unverified";
};

export type AdminSecurityScreenState = {
  aal: "aal1" | "aal2";
  nextAal: "aal1" | "aal2";
  factors: Factor[];
  /** The first app can only be added after opening a link from an email. */
  proofNeeded?: boolean;
};

type Enrollment = {
  factorId: string;
  friendlyName?: string;
  qrCode: string;
  secret: string;
  uri: string;
  /** A backup factor is added from an AAL2 session and does not redirect. */
  backup: boolean;
};

type Removal = {
  factor: Factor;
  token: string;
  confirmationPhrase: string;
  confirmation: string;
  reason: string;
};

const ERROR_MESSAGES: Record<string, string> = {
  email_proof_required: "It is too long since you opened the link. Ask for a new link, then set up your app within 30 minutes.",
  forbidden: "This account is not allowed into the owner console.",
  invalid_mfa_code: "That code was not accepted. Wait for a fresh code and try again.",
  invalid_request: "Check the form and try again.",
  last_verified_factor: "Add and verify a backup app before removing this one.",
  proof_email_not_sent: "The email could not be sent just now. Try again in a few minutes.",
  too_many_emails: "That is a lot of emails in a short time. Use the newest one, or wait 15 minutes.",
  mfa_provider_error: "Two-factor sign-in is temporarily unavailable. Your security settings were not changed.",
  security_operation_failed: "That could not be completed. Try again.",
};

function idempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `security-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  // An outage page is not JSON; treat it as an empty body so the caller reports a safe message.
  return await response.json().catch(() => ({})) as Record<string, unknown>;
}

function CodeField({ code, onCodeChange, autoFocus = false }: { code: string; onCodeChange: (code: string) => void; autoFocus?: boolean }) {
  return (
    <label className="field">
      <span>Six-digit verification code</span>
      <input
        value={code}
        onChange={(event) => onCodeChange(event.target.value.replace(/\D/g, "").slice(0, 6))}
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        autoFocus={autoFocus}
      />
    </label>
  );
}

/**
 * The enrollment QR as an image source. auth-js already returns a data URI
 * ("data:image/svg+xml;utf-8,<svg..."), and prefixing it again made the image
 * fail to load. Raw SVG markup is encoded so it can never be read as markup.
 */
function qrCodeImageSource(qrCode: string): string {
  return qrCode.startsWith("data:") ? qrCode : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrCode)}`;
}

function EnrollmentForm({
  enrollment,
  code,
  busy,
  submitLabel,
  onCodeChange,
  onSubmit,
  onCancel,
}: {
  enrollment: Enrollment;
  code: string;
  busy: boolean;
  submitLabel: string;
  onCodeChange: (code: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  onCancel?: () => void;
}) {
  return (
    <form className="admin-enrollment" onSubmit={onSubmit}>
      <div className="admin-qr-frame">
        {/* An <img> never runs script from its source, whatever the SVG holds. */}
        {/* eslint-disable-next-line @next/next/no-img-element -- ephemeral data URI cannot use the image optimizer */}
        <img
          src={qrCodeImageSource(enrollment.qrCode)}
          alt="Linkar authenticator QR code"
        />
      </div>
      <div className="admin-form">
        <p className="admin-hint">Can’t scan it? Type this key into the app instead:</p>
        <code className="admin-secret">{enrollment.secret}</code>
        <CodeField code={code} onCodeChange={onCodeChange} />
        <div className="admin-actions">
          {onCancel ? (
            <button className="button button-secondary" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
          ) : null}
          <button className="button button-primary" type="submit" disabled={busy || !/^\d{6}$/.test(code)}>
            {submitLabel}
          </button>
        </div>
      </div>
    </form>
  );
}

function messageFor(error: unknown): string {
  const code = typeof error === "string" ? error : "security_operation_failed";
  return ERROR_MESSAGES[code] ?? ERROR_MESSAGES.security_operation_failed;
}

export function AdminSecurityScreen({
  ownerEmail,
  initialSecurity,
  mcpKeys,
  mcpUrl,
  onVerified = (path) => window.location.assign(path),
}: {
  ownerEmail: string;
  initialSecurity: AdminSecurityScreenState;
  /** Loaded only for an AAL2 session (null when loading failed); keys can be managed from nowhere else. */
  mcpKeys?: AdminMcpKeySummary[] | null;
  mcpUrl?: string;
  onVerified?: (path: string) => void;
}) {
  const [security, setSecurity] = useState<AdminSecurityScreenState>(initialSecurity);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [code, setCode] = useState("");
  const [removal, setRemoval] = useState<Removal | null>(null);
  // Which verified app the AAL1 code comes from. Null means the first one.
  const [selectedFactorId, setSelectedFactorId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [linkSent, setLinkSent] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/security", { cache: "no-store" });
      const body = await readJson(response);
      if (!response.ok) throw body.error;
      const state = (body.data ?? initialSecurity) as AdminSecurityScreenState;
      setSecurity(state);
      return state;
    } catch (caught) {
      setError(messageFor(caught));
      return null;
    }
  }, [initialSecurity]);

  const post = useCallback(async (body: Record<string, unknown>, reason: string) => {
    const response = await fetch("/api/admin/security", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-admin-reason": encodeAdminReason(reason),
        "idempotency-key": idempotencyKey(),
      },
      body: JSON.stringify(body),
    });
    const payload = await readJson(response);
    if (!response.ok) throw payload.error;
    return payload.data as Record<string, unknown>;
  }, []);

  const verifiedFactors = useMemo(
    () => security?.factors.filter((factor) => factor.status === "verified") ?? [],
    [security],
  );
  const verified = security.aal === "aal2";
  const challengeFactor = verifiedFactors.find((factor) => factor.id === selectedFactorId) ?? verifiedFactors[0];

  /** Shows what went wrong. A link opened too long ago has to be asked for again. */
  function fail(caught: unknown) {
    setError(messageFor(caught));
    if (caught !== "email_proof_required") return;
    setEnrollment(null);
    setSecurity((current) => ({ ...current, proofNeeded: true }));
  }

  async function emailLink() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await post({ action: "email_proof" }, "Email a link before the first authenticator");
      setLinkSent(true);
      setNotice(`We sent a link to ${ownerEmail}. Open it in this browser. The email is about a new password, but yours stays as it is.`);
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  async function checkLink() {
    setBusy(true);
    setError(null);
    const state = await load();
    if (state?.proofNeeded) setError("The link has not been opened in this browser yet, or more than 30 minutes ago.");
    else if (state) setNotice(null);
    setBusy(false);
  }

  async function beginEnrollment(backup = false) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = await post({ action: "enroll" }, backup ? "Add backup owner MFA factor" : "Enroll owner MFA");
      setEnrollment({ ...(data as Omit<Enrollment, "backup">), backup });
      setCode("");
    } catch (caught) {
      fail(caught);
    } finally {
      setBusy(false);
    }
  }

  async function verifyEnrollment(event: React.FormEvent) {
    event.preventDefault();
    const factorId = enrollment?.factorId ?? challengeFactor?.id;
    if (!factorId || !/^\d{6}$/.test(code)) return;
    setBusy(true);
    setError(null);
    try {
      const data = await post(
        { action: "verify", factorId, code },
        enrollment?.backup ? "Verify backup owner MFA factor" : "Verify owner MFA",
      );
      if (enrollment?.backup) {
        // The session is already AAL2; stay here and show the new inventory.
        const name = enrollment.friendlyName ?? "authenticator";
        setEnrollment(null);
        setCode("");
        await load();
        setNotice(`Backup app ${name} verified.`);
        return;
      }
      onVerified(typeof data.redirectTo === "string" ? data.redirectTo : "/admin");
    } catch (caught) {
      fail(caught);
    } finally {
      setBusy(false);
    }
  }

  async function prepareRemoval(factor: Factor) {
    setBusy(true);
    setError(null);
    try {
      const data = await post(
        { action: "prepare_unenroll", factorId: factor.id },
        `Prepare removal of MFA factor ${factor.friendlyName}`,
      );
      setRemoval({
        factor,
        token: String(data.token),
        confirmationPhrase: String(data.confirmationPhrase),
        confirmation: "",
        reason: "",
      });
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  async function removeFactor() {
    if (!removal || removal.confirmation !== removal.confirmationPhrase || removal.reason.trim().length < 3) return;
    setBusy(true);
    setError(null);
    try {
      await post({
        action: "unenroll",
        factorId: removal.factor.id,
        confirmation: removal.confirmation,
        challengeToken: removal.token,
      }, removal.reason.trim());
      setRemoval(null);
      await load();
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page-wrap admin-page is-narrow">
      <PageHeader
        title="Your security"
        description="Two-factor sign-in protects every admin action."
        actions={<StatusBadge tone={verified ? "success" : "warning"} label={verified ? "Two-factor verified" : "Two-factor needed"} />}
      />

      {error && !removal ? <p className="form-error admin-message" role="alert">{error}</p> : null}
      {notice ? <p className="form-success admin-message" role="status">{notice}</p> : null}

      {!verified ? (
        <section className="admin-card" aria-labelledby="verify-title">
          <div className="admin-card-head">
            <div>
              <h2 id="verify-title">{verifiedFactors.length > 0 ? "Verify your authenticator" : "Set up two-factor sign-in"}</h2>
              <p>
                {verifiedFactors.length > 1
                  ? "Choose the authenticator app you have with you, then enter a fresh six-digit code from it."
                  : verifiedFactors.length > 0
                    ? `Enter a fresh six-digit code from ${challengeFactor?.friendlyName ?? "your authenticator app"}.`
                    : security.proofNeeded
                      ? `You need an authenticator app before you can use the owner console. First, confirm it’s you: we email a link to ${ownerEmail}.`
                      : "You need an authenticator app before you can use the owner console. Add Linkar to it, then enter one fresh six-digit code."}
              </p>
            </div>
          </div>

          {verifiedFactors.length > 0 ? (
            <form className="admin-form" onSubmit={verifyEnrollment}>
              {verifiedFactors.length > 1 ? (
                <fieldset className="admin-segmented">
                  <legend>Authenticator app</legend>
                  {verifiedFactors.map((factor) => (
                    <label key={factor.id}>
                      <input
                        type="radio"
                        name="mfa-factor"
                        value={factor.id}
                        checked={factor.id === challengeFactor?.id}
                        disabled={busy}
                        onChange={() => setSelectedFactorId(factor.id)}
                      />
                      {factor.friendlyName}
                    </label>
                  ))}
                </fieldset>
              ) : null}
              <CodeField code={code} onCodeChange={setCode} autoFocus />
              <div className="admin-actions">
                <button className="button button-primary" type="submit" disabled={busy || !/^\d{6}$/.test(code)}>
                  Verify and open admin
                </button>
              </div>
            </form>
          ) : security.proofNeeded && !enrollment ? (
            <div className="admin-actions">
              <button className={`button ${linkSent ? "button-secondary" : "button-primary"}`} type="button" disabled={busy} onClick={() => void emailLink()}>
                <Mail size={16} aria-hidden /> {linkSent ? "Send another link" : "Email me a link"}
              </button>
              {linkSent ? (
                <button className="button button-primary" type="button" disabled={busy} onClick={() => void checkLink()}>I opened the link</button>
              ) : null}
            </div>
          ) : !enrollment ? (
            <div className="admin-actions">
              <button className="button button-primary" type="button" disabled={busy} onClick={() => void beginEnrollment()}>
                <KeyRound size={16} aria-hidden /> Set up authenticator
              </button>
            </div>
          ) : (
            <EnrollmentForm
              enrollment={enrollment}
              code={code}
              busy={busy}
              submitLabel="Verify and open admin"
              onCodeChange={setCode}
              onSubmit={verifyEnrollment}
            />
          )}
        </section>
      ) : null}

      {security.factors.length > 0 ? (
        <section className="admin-card" aria-labelledby="apps-title">
          <div className="admin-card-head">
            <div>
              <h2 id="apps-title">Authenticator apps</h2>
              <p>Keep a backup app so you can still get in if you lose a phone.</p>
            </div>
            {verified && !enrollment ? (
              <button className="button button-secondary button-small" type="button" disabled={busy} onClick={() => void beginEnrollment(true)}>
                <Plus size={15} aria-hidden /> Add a backup app
              </button>
            ) : null}
          </div>
          {verified && enrollment?.backup ? (
            <div className="admin-form is-full">
              <p className="admin-hint">
                Scan this code with your second authenticator app{enrollment.friendlyName ? ` (${enrollment.friendlyName})` : ""}, then enter one fresh six-digit code from it.
              </p>
              <EnrollmentForm
                enrollment={enrollment}
                code={code}
                busy={busy}
                submitLabel="Verify backup app"
                onCodeChange={setCode}
                onSubmit={verifyEnrollment}
                onCancel={() => { setEnrollment(null); setCode(""); }}
              />
            </div>
          ) : null}
          <ul className="admin-list">
            {security.factors.map((factor) => (
              <li key={factor.id}>
                <span className="admin-list-main">
                  <strong>{factor.friendlyName}</strong>
                  <span className="cell-meta">{factor.factorType === "totp" ? "Authenticator app" : factor.factorType}</span>
                </span>
                <span className="admin-list-side">
                  <StatusBadge tone={factor.status === "verified" ? "success" : "neutral"} label={factor.status === "verified" ? "Verified" : "Not verified"} />
                  {factor.status === "verified" && verifiedFactors.length > 1 ? (
                    <button className="button button-ghost button-small" type="button" disabled={busy} aria-label={`Remove ${factor.friendlyName}`} onClick={() => void prepareRemoval(factor)}>
                      <Trash2 size={15} aria-hidden /> Remove
                    </button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {verified && mcpKeys !== undefined && mcpUrl ? <AdminMcpKeysPanel initialKeys={mcpKeys} mcpUrl={mcpUrl} /> : null}

      <section className="admin-card" aria-label="Owner identity">
        <div className="admin-card-head">
          <div>
            <h2>Signed in as {ownerEmail}</h2>
            <p>Only allowlisted owner accounts can open this console. Access is checked against your account, not just the email address.</p>
          </div>
        </div>
      </section>

      <Presence>{removal ? (
        <AdminDialog
          title={`Remove ${removal.factor.friendlyName}`}
          busy={busy}
          onClose={() => setRemoval(null)}
          onSubmit={() => void removeFactor()}
          footer={(
            <>
              <button className="button button-ghost" type="button" disabled={busy} onClick={() => setRemoval(null)}>Cancel</button>
              <button className="button button-danger" type="submit" disabled={busy || removal.reason.trim().length < 3 || removal.confirmation !== removal.confirmationPhrase}>
                {busy ? "Working…" : "Remove app"}
              </button>
            </>
          )}
        >
          <p className="admin-dialog-intro">You will no longer be able to sign in with this app. Your other verified app stays.</p>
          {error ? <p className="form-error admin-message" role="alert">{error}</p> : null}
          <ReasonField value={removal.reason} onChange={(reason) => setRemoval({ ...removal, reason })} rows={2} />
          <label className="field">
            <span>Type <code className="admin-phrase">{removal.confirmationPhrase}</code> to confirm</span>
            <input value={removal.confirmation} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setRemoval({ ...removal, confirmation: event.target.value })} />
          </label>
        </AdminDialog>
      ) : null}</Presence>
    </main>
  );
}
