"use client";

import { ArrowRight, Check, Film, RefreshCw } from "lucide-react";
import { InstagramGlyph } from "./instagram-glyph";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { fetchMedia, mediaPageUrl } from "@/src/lib/client/media-pages";
import { getInstagramConnections, peekInstagramConnections, type InstagramConnectionSummary } from "@/src/lib/client/workspace-data";
import { basicAutomationTemplates } from "@/src/lib/automation/templates";
import { Field } from "./automation-builder/wizard";
import { useAutomations } from "./automation-list";
import { PlanNotice, usePlanRefusal } from "./plan-notice";
import { QuickReelsContentSkeleton } from "./skeleton";
import { PageHeader } from "./page-header";
import { prefersReducedMotion } from "./ui/use-presence";
import { formatDate as formatDateLabel } from "@/src/lib/format-date";

type QuickMedia = {
  id: string;
  caption?: string;
  mediaType: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM";
  mediaProductType?: "AD" | "FEED" | "REELS" | "STORY";
  permalink: string;
  mediaUrl?: string;
  thumbnailUrl?: string;
  timestamp: string;
};

type MediaPage = {
  data?: QuickMedia[];
  paging?: { after?: string };
  error?: string;
};

const REELS_FRESH_FOR_MS = 120_000;
/** How many pages of 25 posts one look goes through. */
const PAGES_PER_LOOK = 5;
/** /api/meta/media answers 409 when no Instagram account is connected: a setup
 * step, not a failure, so it gets its own calm "connect" state. */
const NOT_CONNECTED = "not_connected";
/** What was found last, per account. */
const reelsCache = new Map<string, { data: QuickMedia[]; after?: string; fetchedAt: number; fetcher: typeof fetch }>();
function readReelsCache(accountId: string) {
  const cached = reelsCache.get(accountId);
  return cached?.fetcher === fetch ? cached : undefined;
}

const commentTemplates = basicAutomationTemplates.filter(
  (template) => template.provider === "INSTAGRAM" && template.surface === "COMMENT",
);

function reelName(reel: QuickMedia): string {
  return reel.caption?.trim() || "Untitled Reel";
}

function formatDate(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "Recent Reel";
  // Same en-IN "7 Oct 2026" as every other workspace date.
  return formatDateLabel(date);
}

/** The published Reels of one account; the screen starts it afresh for another one. */
function ReelChoice({ accountId, selectedId, onSelect }: { accountId: string; selectedId: string; onSelect: (id: string) => void }) {
  const [reels, setReels] = useState<QuickMedia[]>(() => readReelsCache(accountId)?.data ?? []);
  const [cursor, setCursor] = useState<string | undefined>(() => readReelsCache(accountId)?.after);
  const [loading, setLoading] = useState(() => !readReelsCache(accountId));
  const [loadingMore, setLoadingMore] = useState(false);
  const [reachedEnd, setReachedEnd] = useState(false);
  const [error, setError] = useState("");

  /**
   * Instagram mixes Reels with photos and carousels, and hands out a next-page
   * cursor even when nothing is left. So one look goes on until a Reel turns up
   * or the posts run out, a few pages at most.
   */
  const lookForReels = useCallback(async (from?: string, signal?: AbortSignal) => {
    let after = from;
    let found: QuickMedia[] = [];
    for (let page = 0; page < PAGES_PER_LOOK && found.length === 0 && (page === 0 || after); page += 1) {
      const { ok, status, payload } = await fetchMedia<MediaPage>(mediaPageUrl(accountId, after), signal);
      if (status === 409) throw new Error(NOT_CONNECTED);
      if (!ok) throw new Error(toReadableApiError(payload.error, "Could not load your Reels"));
      if (signal?.aborted) return;
      found = (payload.data ?? []).filter((media) => media.mediaProductType === "REELS");
      after = payload.paging?.after;
    }
    if (!from) reelsCache.set(accountId, { data: found, after, fetchedAt: Date.now(), fetcher: fetch });
    setReels((current) => {
      const fresh = new Set(found.map((reel) => reel.id));
      const others = current.filter((reel) => !fresh.has(reel.id));
      // A Reel published since the last look goes first, an older page last.
      return from ? [...others, ...found] : [...found, ...others];
    });
    setCursor(after);
    setReachedEnd(found.length === 0 && !after);
    setError("");
  }, [accountId]);

  useEffect(() => {
    const cached = readReelsCache(accountId);
    if (cached && Date.now() - cached.fetchedAt < REELS_FRESH_FOR_MS) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void lookForReels(undefined, controller.signal)
        .catch((caught: unknown) => {
          if (!controller.signal.aborted) setError(requestErrorMessage(caught, "Could not load your Reels"));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [accountId, lookForReels]);

  async function retry() {
    setLoading(true);
    setError("");
    setReels([]);
    try {
      await lookForReels();
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not load your Reels"));
    } finally {
      setLoading(false);
    }
  }

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      await lookForReels(cursor);
    } catch (caught) {
      setError(requestErrorMessage(caught, "Could not load more Reels"));
    } finally {
      setLoadingMore(false);
    }
  }

  return loading && reels.length === 0 ? (
    <QuickReelsContentSkeleton />
  ) : error === NOT_CONNECTED && reels.length === 0 ? (
    <div className="empty-state quick-empty">
      <InstagramGlyph size={24} />
      <h3>Connect Instagram to see your Reels</h3>
      <p>Quick automation starts from a Reel you’ve published, so Linkar needs your Instagram account first.</p>
      <Link className="button button-primary" href="/settings">Connect Instagram</Link>
    </div>
  ) : error && reels.length === 0 ? (
    <div className="empty-state quick-empty">
      <Film size={24} />
      <h3>Your Reels didn’t load</h3>
      <p>{error}</p>
      <div className="empty-actions">
        <button type="button" className="button button-primary" onClick={() => void retry()}><RefreshCw size={15} aria-hidden /> Try again</button>
        <Link className="button button-secondary" href="/settings">Check Instagram connection</Link>
      </div>
    </div>
  ) : reels.length === 0 && cursor ? (
    <div className="empty-state quick-empty">
      <Film size={24} />
      <h3>No Reels among your newest posts</h3>
      <p>Your older posts may have some.</p>
      <button type="button" className="button button-primary" disabled={loadingMore} onClick={() => void loadMore()}>
        {loadingMore ? "Looking…" : "Look further back"}
      </button>
    </div>
  ) : reels.length === 0 ? (
    <div className="empty-state quick-empty">
      <Film size={24} />
      <h3>No published Reels yet</h3>
      <p>Publish a Reel on the connected Instagram account, then come back here.</p>
      <Link className="button button-secondary" href="/settings">Check Instagram connection</Link>
    </div>
  ) : (
    <>
      <div className="quick-reel-grid">
        {reels.map((reel) => {
          const selected = selectedId === reel.id;
          const title = reelName(reel);
          const thumbnail = reel.thumbnailUrl ?? reel.mediaUrl;
          return (
            <button
              type="button"
              className={`quick-reel-card${selected ? " is-selected" : ""}`}
              aria-label={`Select Reel ${title}`}
              title={title}
              aria-pressed={selected}
              key={reel.id}
              onClick={() => onSelect(reel.id)}
            >
              <span className="quick-reel-thumb">
                {thumbnail
                  ? <img src={thumbnail} alt="" /> // eslint-disable-line @next/next/no-img-element -- Meta CDN thumbnail inside a fixed Reel picker.
                  : <span className="quick-reel-fallback"><Film size={28} /></span>}
                <span className="quick-reel-type"><Film size={12} /> Reel</span>
                {selected && <span className="quick-reel-check"><Check size={15} /></span>}
              </span>
              <span className="quick-reel-copy"><strong>{title}</strong><small>{formatDate(reel.timestamp)}</small></span>
            </button>
          );
        })}
      </div>
      {/* A failed "Load more" keeps the Reels already shown and says so. */}
      {error ? <p className="form-error quick-load-error" role="alert">More Reels didn’t load. Try again.</p> : null}
      {cursor && !reachedEnd ? (
        <button type="button" className="button button-secondary quick-load-more" disabled={loadingMore} onClick={() => void loadMore()}>
          {loadingMore ? "Loading…" : "Load more Reels"}
        </button>
      ) : reachedEnd ? (
        <p className="muted quick-reels-end">That’s all your Reels ({reels.length}).</p>
      ) : null}
    </>
  );
}

export function QuickAutomationScreen() {
  const router = useRouter();
  // null until the accounts are in; without them the server takes the first connected one.
  const [accounts, setAccounts] = useState<InstagramConnectionSummary[] | null>(() => peekInstagramConnections() ?? null);
  const [pickedAccount, setPickedAccount] = useState("");
  const accountId = accounts && (pickedAccount || (accounts.find((account) => account.status === "CONNECTED")?.igUserId ?? ""));
  const [selectedId, setSelectedId] = useState("");
  const flowStageRef = useRef<HTMLElement>(null);
  const { automations } = useAutomations();
  const refusal = usePlanRefusal("automations", automations.length);

  useEffect(() => {
    let active = true;
    getInstagramConnections().catch(() => []).then((loaded) => {
      if (active) setAccounts(loaded);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    flowStageRef.current?.scrollIntoView?.({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  }, [selectedId]);

  function openFlow(type: "campaign" | "classic", templateId?: string) {
    if (!selectedId) return;
    const params = new URLSearchParams({ type });
    if (templateId) params.set("template", templateId);
    params.set("media", selectedId);
    if (accountId) params.set("account", accountId);
    router.push(`/automations/new?${params.toString()}`);
  }

  return (
    <>
      <div className="page-wrap quick-automation-page ws-page">
        <PageHeader
          className="quick-automation-header"
          title="Quick automation"
          description="Pick a published Reel, then choose what happens when someone comments on it."
        />

        {refusal ? <section className="surface quick-automation-stage" aria-label="New automation"><PlanNotice refusal={refusal} /></section> : <section className="surface quick-automation-stage" aria-labelledby="choose-reel-heading">
          <div className="quick-stage-heading">
            <span className="quick-stage-number">1</span>
            <div><h2 id="choose-reel-heading">Choose a Reel</h2><p>Your latest published Reels appear first.</p></div>
          </div>

          {accounts && accounts.length > 1 && (
            <Field label="Instagram account" className="is-short">
              <select value={accountId ?? ""} onChange={(event) => { setPickedAccount(event.target.value); setSelectedId(""); }}>
                {accounts.map((account) => (
                  <option key={account.igUserId} value={account.igUserId} disabled={account.status !== "CONNECTED"}>
                    @{account.username}{account.status === "CONNECTED" ? "" : " (reconnect needed)"}
                  </option>
                ))}
              </select>
            </Field>
          )}

          {accountId === null
            ? <QuickReelsContentSkeleton />
            : <ReelChoice key={accountId} accountId={accountId} selectedId={selectedId} onSelect={setSelectedId} />}
        </section>}

        {selectedId && !refusal && (
          <section ref={flowStageRef} className="surface quick-automation-stage quick-flow-stage" aria-labelledby="choose-flow-heading">
            <div className="quick-stage-heading">
              <span className="quick-stage-number">2</span>
              <div><h2 id="choose-flow-heading">Choose what happens next</h2><p>Each option opens ready for the Reel you selected.</p></div>
            </div>
            <div className="quick-flow-grid">
              <button type="button" className="quick-flow-card is-featured" onClick={() => openFlow("campaign")}>
                <span><strong>Write your own comment campaign</strong><small>Reply to their comment, ask permission in a message, then send the link. You can also ask them to follow you first.</small></span>
                <ArrowRight size={18} />
              </button>
              {commentTemplates.map((template) => (
                <button type="button" className="quick-flow-card" key={template.id} onClick={() => openFlow("classic", template.id)}>
                  <span><strong>{template.title}</strong><small>{template.description}</small></span>
                  <ArrowRight size={18} />
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </>
  );
}
