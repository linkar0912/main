"use client";

import { Collapse } from "@/src/components/ui/collapse";
import { Check, Copy, Link as LinkIcon, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { InlineConfirm } from "./inline-confirm";
import { ErrorText } from "./error-text";
import { PlanNotice, useCanManage, usePlanRefusal } from "./plan-notice";
import { InlineContentSkeleton } from "./skeleton";
import { LocalRelativeTime, relativeTimeLabel } from "./workspace-primitives";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { timeLimit } from "@/src/lib/client/time-limit";

type Link = {
  id: string;
  slug: string;
  destination: string;
  expiresAt?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  conversionUrl?: string;
  notes?: string;
  createdAt: string;
  deletedAt?: string;
};

type Stats = {
  totalClicks: number;
  uniqueClicks: number;
  lastClickedAt?: string;
  topCountries: { country: string; count: number }[];
};

function formatWhen(value: string | undefined): string {
  if (!value) return "No clicks yet";
  return relativeTimeLabel(value);
}

/** "IN" -> "India"; falls back to the code where the runtime has no names. */
function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(["en-IN"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString("en-IN")} ${count === 1 ? one : many}`;
}

/** Slugs end up in a URL: letters, numbers and dashes read best. */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/i;

type FieldErrors = Partial<Record<"slug" | "destination" | "expiresAt", string>>;

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** "Campaign diwali_2026, from instagram (dm)" - the UTM tags in words. */
function tagLine(link: Link): string {
  const parts = [
    link.utmCampaign ? `campaign ${link.utmCampaign}` : "",
    link.utmSource ? `from ${link.utmSource}${link.utmMedium ? ` (${link.utmMedium})` : ""}` : "",
    link.expiresAt ? `${Date.parse(link.expiresAt) > Date.now() ? "expires" : "expired"} ${lowerFirst(relativeTimeLabel(link.expiresAt))}` : "",
  ].filter(Boolean);
  const text = parts.join(", ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "No tracking tags";
}

const PAGE_SIZE = 50;

type LinksPage = { data?: Link[]; total?: number; deletedCount?: number; error?: string };

async function fetchLinks(query: string): Promise<LinksPage & { data: Link[] }> {
  const response = await fetch(`/api/links?limit=${PAGE_SIZE}${query}`, { signal: timeLimit() });
  const payload = (await response.json().catch(() => ({}))) as LinksPage;
  if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not load tracked links"));
  return { ...payload, data: payload.data };
}

/** Adds a page after what is shown; a link made meanwhile shifts the pages, so one can come twice. */
function addPage(shown: Link[], page: Link[]): Link[] {
  const known = new Set(shown.map((link) => link.id));
  return [...shown, ...page.filter((link) => !known.has(link.id))];
}

function LinkStats({ entry }: { entry: Stats }) {
  return (
    <div className="tracked-link-stats">
      <span className="tracked-link-stat"><strong>{plural(entry.totalClicks, "click", "clicks")}</strong></span>
      <span className="tracked-link-stat"><strong>{plural(entry.uniqueClicks, "person", "people")}</strong></span>
      <span className="muted">{entry.lastClickedAt ? `Last click ${lowerFirst(formatWhen(entry.lastClickedAt))}` : formatWhen(undefined)}</span>
      {entry.topCountries.length > 0 && (
        <p className="muted activity-summary">
          Top countries: {entry.topCountries.map((country) => `${countryName(country.country)} (${country.count.toLocaleString("en-IN")})`).join(", ")}
        </p>
      )}
    </div>
  );
}

const EMPTY_FORM = {
  slug: "",
  destination: "",
  utmSource: "",
  utmMedium: "",
  utmCampaign: "",
  expiresAt: "",
  conversionUrl: "",
  notes: "",
};

/** "New tracked link" in search and the + menu (?new=link) opens the page with the form ready. */
function OpenNewLink({ onOpen }: { onOpen: () => void }) {
  const wanted = useSearchParams()?.get("new") === "link";
  useEffect(() => {
    if (!wanted) return;
    onOpen();
    // Gone from the address, so choosing it again opens the form again. Next
    // follows the change because the state is not its own.
    const url = new URL(window.location.href);
    url.searchParams.delete("new");
    window.history.replaceState(null, "", url);
  }, [wanted, onOpen]);
  return null;
}

export function TrackedLinksPanel() {
  const canManage = useCanManage();
  const refusal = usePlanRefusal("tracked_links");
  const [links, setLinks] = useState<Link[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState("");
  const [deletingId, setDeletingId] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [statsFor, setStatsFor] = useState<string | null>(null);
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [stats, setStats] = useState<Record<string, Stats>>({});
  const [formError, setFormError] = useState("");
  const [total, setTotal] = useState(0);
  const [deletedCount, setDeletedCount] = useState(0);
  /** Loaded when they are asked for; null while they are hidden. */
  const [deletedLinks, setDeletedLinks] = useState<Link[] | null>(null);
  const [loadingMore, setLoadingMore] = useState<"" | "links" | "deleted">("");
  const openForm = useCallback(() => {
    setShowForm(true);
    window.requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".tracked-link-form input")?.focus({ preventScroll: true }));
  }, []);

  useEffect(() => {
    let active = true;
    let cancelled = false;
    void (async () => {
      if (!cancelled) {
        setLoading(true);
        setLoadError("");
      }
      try {
        const page = await fetchLinks("");
        if (cancelled) return;
        if (!active) return;
        setLinks(page.data);
        setTotal(page.total ?? page.data.length);
        setDeletedCount(page.deletedCount ?? 0);
      } catch (caught: unknown) {
        if (!cancelled) setLoadError(requestErrorMessage(caught, "Could not load tracked links"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      active = false;
      cancelled = true;
    };
  }, [reloadKey]);

  // On a phone the field is far above the button. Going to it once its error is
  // on screen brings it into view, and a screen reader says what is wrong.
  useEffect(() => {
    const field = fieldErrors.slug ? "tracked-link-slug" : fieldErrors.destination ? "tracked-link-destination" : fieldErrors.expiresAt ? "tracked-link-expires" : "";
    if (field) document.getElementById(field)?.focus();
  }, [fieldErrors]);

  async function loadMore() {
    setError("");
    setLoadingMore("links");
    try {
      const page = await fetchLinks(`&offset=${links.length}`);
      setLinks((current) => addPage(current, page.data));
      setTotal(page.total ?? 0);
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not load tracked links"));
    } finally {
      setLoadingMore("");
    }
  }

  async function loadDeleted(shown: Link[] = []) {
    setError("");
    setLoadingMore("deleted");
    try {
      const page = await fetchLinks(`&deleted=1&offset=${shown.length}`);
      setDeletedLinks(addPage(shown, page.data));
      setDeletedCount(page.total ?? page.data.length);
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not load tracked links"));
    } finally {
      setLoadingMore("");
    }
  }

  async function createLink(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Each problem sits under its own field, where the eye already is.
    const slug = form.slug.trim().replace(/^\/?r\//, "");
    const nextErrors: FieldErrors = {};
    if (!slug) nextErrors.slug = "Give the link a short name, like summer-sale.";
    else if (!SLUG_PATTERN.test(slug)) nextErrors.slug = "Use only letters, numbers and dashes.";
    if (!form.destination.trim()) nextErrors.destination = "Add the page this link should open.";
    else if (!/^https?:\/\//i.test(form.destination.trim())) nextErrors.destination = "Start the address with https://, like https://example.com/sale.";
    // Written this way round, a date that cannot be read counts as wrong too.
    if (form.expiresAt && !(Date.parse(form.expiresAt) > Date.now())) nextErrors.expiresAt = "Choose a time in the future, or leave this empty.";
    setFormError("");
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setSaving(true);
    try {
      const response = await fetch("/api/links", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug,
          destination: form.destination.trim(),
          ...(form.utmSource.trim() ? { utmSource: form.utmSource.trim() } : {}),
          ...(form.utmMedium.trim() ? { utmMedium: form.utmMedium.trim() } : {}),
          ...(form.utmCampaign.trim() ? { utmCampaign: form.utmCampaign.trim() } : {}),
          ...(form.expiresAt ? { expiresAt: new Date(form.expiresAt).toISOString() } : {}),
          ...(form.conversionUrl.trim() ? { conversionUrl: form.conversionUrl.trim() } : {}),
          ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as { data?: Link; error?: string };
      if (response.status === 409) {
        setFieldErrors({ slug: payload.error ?? "That short link is already taken. Choose another name." });
        return;
      }
      if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload, "Could not create the link"));
      const created = payload.data;
      setLinks((current) => [created, ...current]);
      setTotal((count) => count + 1);
      // A name that was deleted earlier comes back with its clicks.
      if (deletedCount > 0) {
        setDeletedLinks(null);
        void fetchLinks("").then((page) => setDeletedCount(page.deletedCount ?? 0)).catch(() => undefined);
      }
      setForm(EMPTY_FORM);
      setFieldErrors({});
      setShowForm(false);
    } catch (caught) {
      setFormError(requestErrorMessage(caught, "Could not create the link"));
    } finally {
      setSaving(false);
    }
  }

  async function loadStats(slug: string) {
    setError("");
    try {
      const response = await fetch(`/api/links/${encodeURIComponent(slug)}/stats`, { signal: timeLimit() });
      const payload = (await response.json().catch(() => ({}))) as { data?: Stats; error?: string };
      if (!response.ok || !payload.data) throw new Error(toReadableApiError(payload.error, "Could not load stats"));
      setStats((current) => ({ ...current, [slug]: payload.data! }));
      setStatsFor(slug);
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not load stats"));
    }
  }

  async function removeLink(id: string, slug: string) {
    setError("");
    setDeletingId(id);
    try {
      // The API addresses links by slug (/api/links/[slug]); sending the id
      // made every delete fail with "link not found".
      const response = await fetch(`/api/links/${encodeURIComponent(slug)}`, { method: "DELETE" });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(toReadableApiError(payload, "Could not delete the link"));
      }
      setLinks((current) => current.filter((link) => link.id !== id));
      setTotal((count) => Math.max(0, count - 1));
      setDeletedCount((count) => count + 1);
      setDeletedLinks(null);
      setConfirmDeleteId("");
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not delete the link"));
    } finally {
      setDeletingId("");
    }
  }

  return (
    <div className="tracked-links-stack">
      <Suspense fallback={null}><OpenNewLink onOpen={openForm} /></Suspense>
      <div className="surface-head">
        <div className="surface-head-copy">
          <h2 id="tracked-links-heading">Tracked links</h2>
          <p>Short links that count clicks and tag where visitors came from.</p>
        </div>
        {refusal ? null : <button
          type="button"
          className="button button-secondary button-small"
          onClick={() => { setShowForm((value) => !value); setFieldErrors({}); setFormError(""); }}
          aria-expanded={showForm}
        >
          {showForm ? "Cancel" : (<><Plus size={14} aria-hidden /> New link</>)}
        </button>}
      </div>
      <div className="surface-body">
      {error && <p className="form-error" role="alert"><ErrorText>{error}</ErrorText></p>}
      {refusal ? <PlanNotice refusal={refusal} /> : null}
      <Collapse open={showForm && !refusal}>{showForm && !refusal && (
        <form className="tracked-link-form" onSubmit={createLink} noValidate>
          <div className="field-grid">
            <div className="field">
              <label htmlFor="tracked-link-slug">Short link</label>
              <span className={`tracked-link-slug-input${fieldErrors.slug ? " has-error" : ""}`}>
                <span className="tracked-link-slug-prefix" aria-hidden>/r/</span>
                <input
                  id="tracked-link-slug"
                  value={form.slug}
                  onChange={(event) => setForm((current) => ({ ...current, slug: event.target.value }))}
                  placeholder="summer-sale"
                  maxLength={41}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={fieldErrors.slug ? true : undefined}
                  aria-describedby={fieldErrors.slug ? "tracked-link-slug-error" : undefined}
                  required
                />
              </span>
              {fieldErrors.slug ? <small className="field-error" id="tracked-link-slug-error">{fieldErrors.slug}</small> : null}
            </div>
            <div className="field">
              <label htmlFor="tracked-link-destination">Opens this page</label>
              <input
                id="tracked-link-destination"
                value={form.destination}
                onChange={(event) => setForm((current) => ({ ...current, destination: event.target.value }))}
                placeholder="https://example.com/sale"
                inputMode="url"
                autoCapitalize="none"
                autoComplete="url"
                aria-invalid={fieldErrors.destination ? true : undefined}
                aria-describedby={fieldErrors.destination ? "tracked-link-destination-error" : undefined}
                required
                type="url"
              />
              {fieldErrors.destination ? <small className="field-error" id="tracked-link-destination-error">{fieldErrors.destination}</small> : null}
            </div>
          </div>
          <div className="field-grid tracked-link-tags">
            <label className="field">
              <span>Source tag</span>
              <input
                value={form.utmSource}
                onChange={(event) => setForm((current) => ({ ...current, utmSource: event.target.value }))}
                placeholder="instagram"
              />
            </label>
            <label className="field">
              <span>Medium tag</span>
              <input
                value={form.utmMedium}
                onChange={(event) => setForm((current) => ({ ...current, utmMedium: event.target.value }))}
                placeholder="dm"
              />
            </label>
            <label className="field">
              <span>Campaign tag</span>
              <input
                value={form.utmCampaign}
                onChange={(event) => setForm((current) => ({ ...current, utmCampaign: event.target.value }))}
                placeholder="summer"
              />
            </label>
          </div>
          <div className="field-grid">
            <div className="field">
              <label htmlFor="tracked-link-expires">Expires at (optional)</label>
              <input
                id="tracked-link-expires"
                value={form.expiresAt}
                onChange={(event) => setForm((current) => ({ ...current, expiresAt: event.target.value }))}
                aria-invalid={fieldErrors.expiresAt ? true : undefined}
                aria-describedby={fieldErrors.expiresAt ? "tracked-link-expires-error" : undefined}
                type="datetime-local"
              />
              {fieldErrors.expiresAt ? <small className="field-error" id="tracked-link-expires-error">{fieldErrors.expiresAt}</small> : null}
            </div>
            <label className="field">
              <span>Conversion URL (optional)</span>
              <input
                value={form.conversionUrl}
                onChange={(event) => setForm((current) => ({ ...current, conversionUrl: event.target.value }))}
                placeholder="https://example.com/conversions"
                inputMode="url"
                autoCapitalize="none"
                type="url"
              />
            </label>
          </div>
          <label className="field">
            <span>Notes (optional)</span>
            <input
              value={form.notes}
              onChange={(event) => setForm((current) => ({ ...current, notes: event.target.value }))}
              placeholder="Promo for the July campaign"
              maxLength={240}
            />
          </label>
          {formError ? <p className="form-error" role="alert">{formError}</p> : null}
          <div className="tracked-link-form-actions">
            <button type="submit" className="button button-primary" disabled={saving}>
              {saving ? "Creating…" : "Create link"}
            </button>
          </div>
        </form>
      )}</Collapse>
      {loading ? (
        <InlineContentSkeleton label="Loading tracked links" rows={3} />
      ) : loadError ? (
        <div className="panel-state" role="alert">
          <p>{loadError}</p>
          <button className="button button-secondary button-small" type="button" onClick={() => setReloadKey((key) => key + 1)}>
            <RefreshCw size={15} aria-hidden /> Try again
          </button>
        </div>
      ) : links.length === 0 ? refusal ? null : (
        <p className="all-clear is-neutral">
          <LinkIcon size={15} aria-hidden /> No tracked links yet. Create one to count clicks from your DMs.
        </p>
      ) : (
        <ul className="tracked-link-list">
          {links.map((link) => {
            const statsEntry = stats[link.slug];
            return (
              <li key={link.id} className="tracked-link-row">
                <div className="tracked-link-copy">
                  <strong>/r/{link.slug}</strong>
                  <span className="tracked-link-destination" title={link.destination}>{link.destination}</span>
                  <small>{tagLine(link)}. Created <LocalRelativeTime value={link.createdAt} inline /></small>
                </div>
                <div className="tracked-link-actions">
                  <button
                    className="button button-ghost button-small"
                    type="button"
                    onClick={() => {
                      // Confirm the copy; clipboard access can be blocked, so
                      // say so instead of failing silently.
                      navigator.clipboard.writeText(`${window.location.origin}/r/${link.slug}`)
                        .then(() => {
                          setCopiedSlug(link.slug);
                          window.setTimeout(() => setCopiedSlug((current) => (current === link.slug ? null : current)), 2000);
                        })
                        .catch(() => setError(`Couldn't copy - the link is ${window.location.origin}/r/${link.slug}`));
                    }}
                  >
                    {copiedSlug === link.slug ? <><Check size={14} aria-hidden /> Copied</> : <><Copy size={14} aria-hidden /> Copy URL</>}
                  </button>
                  <button
                    className="button button-ghost button-small"
                    type="button"
                    onClick={() => void loadStats(link.slug)}
                    aria-expanded={statsFor === link.slug}
                  >
                    {statsFor === link.slug ? "Refresh stats" : "View stats"}
                  </button>
                  {canManage ? <button
                    className="button button-ghost button-small tracked-link-delete"
                    type="button"
                    onClick={() => setConfirmDeleteId(link.id)}
                    aria-label={`Delete /r/${link.slug}`}
                    aria-expanded={confirmDeleteId === link.id}
                  >
                    <Trash2 size={14} aria-hidden /> Delete
                  </button> : null}
                </div>
                {confirmDeleteId === link.id ? (
                  <InlineConfirm
                    label={`Confirm deleting /r/${link.slug}`}
                    message={<>Delete <strong>/r/{link.slug}</strong>? The short link stops working. Its clicks stay under “Deleted links”, and nobody else can take its name.</>}
                    confirmLabel="Delete link"
                    busyLabel="Deleting…"
                    busy={deletingId === link.id}
                    onConfirm={() => void removeLink(link.id, link.slug)}
                    onCancel={() => setConfirmDeleteId("")}
                  />
                ) : null}
                <Collapse open={Boolean(statsFor === link.slug && statsEntry)}>{statsFor === link.slug && statsEntry && <LinkStats entry={statsEntry} />}</Collapse>
              </li>
            );
          })}
        </ul>
      )}
      {!loading && !loadError && links.length < total ? (
        <button className="button button-secondary button-small" type="button" disabled={loadingMore !== ""} onClick={() => void loadMore()}>
          {loadingMore === "links" ? "Loading…" : `Load more (showing ${links.length.toLocaleString("en-IN")} of ${total.toLocaleString("en-IN")})`}
        </button>
      ) : null}
      {!loading && !loadError && deletedCount > 0 ? (
        <button
          className="button button-ghost button-small"
          type="button"
          aria-expanded={deletedLinks !== null}
          disabled={loadingMore !== ""}
          onClick={() => { if (deletedLinks) setDeletedLinks(null); else void loadDeleted(); }}
        >
          {deletedLinks ? "Hide deleted links" : `Deleted links (${deletedCount.toLocaleString("en-IN")})`}
        </button>
      ) : null}
      {deletedLinks ? (
        <>
          <ul className="tracked-link-list" aria-label="Deleted links">
            {deletedLinks.map((link) => (
              <li key={link.id} className="tracked-link-row">
                <div className="tracked-link-copy">
                  <strong>/r/{link.slug}</strong>
                  <span className="tracked-link-destination" title={link.destination}>{link.destination}</span>
                  <small>Deleted{link.deletedAt ? <> <LocalRelativeTime value={link.deletedAt} inline /></> : null}. It no longer opens. Create it again to use the name.</small>
                </div>
                <div className="tracked-link-actions">
                  <button
                    className="button button-ghost button-small"
                    type="button"
                    onClick={() => void loadStats(link.slug)}
                    aria-expanded={statsFor === link.slug}
                    aria-label={`View stats for deleted link /r/${link.slug}`}
                  >
                    View stats
                  </button>
                </div>
                <Collapse open={Boolean(statsFor === link.slug && stats[link.slug])}>{statsFor === link.slug && stats[link.slug] && <LinkStats entry={stats[link.slug]} />}</Collapse>
              </li>
            ))}
          </ul>
          {deletedLinks.length < deletedCount ? (
            <button className="button button-secondary button-small" type="button" disabled={loadingMore !== ""} onClick={() => void loadDeleted(deletedLinks)}>
              {loadingMore === "deleted" ? "Loading…" : `Load more (showing ${deletedLinks.length.toLocaleString("en-IN")} of ${deletedCount.toLocaleString("en-IN")})`}
            </button>
          ) : null}
        </>
      ) : null}
      </div>
    </div>
  );
}
