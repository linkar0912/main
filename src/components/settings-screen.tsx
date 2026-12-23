"use client";

import { slidingThumbRef } from "@/src/components/ui/use-sliding-thumb";
import { Presence, PresenceSlot, prefersReducedMotion, presenceProps } from "@/src/components/ui/use-presence";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Info,
  Plus,
  Building2,
  Clock,
  CreditCard,
  ExternalLink,
  FileText,
  LockKeyhole,
  Plug,
  Sparkles,
  UserPlus,
  Users,
} from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";
import { BillingSettings } from "./billing-settings";
import { ContextHelpLink } from "./context-help-link";
import { ErrorText } from "./error-text";
import { LockedAction, NoRoomForAccount, PlanNotice, usePlanRefusal } from "./plan-notice";
import { CopyDiagnosticsButton } from "./copy-diagnostics-button";
import { InlineConfirm } from "./inline-confirm";
import { InstagramGlyph } from "./instagram-glyph";
import { FacebookGlyph } from "./facebook-glyph";
import { useFacebookOffer } from "./facebook-offer";
import { facebookPagesWaiting } from "./marketing/facebook-availability";
import { SocialAvatar } from "./social-avatar";
import { Collapse } from "./ui/collapse";
import { RelativeTime } from "./ui/relative-time";
import { StatusBadge, type StatusTone } from "./ui/status-badge";
import { StatusSummary } from "./ui/status-summary";
import { ClaudeSettings } from "./settings/claude-connection";
import { InvitationLink, type SharedInvitation } from "./settings/invitation-link";
import { PrefsGroupHead, PrefsRow, PrefsSectionHead } from "./settings/prefs";
import { GeneralSettings } from "./settings/workspace-general";
import { mayLeave } from "./unsaved-changes";
import type { ConnectionStatus } from "@/src/lib/repository";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { parsePlanIntent } from "@/src/lib/billing/plan-intent";
import { isMarketingPath } from "@/src/lib/site-routing";
import { formatDate } from "@/src/lib/format-date";
import { DEFAULT_TIME_ZONE, workspaceTimeZone } from "@/src/lib/workspace-day";
import { requestErrorMessage, toReadableApiError } from "@/src/lib/api-error-message";
import { forgetTeamMembers } from "@/src/lib/client/team-members";
import { timeLimit } from "@/src/lib/client/time-limit";
import { connectResultQuery, describeFacebookReturn, describeInstagramReturn, readConnectResult, type ConnectResult } from "@/src/lib/meta/connect-result";
import { Skeleton } from "./skeleton";
import { PageHeader } from "./page-header";
import {
  clearWorkspaceDataCache,
  getFacebookPages,
  getInstagramConnections,
  getMessagingSettings,
  getTeamOverview,
  getWorkspaceBootstrap,
  invalidateWorkspaceResource,
  notifyWorkspaceChanged,
  type FacebookPageSummary,
  type TeamOverview,
} from "@/src/lib/client/workspace-data";

type Connection = { id: string; igUserId: string; username: string; status: ConnectionStatus; connectedAt: string; planLimited?: boolean; profilePictureUrl?: string | null };
type ConnectionHealth = {
  id: string;
  username: string;
  status: ConnectionStatus;
  requiredFields: string[];
  subscribedFields: string[];
  missingFields: string[];
  checkError?: string;
};

const WEBHOOK_FIELD_LABELS: Record<string, string> = {
  comments: "Comments",
  messages: "Messages",
  messaging_postbacks: "Quick-reply taps",
  messaging_optins: "Opt-ins",
  messaging_referral: "Referrals",
};

/** "2", or "1 of 2" when the plan has no room for all of them. */
function replyingCount(accounts: Array<{ planLimited?: boolean }>): string {
  const replying = accounts.filter((account) => !account.planLimited).length;
  return replying === accounts.length ? `${replying}` : `${replying} of ${accounts.length}`;
}

/** One status word per account: the record's state, then what the health check found. */
function accountStatus(status: ConnectionStatus, health?: { checkError?: string; missingFields: string[] }, planLimited?: boolean): { tone: StatusTone; label: string } {
  if (status === "EXPIRED") return { tone: "danger", label: "Expired" };
  if (status === "DISCONNECTED") return { tone: "danger", label: "Disconnected" };
  if (planLimited) return { tone: "warning", label: "Over your plan" };
  if (health?.checkError) return { tone: "warning", label: "Not checked" };
  if (health && health.missingFields.length > 0) return { tone: "warning", label: "Needs reconnect" };
  return { tone: "success", label: "Connected" };
}

type FacebookHealth = {
  id: string;
  pageId: string;
  pageName: string;
  status: ConnectionStatus;
  checkError?: string;
  subscribedFields: string[];
  missingFields: string[];
  requiredFields: string[];
};

const SETTINGS_SECTIONS = ["connections", "delivery", "billing", "team", "claude", "general", "policies", "security"] as const;

/** One line per section for the phone drill-in list (hidden on wider screens). */
const SECTION_HINTS: Record<(typeof SETTINGS_SECTIONS)[number], string> = {
  connections: "Instagram accounts and Facebook Pages",
  delivery: "Quiet hours, time zone and safeguards",
  team: "Members and invitations",
  claude: "Connect Claude and manage its keys",
  general: "Workspace name, leaving and closing",
  billing: "Plan, usage and invite codes",
  policies: "Support, terms and privacy",
  security: "Password and sign-in",
};

/** The browser's own zone, offered when a workspace first switches quiet hours on. */
function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const FALLBACK_TIME_ZONES = ["UTC", "Asia/Kolkata", "Asia/Dubai", "Asia/Singapore", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Australia/Sydney"];

/** Every IANA zone the runtime knows, always including the current value. */
function timeZoneOptions(current: string): string[] {
  let zones: string[];
  try {
    zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : FALLBACK_TIME_ZONES;
  } catch {
    zones = FALLBACK_TIME_ZONES;
  }
  const all = new Set(["UTC", ...zones]);
  if (current) all.add(current);
  return [...all].sort((a, b) => (a === "UTC" ? -1 : b === "UTC" ? 1 : a.localeCompare(b)));
}

type QuietHours = { enabled: boolean; start: number; end: number; timezone: string };

function sameQuietHours(a: QuietHours, b: QuietHours): boolean {
  if (a.enabled !== b.enabled || a.timezone !== b.timezone) return false;
  // The window fields only matter while quiet hours are on.
  return !a.enabled || (a.start === b.start && a.end === b.end);
}

const PLAN_REQUIRED_MESSAGE = "Your plan does not include this. Change plans in Billing.";
const SIGN_IN_UNAVAILABLE_MESSAGE = "We could not check your sign-in just now. Try connecting again in a minute.";
const FACEBOOK_PAGE_LIMIT_MESSAGE = "Your plan has no room for another Facebook Page. Upgrade in Billing or disconnect one first.";

type InviteErrorPayload = { error?: string; limit?: number } | null;

function inviteErrorMessage(payload: InviteErrorPayload): string {
  switch (payload?.error) {
    case "already_member":
      return "That person is already in the workspace.";
    case "invalid_email":
      return "Enter a valid email address.";
    case "limit_reached":
    case "entitlement_required":
      return toReadableApiError({ capability: "members", ...payload }, "Could not send the invitation.");
    case "rate_limited":
      return "That is a lot of invitations in one hour. Try again a little later.";
    default:
      return "Could not create the invitation.";
  }
}
type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export function SettingsScreen() {
  const router = useRouter();
  // /settings in the app; the dev preview mounts the same screen elsewhere.
  const settingsPath = usePathname() || "/settings";
  const [connections, setConnections] = useState<Connection[]>([]);
  // One entry per connected account, matched by id at render time - a
  // workspace with more than one connected Instagram account or Facebook Page
  // previously only ever saw health for whichever the API happened to list
  // first (`data?.[0]`), silently hiding the others' status entirely.
  const [health, setHealth] = useState<ConnectionHealth[]>([]);
  // Both connection checks have come back, or failed to.
  const [healthChecked, setHealthChecked] = useState(false);
  const [mode, setMode] = useState<"demo" | "configured">("demo");
  // Marks the signed-in person's own row in Team.
  const [viewerEmail, setViewerEmail] = useState("");
  // From the bootstrap; unknown (null) keeps every link, and the server still decides.
  const [viewerRole, setViewerRole] = useState<string | null>(null);
  // useSearchParams (not a window.location initializer) so the server and the
  // first client render agree on this value - no hydration mismatch to fix up.
  const searchParams = useSearchParams();
  const metaState = searchParams.get("meta") ?? "";
  const facebookState = searchParams.get("facebook") ?? "";
  const connectResult = readConnectResult(searchParams);
  // ?account=<connection id> (the sidebar's Accounts list) outlines that row
  // in Connections and scrolls it into view.
  const focusedAccountId = searchParams.get("account") ?? "";
  // ?plan=&interval= (a plan picked on /pricing) pre-selects it in Billing.
  const billingPreselect = parsePlanIntent(searchParams.get("plan"), searchParams.get("interval"));
  const [facebookPages, setFacebookPages] = useState<FacebookPageSummary[]>([]);
  const [facebookHealth, setFacebookHealth] = useState<FacebookHealth[]>([]);
  const [facebookBusyId, setFacebookBusyId] = useState("");
  const [facebookError, setFacebookError] = useState("");
  const [facebookChoices, setFacebookChoices] = useState<Array<{ id: string; name: string; category?: string }>>([]);
  const [selectedFacebookPageId, setSelectedFacebookPageId] = useState("");
  const [facebookSelectionBusy, setFacebookSelectionBusy] = useState(false);
  // The Page list for ?facebook=select-page: a failed load offers Retry.
  const [facebookChoicesAttempt, setFacebookChoicesAttempt] = useState(0);
  const [facebookChoicesFailed, setFacebookChoicesFailed] = useState(false);
  // The open section lives in the URL (?section=billing) so a refresh, the back
  // button and links from Help land on the right section.
  const requestedSection = searchParams.get("section");
  const urlSection: SettingsSection = SETTINGS_SECTIONS.includes(requestedSection as SettingsSection)
    ? requestedSection as SettingsSection
    : "connections";
  // A click shows its section immediately, before the URL update lands; once
  // the URL moves on (the push, or the back button) the URL decides again.
  const currentSearch = searchParams.toString();
  const [picked, setPicked] = useState<{ from: string; section: SettingsSection } | null>(null);
  // The URL moved (push landed, or Back/Forward): forget the pending click so
  // returning to an earlier URL shows that URL's section, not the old click.
  if (picked && picked.from !== currentSearch) setPicked(null);
  const section = picked && picked.from === currentSearch ? picked.section : urlSection;
  const setSection = (next: SettingsSection) => {
    // A new key that was not copied yet goes with the section it is shown in.
    if (next !== section && !mayLeave()) return;
    setPicked({ from: currentSearch, section: next });
    router.push(`${settingsPath}?section=${next}`, { scroll: false });
  };
  // Phones drill in: a bare /settings is the list of sections, and a section
  // (or an OAuth return / a sidebar account link) is a page of its own.
  const showsSection = Boolean(picked) || SETTINGS_SECTIONS.includes(requestedSection as SettingsSection)
    || Boolean(focusedAccountId || metaState || facebookState);
  const [disconnectingId, setDisconnectingId] = useState("");
  const [disconnectError, setDisconnectError] = useState("");
  // Disconnecting stops every automation on that account, so it takes a
  // second, explicit step that names the account.
  const [confirmingDisconnect, setConfirmingDisconnect] = useState<{ channel: "instagram" | "facebook"; id: string } | null>(null);
  const [team, setTeam] = useState<TeamOverview | null>(null);
  const [teamManageable, setTeamManageable] = useState(true);
  const [teamError, setTeamError] = useState("");
  const [teamNotice, setTeamNotice] = useState("");
  const [confirmingRevokeId, setConfirmingRevokeId] = useState("");
  const [revokingId, setRevokingId] = useState("");
  // Role changes: the member whose change is in flight, and the one that
  // just saved (a quiet "Saved" beside the select that leaves on its own).
  const [roleSavingId, setRoleSavingId] = useState("");
  const [roleSavedId, setRoleSavedId] = useState("");
  const roleSavedTimerRef = useRef<number | undefined>(undefined);
  const [teamLoadError, setTeamLoadError] = useState("");
  // Bumped by Retry after the team failed to load.
  const [teamReload, setTeamReload] = useState(0);
  const [connectionsLoadError, setConnectionsLoadError] = useState("");
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("MEMBER");
  const [inviteBusy, setInviteBusy] = useState(false);
  // The link of the invitation made last: this is the only time it can be shown.
  const [sharedInvitation, setSharedInvitation] = useState<SharedInvitation | null>(null);
  // Removing someone, or making them the owner, takes a second step in their row.
  const [memberStep, setMemberStep] = useState<{ id: string; step: "remove" | "owner"; busy: boolean } | null>(null);
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState(22);
  const [quietEnd, setQuietEnd] = useState(8);
  const [quietTz, setQuietTz] = useState(DEFAULT_TIME_ZONE);
  // What the server holds, so the status line can say "not saved yet"
  // instead of claiming quiet hours are on before Save is pressed.
  const [quietPersisted, setQuietPersisted] = useState<QuietHours>({ enabled: false, start: 22, end: 8, timezone: DEFAULT_TIME_ZONE });
  // False once the server says this workspace never saved a time zone.
  const [timeZoneChosen, setTimeZoneChosen] = useState(true);
  const [quietSaved, setQuietSaved] = useState(false);
  const [quietBusy, setQuietBusy] = useState(false);
  const [quietError, setQuietError] = useState("");
  // Until what is stored has loaded, the values above are only placeholders.
  const [quietLoad, setQuietLoad] = useState<"loading" | "failed" | "loaded">("loading");

  useEffect(() => {
    if (!quietSaved) return;
    const timer = window.setTimeout(() => setQuietSaved(false), 2500);
    return () => window.clearTimeout(timer);
  }, [quietSaved]);

  useEffect(() => {
    if (!focusedAccountId || connectionsLoading || section !== "connections") return;
    const row = document.getElementById(`account-${focusedAccountId}`);
    row?.scrollIntoView?.({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, [focusedAccountId, connectionsLoading, section]);

  useEffect(() => {
    if (section !== "delivery" || quietLoad !== "loading") return;
    const controller = new AbortController();
    void getMessagingSettings(controller.signal)
      .then(({ quietHours, timezone: saved }) => {
        const timezone = workspaceTimeZone(quietHours?.timezone ?? saved);
        setQuietTz(timezone);
        setTimeZoneChosen(Boolean(quietHours ?? saved));
        if (quietHours) {
          setQuietEnabled(true);
          setQuietStart(quietHours.startHour);
          setQuietEnd(quietHours.endHour);
          setQuietPersisted({ enabled: true, start: quietHours.startHour, end: quietHours.endHour, timezone });
        } else {
          setQuietPersisted((current) => ({ ...current, timezone }));
        }
        setQuietLoad("loaded");
      })
      .catch(() => {
        if (!controller.signal.aborted) setQuietLoad("failed");
      });
    return () => controller.abort();
  }, [section, quietLoad]);

  useEffect(() => {
    if (facebookState !== "select-page") return;
    // Aborted (not just abandoned) if facebookState changes or the component
    // unmounts before this resolves - otherwise a slow response could still
    // call setFacebookChoices/setFacebookError after the picker it's for is
    // long gone.
    const controller = new AbortController();
    void fetch("/api/facebook/oauth/pages", { signal: timeLimit(controller.signal) })
      .then(async (response) => {
        // A 502 from the edge is an HTML page, not JSON: never show a parse error.
        const payload = (await response.json().catch(() => ({}))) as { data?: Array<{ id: string; name: string; category?: string }>; error?: string };
        if (!response.ok) throw new Error(facebookPagesError(response.status, payload.error, "Could not load your Facebook Pages. Try again in a moment."));
        const choices = payload.data ?? [];
        setFacebookChoices(choices);
        setSelectedFacebookPageId(choices[0]?.id ?? "");
        setFacebookChoicesFailed(false);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setFacebookError(requestErrorMessage(error, "Could not reach Linkar to load your Facebook Pages"));
        setFacebookChoicesFailed(true);
      });
    return () => controller.abort();
  }, [facebookState, facebookChoicesAttempt]);

  function retryFacebookChoices() {
    setFacebookError("");
    setFacebookChoicesFailed(false);
    setFacebookChoicesAttempt((attempt) => attempt + 1);
  }

  async function connectSelectedFacebookPage() {
    if (!selectedFacebookPageId || facebookSelectionBusy) return;
    setFacebookSelectionBusy(true);
    setFacebookError("");
    let returned: ConnectResult = {};
    try {
      const response = await fetch("/api/facebook/oauth/select", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pageId: selectedFacebookPageId }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string } & ConnectResult;
      if (!response.ok) throw new Error(facebookPagesError(response.status, payload.error, "Could not connect that Facebook Page. Try again in a moment."));
      returned = { restored: payload.restored, overLimit: payload.overLimit };
    } catch (error) {
      setFacebookError(error instanceof Error && !(error instanceof TypeError) ? error.message : "Could not reach Linkar to connect the Page. Check your connection and try again.");
      setFacebookSelectionBusy(false);
      return;
    }
    // The Page is connected from here on: a refresh that fails below only
    // means the list catches up on the next visit, never a failed connect.
    // router.push only swaps the URL - it doesn't remount this component, so
    // the connections/health fetched on initial mount would otherwise stay
    // stale and still show "No Page connected" until a manual reload.
    clearWorkspaceDataCache("connections");
    notifyWorkspaceChanged();
    try {
      const [fbPages, fbHealthResponse] = await Promise.all([
        getFacebookPages(),
        fetch("/api/facebook/connection/health", { signal: timeLimit() }),
      ]);
      const fbHealthPayload = (await fbHealthResponse.json().catch(() => ({ data: [] }))) as { data?: FacebookHealth[] };
      setFacebookPages(fbPages);
      setFacebookHealth(fbHealthResponse.ok ? fbHealthPayload.data ?? [] : []);
    } catch {
      // Keep what is on screen; the connected banner below still shows.
    }
    setFacebookSelectionBusy(false);
    router.push(`/settings?${new URLSearchParams({ facebook: "connected", ...connectResultQuery(returned) })}`);
  }

  async function saveMessagingWindow(enabled: boolean) {
    setQuietBusy(true);
    setQuietSaved(false);
    setQuietError("");
    try {
      const response = await fetch("/api/workspace/messaging", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...(enabled ? { startHour: quietStart, endHour: quietEnd } : {}), timezone: quietTz }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(toReadableApiError(payload.error, "Could not save messaging hours."));
      }
      invalidateWorkspaceResource("messaging-settings");
      setQuietPersisted({ enabled, start: quietStart, end: quietEnd, timezone: quietTz });
      setTimeZoneChosen(true);
      setQuietSaved(true);
    } catch (error) {
      setQuietError(requestErrorMessage(error, "Could not save messaging hours."));
    } finally {
      setQuietBusy(false);
    }
  }

  function discardQuietHours() {
    setQuietEnabled(quietPersisted.enabled);
    setQuietStart(quietPersisted.start);
    setQuietEnd(quietPersisted.end);
    setQuietTz(quietPersisted.timezone);
    setQuietError("");
  }

  async function disconnect(id: string) {
    // Scoped to this connection, not "is any disconnect in flight" - a
    // workspace with multiple Instagram accounts should be able to
    // disconnect one while another disconnect is still finishing, matching
    // how disconnectFacebook already behaves.
    if (disconnectingId === id) return;
    setDisconnectingId(id);
    setDisconnectError("");
    try {
      const response = await fetch("/api/meta/connection", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(response.status === 403 ? toReadableApiError(payload.error, "Could not disconnect Instagram") : "Could not disconnect Instagram");
      }
      clearWorkspaceDataCache("connections");
      // The sidebar avatar comes from the connected account.
      notifyWorkspaceChanged();
      setConfirmingDisconnect(null);
      setConnections((current) => current.filter((connection) => connection.id !== id));
      setHealth((current) => current.filter((entry) => entry.id !== id));
    } catch (error) {
      setDisconnectError(requestErrorMessage(error, "Could not disconnect Instagram"));
    } finally {
      setDisconnectingId("");
    }
  }

  /**
   * Fetches connection state without touching the loading/error flags up front.
   * Split out from loadConnectionsData so the mount effect can call it without
   * a synchronous setState in the effect body (which cascades renders); the
   * initial state already is "loading, no error", so the reset those flags
   * would perform is a no-op on mount and only matters for the Retry path.
   */
  async function fetchConnectionsData(signal?: AbortSignal) {
    try {
      const [connectionData, fbPages, bootstrap] = await Promise.all([
        getInstagramConnections(),
        getFacebookPages(),
        getWorkspaceBootstrap().catch(() => null),
      ]);
      if (signal?.aborted) return;
      setConnections(connectionData);
      setFacebookPages(fbPages);
      setMode(bootstrap?.mode ?? "demo");
      setViewerEmail(bootstrap?.email ?? "");
      setViewerRole(bootstrap?.role ?? null);
      setConnectionsLoading(false);

      // Provider health can be noticeably slower than our own connection
      // records. Do not make account names wait for those external checks.
      await checkHealth(signal);
    } catch {
      if (signal?.aborted) return;
      // A network blip here previously left the page silently showing "No
      // account connected" / "No Page connected" - indistinguishable from
      // actually having no connections, which reads as "your accounts got
      // disconnected" rather than "something failed to load."
      setConnectionsLoadError("Could not load your connections. Check your connection and try again.");
    } finally {
      if (!signal?.aborted) setConnectionsLoading(false);
    }
  }

  async function checkHealth(signal?: AbortSignal) {
    setHealthChecked(false);
    const [instagramHealth, facebookPageHealth] = await Promise.allSettled([
      fetch("/api/meta/connection/health", { signal: timeLimit(signal) }).then((response) => response.json() as Promise<{ data?: ConnectionHealth[] }>),
      fetch("/api/facebook/connection/health", { signal: timeLimit(signal) }).then((response) => response.json() as Promise<{ data?: FacebookHealth[] }>),
    ]);
    if (signal?.aborted) return;
    if (instagramHealth.status === "fulfilled") setHealth(instagramHealth.value.data ?? []);
    if (facebookPageHealth.status === "fulfilled") setFacebookHealth(facebookPageHealth.value.data ?? []);
    setHealthChecked(true);
  }

  /** Retry entry point: clears the previous outcome, then refetches. */
  async function loadConnectionsData() {
    setConnectionsLoading(true);
    setConnectionsLoadError("");
    await fetchConnectionsData();
  }

  const fetchAtStart = useEffectEvent((signal: AbortSignal) => fetchConnectionsData(signal));
  useEffect(() => {
    // Called from inside an async callback rather than directly in the effect
    // body: the state updates all happen after an await, and this is the shape
    // the sibling effects in this file already use.
    const controller = new AbortController();
    void (async () => { await fetchAtStart(controller.signal); })();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    // Billing shows the team seats in use, so it reads the (cached) team too;
    // a failure there only leaves that one meter out.
    if (section !== "team" && section !== "billing") return;
    const quiet = section === "billing";
    const controller = new AbortController();
    void getTeamOverview(controller.signal).then(setTeam).catch((reason: unknown) => {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      if ((reason as { status?: number })?.status === 403) {
        setTeamManageable(false);
        return;
      }
      if (quiet) return;
      setTeamLoadError("Could not load team settings. Check your connection and try again.");
    });
    return () => controller.abort();
  }, [section, teamReload]);

  async function refreshTeam() {
    invalidateWorkspaceResource("team-overview");
    setTeam(await getTeamOverview());
  }

  function sendInvitation(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void invite(inviteEmail.trim(), inviteRole).then((created) => {
      if (created) setInviteEmail("");
    });
  }

  /** Invites someone, or gives someone already invited a new link; the server replaces the old one. */
  async function invite(email: string, role: string): Promise<boolean> {
    if (inviteBusy) return false;
    setInviteBusy(true);
    setTeamError("");
    setTeamNotice("");
    setSharedInvitation(null);
    const replaced = team?.invitations.some((invitation) => invitation.email.toLowerCase() === email.toLowerCase()) ?? false;
    let created: { emailDelivered?: boolean; link?: string } | null;
    try {
      const response = await fetch("/api/team/invitations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, role }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as InviteErrorPayload;
        throw new Error(inviteErrorMessage(payload));
      }
      created = await response.json().catch(() => null) as typeof created;
    } catch (error) {
      setTeamError(error instanceof Error ? error.message : "Could not create the invitation.");
      setInviteBusy(false);
      return false;
    }
    // The invitation exists from here on. A failed list refresh must not read
    // as a failed invite, or people send it again.
    const emailed = created?.emailDelivered !== false;
    if (created?.link) setSharedInvitation({ email, link: created.link, emailed, replaced });
    else if (emailed) setTeamNotice(`Invitation sent to ${email}.`);
    try {
      await refreshTeam();
    } catch {
      setTeamError("The team list could not refresh. Reload the page to see the new invitation.");
    } finally {
      setInviteBusy(false);
    }
    return true;
  }

  useEffect(() => () => window.clearTimeout(roleSavedTimerRef.current), []);

  /** Optimistic: the select shows the new role at once and rolls back if the server says no. */
  async function changeMemberRole(memberId: string, email: string, role: "ADMIN" | "MEMBER") {
    if (roleSavingId) return;
    const before = team?.members.find((member) => member.id === memberId)?.role;
    if (!before || before === role) return;
    const applyRole = (next: string) => setTeam((current) => current ? {
      ...current,
      members: current.members.map((member) => member.id === memberId ? { ...member, role: next } : member),
    } : current);
    applyRole(role);
    setRoleSavingId(memberId);
    setRoleSavedId("");
    setTeamError("");
    setTeamNotice("");
    try {
      const response = await fetch(`/api/team/members/${encodeURIComponent(memberId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(roleErrorMessage(payload?.error, email));
      }
      // Billing's seat meter and other readers pick the change up next time.
      invalidateWorkspaceResource("team-overview");
      window.clearTimeout(roleSavedTimerRef.current);
      setRoleSavedId(memberId);
      roleSavedTimerRef.current = window.setTimeout(() => setRoleSavedId(""), 2_400);
    } catch (error) {
      applyRole(before);
      setTeamError(error instanceof Error ? error.message : `Could not change the role for ${email}.`);
    } finally {
      setRoleSavingId("");
    }
  }

  /** The confirmed second step: they lose access, or take the workspace over. */
  async function changeMember(memberId: string, email: string, step: "remove" | "owner") {
    setMemberStep({ id: memberId, step, busy: true });
    setTeamError("");
    setTeamNotice("");
    const fallback = step === "remove" ? `Could not remove ${email}. Try again in a moment.` : `Could not make ${email} the owner. Try again in a moment.`;
    try {
      const response = await fetch(`/api/team/members/${encodeURIComponent(memberId)}`, step === "remove" ? { method: "DELETE" } : {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "OWNER" }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(memberErrorMessage(payload?.error, email, fallback));
      }
      setMemberStep(null);
      setTeamNotice(step === "remove" ? `${email} no longer has access.` : `${email} owns this workspace now. You are an admin.`);
      if (step === "remove") forgetTeamMembers();
      else {
        setViewerRole("ADMIN");
        notifyWorkspaceChanged();
      }
      await refreshTeam().catch(() => setTeamError("The team list could not refresh. Reload the page to see the change."));
    } catch (error) {
      setMemberStep(null);
      setTeamError(error instanceof Error ? error.message : fallback);
    }
  }

  async function revokeInvitation(id: string) {
    if (revokingId) return;
    setRevokingId(id);
    setTeamError("");
    setTeamNotice("");
    setSharedInvitation(null);
    try {
      const response = await fetch(`/api/team/invitations?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Could not revoke the invitation.");
      setConfirmingRevokeId("");
      await refreshTeam().catch(() => {
        // Already revoked on the server: drop the row locally instead of
        // reporting a failure for an action that worked.
        setTeam((current) => current ? { ...current, invitations: current.invitations.filter((invitation) => invitation.id !== id) } : current);
      });
    } catch (error) {
      setTeamError(error instanceof Error ? error.message : "Could not revoke the invitation.");
    } finally {
      setRevokingId("");
    }
  }

  const statusMessage: Record<string, string> = {
    "missing-config": "Instagram setup is not complete yet. Ask the workspace administrator to finish the connection settings.",
    "missing-encryption-key": "Secure connection storage is not ready yet. Ask the workspace administrator to finish setup.",
    "invalid-state": "The Meta sign-in expired. Start the connection again.",
    cancelled: "You cancelled the Instagram authorization - click Connect again whenever you're ready.",
    denied: "Instagram refused this connection before it started. Make sure this workspace owner has a role on the Meta app (or the app is Live with Instagram advanced access), then retry.",
    "token-exchange": "Instagram could not finish signing in. Check the connection settings or contact support.",
    "missing-permissions": "Instagram did not approve everything Linkar needs. Reconnect and allow every requested permission.",
    "profile-fetch": "Signed in, but Linkar could not read the account profile back from Instagram. This is usually transient - retry the connection.",
    "already-connected": "That Instagram account already belongs to another Linkar workspace. Disconnect it there before connecting it here.",
    forbidden: "Only workspace owners and admins can connect Instagram accounts. Ask one of them to connect it.",
    "limit-reached": "Your plan has no room for another Instagram account. Upgrade in Billing or disconnect one first.",
    "plan-required": PLAN_REQUIRED_MESSAGE,
    unavailable: SIGN_IN_UNAVAILABLE_MESSAGE,
    error: "Meta could not finish the connection. Check the app settings and try again.",
  };

  const facebookStatusMessage: Record<string, string> = {
    connected: "Facebook Page is connected and ready to reply to comments.",
    "select-page": "Choose which Facebook Page Linkar should connect. Nothing is connected until you confirm.",
    "missing-config": "Facebook setup is not complete yet. Ask the workspace administrator to finish the connection settings.",
    "missing-encryption-key": "Secure connection storage is not ready yet. Ask the workspace administrator to finish setup.",
    "invalid-state": "The Facebook sign-in expired. Start the connection again.",
    cancelled: "You cancelled the Facebook authorization - click Connect again whenever you're ready.",
    denied: "Facebook refused this connection before it started. Make sure this workspace owner has a role on the Meta app and that the Pages the user manages appear under their Business portfolio.",
    "token-exchange": "Facebook could not finish signing in. Check the connection settings or contact support.",
    "missing-permissions": "Facebook did not approve everything Linkar needs. Reconnect and allow every requested permission.",
    "no-pages": "Signed in, but we found no Facebook Page you fully manage under this account. You need full control of a Page to connect it.",
    "page-listing": "Signed in, but Linkar could not read the Pages from Meta. This is usually transient - retry the connection.",
    "already-connected": "That Facebook Page already belongs to another Linkar workspace. Disconnect it there before connecting it here.",
    forbidden: "Only workspace owners and admins can connect Facebook Pages. Ask one of them to connect it.",
    ...(facebookPagesWaiting ? { "waiting-for-meta": facebookPagesWaiting } : {}),
    "limit-reached": FACEBOOK_PAGE_LIMIT_MESSAGE,
    "plan-required": PLAN_REQUIRED_MESSAGE,
    unavailable: SIGN_IN_UNAVAILABLE_MESSAGE,
    error: "Meta could not finish the Facebook connection. Check the app settings and try again.",
  };

  async function disconnectFacebook(id: string) {
    if (facebookBusyId === id) return;
    setFacebookBusyId(id);
    setFacebookError("");
    try {
      const response = await fetch("/api/facebook/connection", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(response.status === 403 ? toReadableApiError(payload.error, "Could not disconnect Facebook Page") : "Could not disconnect Facebook Page");
      }
      clearWorkspaceDataCache("connections");
      notifyWorkspaceChanged();
      setConfirmingDisconnect(null);
      setFacebookPages((current) => current.filter((page) => page.id !== id));
      setFacebookHealth((current) => current.filter((entry) => entry.id !== id));
    } catch (error) {
      setFacebookError(requestErrorMessage(error, "Could not disconnect Facebook Page"));
    } finally {
      setFacebookBusyId("");
    }
  }

  const sectionCounts = {
    connections: connections.length,
    team: (team?.members.length ?? 0) + (team?.invitations.length ?? 0),
  };
  const connectedChannelCount = Number(connections.length > 0) + Number(facebookPages.length > 0);
  // Members cannot connect or disconnect accounts, so they get no button that ends in a refusal.
  const canManage = viewerRole === null || viewerRole === "OWNER" || viewerRole === "ADMIN";
  const facebookOffer = useFacebookOffer(facebookPages.length > 0 || facebookState === "select-page");
  const canConnectFacebook = canManage && facebookOffer.offered;
  const instagramRefusal = usePlanRefusal("instagram", connections.length);
  const facebookRefusal = usePlanRefusal("facebook", facebookPages.length);
  const inviteRefusal = usePlanRefusal("members", sectionCounts.team);

  const healthEntries = [...health, ...facebookHealth];
  // Healthy only when every account was checked, not just the channel that answered.
  const everyAccountChecked = [...connections, ...facebookPages].every(({ id }) => healthEntries.some((entry) => entry.id === id));
  const webhookState = connectedChannelCount === 0
    ? "none"
    : healthEntries.some((entry) => entry.checkError || entry.missingFields.length > 0)
      ? "warn"
      : everyAccountChecked ? "ok" : healthChecked ? "unknown" : "checking";

  const navGroups: Array<{ label: string; items: Array<{ key: SettingsSection; label: string; icon: typeof Plug; count?: number }> }> = [
    {
      label: "Workspace",
      items: [
        { key: "connections", label: "Connections", icon: Plug, count: connectionsLoading || connectionsLoadError ? undefined : connections.length + facebookPages.length },
        { key: "delivery", label: "Delivery", icon: Clock },
        { key: "team", label: "Team", icon: Users, count: team ? sectionCounts.team : undefined },
        { key: "claude", label: "Claude", icon: Sparkles },
        { key: "general", label: "General", icon: Building2 },
      ],
    },
    {
      label: "Account",
      items: [
        { key: "billing", label: "Billing", icon: CreditCard },
        { key: "policies", label: "Policies", icon: FileText },
        { key: "security", label: "Security", icon: LockKeyhole },
      ],
    },
  ];

  const timeOptions = Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, "0")}:00</option>);
  const quietDirty = !sameQuietHours({ enabled: quietEnabled, start: quietStart, end: quietEnd, timezone: quietTz }, quietPersisted);
  // A new time zone alone leaves quiet hours as they were.
  const quietHoursDirty = quietDirty && (quietEnabled || quietPersisted.enabled);
  const hour = (value: number) => `${String(value).padStart(2, "0")}:00`;
  // Phones only: the way back to the list of sections.
  const back = <Link className="prefs-back" href={settingsPath}><ChevronLeft size={16} aria-hidden="true" /> Settings</Link>;
  const statusLoading = connectionsLoading ? <Skeleton className="skeleton-word skeleton-row-meta" /> : null;

  return (
    <div className="page-wrap settings-wrap prefs ws-page" data-view={showsSection ? "section" : "index"}>
      <PageHeader
        title="Settings"
        description="Channels, delivery, team and billing for this workspace."
        help={<ContextHelpLink topic={section === "claude" ? "claude" : "connecting-instagram"} />}
      />

      {metaState && <div className={`notice-banner ${metaState === "connected" ? "notice-success" : "notice-warning"}`} role="status">{metaState === "connected" ? <Check size={17} /> : <AlertCircle size={17} />}<p>{describeInstagramReturn(metaState, connectResult) ?? statusMessage[metaState] ?? "Connection status updated."}</p></div>}
      {facebookState && <div className={`notice-banner ${facebookState === "connected" || facebookState === "select-page" ? "notice-success" : "notice-warning"}`} role="status">{facebookState === "connected" ? <Check size={17} /> : facebookState === "select-page" ? <Info size={17} /> : <AlertCircle size={17} />}<p>{describeFacebookReturn(facebookState, connectResult) ?? facebookStatusMessage[facebookState] ?? "Facebook connection status updated."}</p></div>}

      <div className="prefs-shell">
        {/* The selected section sits on a white tile that glides between items
            (useSlidingThumb positions .prefs-nav-tile). */}
        <nav ref={slidingThumbRef} className="prefs-nav" aria-label="Settings sections">
          <span className="prefs-nav-tile" aria-hidden="true" />
          {navGroups.map((group) => (
            <div className="prefs-nav-group" key={group.label}>
              <span className="prefs-nav-label">{group.label}</span>
              {group.items.map(({ key, label, icon: Icon, count }) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={section === key}
                  className={`prefs-nav-item${section === key ? " is-active" : ""}`}
                  onClick={() => setSection(key)}
                >
                  <Icon size={16} strokeWidth={1.9} aria-hidden="true" />
                  <span className="prefs-nav-text">
                    <span className="prefs-nav-name">{label}</span>
                    <span className="prefs-nav-hint">{SECTION_HINTS[key]}</span>
                  </span>
                  {count !== undefined ? <span className="prefs-nav-count">{count}</span> : null}
                  <ChevronRight className="prefs-nav-chevron" size={16} aria-hidden="true" />
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="prefs-main" key={section}>
          {section === "connections" && (
            <section className="prefs-section" aria-labelledby="connections-title">
              <PrefsSectionHead id="connections-title" title="Connections" description="The Instagram accounts and Facebook Pages your automations reply from." back={back} />

              {connectionsLoadError && (
                <div className="notice-banner notice-warning settings-load-error" role="alert">
                  <AlertCircle size={17} />
                  <p>{connectionsLoadError}</p>
                  <button className="button button-secondary button-small" type="button" onClick={() => void loadConnectionsData()}>Retry</button>
                </div>
              )}

              {/* After a failed load the counts below would read as "nothing is
                  connected", so they stay hidden until a load succeeds. */}
              {connectionsLoadError ? null : <>
              <section className="prefs-status" aria-label="Workspace status">
                <span className="prefs-status-item" role="group" aria-label="Mode status">
                  {statusLoading ?? <><span className="prefs-dot" data-tone={mode === "demo" ? "warning" : "ok"} aria-hidden="true" />{mode === "demo" ? "Demo mode" : "Live"}</>}
                </span>
                <span className="prefs-status-item" role="group" aria-label="Channel status">
                  {statusLoading ?? (connectedChannelCount === 0 ? "No channels connected" : `${connectedChannelCount} ${connectedChannelCount === 1 ? "channel" : "channels"} connected`)}
                </span>
                <span className="prefs-status-item" role="group" aria-label="Incoming messages status">
                  {statusLoading ?? <>
                    <span className="prefs-dot" data-tone={webhookState === "ok" ? "ok" : webhookState === "warn" ? "warning" : "idle"} aria-hidden="true" />
                    {webhookState === "ok" ? "Incoming messages healthy" : webhookState === "warn" ? "Incoming messages need attention" : webhookState === "checking" ? "Checking incoming messages…" : webhookState === "unknown" ? "Incoming messages couldn’t be checked" : "Incoming messages not set up yet"}
                    {webhookState === "unknown" ? <button className="text-link" type="button" onClick={() => void checkHealth()}>Check again</button> : null}
                  </>}
                </span>
              </section>

              {connectionsLoading ? (
                <div className="prefs-group">
                  <div className="prefs-card" aria-busy="true" aria-label="Loading connections">
                    {[0, 1].map((index) => (
                      <div className="prefs-row" key={index}>
                        <Skeleton className="skeleton-avatar" />
                        <div className="prefs-row-copy"><Skeleton className="skeleton-word skeleton-row-title" /><Skeleton className="skeleton-word skeleton-row-meta" /></div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  <section className="prefs-group" data-channel-card="instagram" aria-labelledby="instagram-group-title">
                    <PrefsGroupHead
                      id="instagram-group-title"
                      title={<><InstagramGlyph size={18} brand /> Instagram</>}
                      description={connections.length > 0 ? <>{`${replyingCount(connections)} ${connections.length === 1 ? "account" : "accounts"} replying to comments and direct messages`}{canManage ? <NoRoomForAccount refusal={instagramRefusal} /> : null}</> : undefined}
                      action={connections.length === 0 || !canManage ? null : instagramRefusal
                        ? <LockedAction refusal={instagramRefusal} className="button button-secondary button-small">Connect another account</LockedAction>
                        : <a className="button button-secondary button-small" href="/api/meta/oauth/start"><Plus size={14} aria-hidden="true" /> Connect another account</a>}
                    />
                    <div className="prefs-card">
                      {connections.length === 0 ? (
                        <div className="prefs-row prefs-empty">
                          <div className="prefs-row-copy">
                            <strong id="instagram-channel-title">No account connected</strong>
                            <small>{canManage
                              ? `Connect an Instagram professional account to start replying to comments and messages with ${PRODUCT_NAME}.`
                              : "Only workspace owners and admins can connect Instagram. Ask one of them to connect it."}</small>
                          </div>
                          {canManage ? <div className="prefs-row-control">
                            <a className="button button-primary button-small" href="/api/meta/oauth/start">Connect Instagram <ExternalLink size={13} aria-hidden="true" /></a>
                          </div> : null}
                        </div>
                      ) : (
                        <ul className="prefs-list">
                          {connections.map((connection) => {
                            const accountHealth = health.find((entry) => entry.id === connection.id);
                            return (
                              <AccountRow
                                key={connection.id}
                                id={connection.id}
                                channel="instagram"
                                name={`@${connection.username}`}
                                avatarUrl={connection.profilePictureUrl ?? undefined}
                                description={<>Instagram account, connected {formatDate(connection.connectedAt)}</>}
                                idTitle={`Instagram account ID ${connection.igUserId}`}
                                status={connection.status}
                                planLimited={connection.planLimited}
                                health={accountHealth ? {
                                  checkError: accountHealth.checkError,
                                  missingFields: accountHealth.missingFields,
                                  fields: accountHealth.requiredFields.map((field) => ({ label: WEBHOOK_FIELD_LABELS[field] ?? field, live: !accountHealth.missingFields.includes(field) })),
                                } : undefined}
                                healthLabel={connections.length > 1 ? `Connection check for @${connection.username}` : "Connection check"}
                                reconnectHref={canManage ? `/api/meta/oauth/start?reconnect=${encodeURIComponent(connection.id)}` : undefined}
                                reconnectHint={canManage ? "Reconnect Instagram to refresh the subscription." : "Ask a workspace owner or admin to reconnect it."}
                                focused={focusedAccountId === connection.id}
                                busy={disconnectingId === connection.id}
                                confirming={confirmingDisconnect?.channel === "instagram" && confirmingDisconnect.id === connection.id}
                                onAskDisconnect={canManage ? () => setConfirmingDisconnect({ channel: "instagram", id: connection.id }) : undefined}
                                confirm={
                                  <InlineConfirm
                                    label={`Confirm disconnecting @${connection.username}`}
                                    message={<>Disconnect <strong>@{connection.username}</strong>? Its automations stop replying to comments and messages. They come back on when you connect the same account again.</>}
                                    confirmLabel={`Disconnect @${connection.username}`}
                                    busyLabel="Disconnecting…"
                                    busy={disconnectingId === connection.id}
                                    onConfirm={() => void disconnect(connection.id)}
                                    onCancel={() => setConfirmingDisconnect(null)}
                                  />
                                }
                              />
                            );
                          })}
                        </ul>
                      )}
                    </div>
                    {disconnectError && <p className="form-error prefs-group-error" role="alert">{disconnectError}</p>}
                  </section>

                  <section className="prefs-group" data-channel-card="facebook" aria-labelledby="facebook-group-title">
                    <PrefsGroupHead
                      id="facebook-group-title"
                      title={<><FacebookGlyph size={18} brand /> Facebook Pages</>}
                      description={facebookPages.length > 0 ? <>{`${replyingCount(facebookPages)} ${facebookPages.length === 1 ? "Page" : "Pages"} replying to public comments`}{canConnectFacebook ? <NoRoomForAccount refusal={facebookRefusal} /> : null}</> : undefined}
                      action={facebookPages.length === 0 || !canConnectFacebook ? null : facebookRefusal
                        ? <LockedAction refusal={facebookRefusal} className="button button-secondary button-small">Connect another Page</LockedAction>
                        : <a className="button button-secondary button-small" href="/api/facebook/oauth/start"><Plus size={14} aria-hidden="true" /> Connect another Page</a>}
                    />
                    <div className="prefs-card">
                      {facebookState === "select-page" && (
                        <div className="prefs-row prefs-page-picker">
                          <label className="field">
                            <span>Choose Facebook Page</span>
                            <select
                              aria-label="Choose Facebook Page"
                              value={selectedFacebookPageId}
                              onChange={(event) => setSelectedFacebookPageId(event.target.value)}
                            >
                              {facebookChoices.map((page) => (
                                <option key={page.id} value={page.id}>{page.name}{page.category ? `, ${page.category}` : ""}</option>
                              ))}
                            </select>
                          </label>
                          <button
                            className="button button-primary"
                            type="button"
                            disabled={!selectedFacebookPageId || facebookSelectionBusy}
                            onClick={() => void connectSelectedFacebookPage()}
                          >
                            {facebookSelectionBusy ? "Connecting…" : "Connect selected Page"}
                          </button>
                        </div>
                      )}
                      {facebookPages.length === 0 ? (
                        <div className="prefs-row prefs-empty">
                          <div className="prefs-row-copy">
                            <strong id="facebook-channel-title">No Page connected</strong>
                            <small>{facebookOffer.waiting ?? (canManage
                              ? "Connect a Facebook Page to auto-reply to comments on its public posts."
                              : "Only workspace owners and admins can connect a Facebook Page. Ask one of them to connect it.")}</small>
                          </div>
                          {canConnectFacebook ? (
                            <div className="prefs-row-control">
                              <a className="button button-primary button-small" href="/api/facebook/oauth/start">Connect a Facebook Page <ExternalLink size={13} aria-hidden="true" /></a>
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <ul className="prefs-list">
                          {facebookPages.map((page) => {
                            const pageHealth = facebookHealth.find((entry) => entry.id === page.id);
                            return (
                              <AccountRow
                                key={page.id}
                                id={page.id}
                                channel="facebook"
                                name={page.pageName}
                                avatarUrl={page.avatarUrl}
                                description={<>Facebook Page, connected {formatDate(page.connectedAt)}</>}
                                idTitle={`Facebook Page ID ${page.pageId}`}
                                status={page.status}
                                planLimited={page.planLimited}
                                health={pageHealth ? {
                                  checkError: pageHealth.checkError,
                                  missingFields: pageHealth.missingFields,
                                  fields: [{ label: "Feed (Page posts + comments)", live: !pageHealth.missingFields.includes("feed") }],
                                } : undefined}
                                healthLabel={facebookPages.length > 1 ? `Facebook connection check for ${page.pageName}` : "Facebook connection check"}
                                reconnectHref={canConnectFacebook ? `/api/facebook/oauth/start?reconnect=${encodeURIComponent(page.id)}` : undefined}
                                reconnectHint={canConnectFacebook ? "Reconnect the Page to refresh the subscription." : "Ask a workspace owner or admin to reconnect the Page."}
                                focused={focusedAccountId === page.id}
                                busy={facebookBusyId === page.id}
                                confirming={confirmingDisconnect?.channel === "facebook" && confirmingDisconnect.id === page.id}
                                onAskDisconnect={canManage ? () => setConfirmingDisconnect({ channel: "facebook", id: page.id }) : undefined}
                                confirm={
                                  <InlineConfirm
                                    label={`Confirm disconnecting ${page.pageName}`}
                                    message={<>Disconnect <strong>{page.pageName}</strong>? Its automations stop replying to comments. They come back on when you connect the same Page again.</>}
                                    confirmLabel={`Disconnect ${page.pageName}`}
                                    busyLabel="Disconnecting…"
                                    busy={facebookBusyId === page.id}
                                    onConfirm={() => void disconnectFacebook(page.id)}
                                    onCancel={() => setConfirmingDisconnect(null)}
                                  />
                                }
                              />
                            );
                          })}
                        </ul>
                      )}
                    </div>
                    {facebookError && (
                      <p className="form-error prefs-group-error" role="alert">
                        {facebookError}
                        {facebookChoicesFailed ? <> <button className="text-link" type="button" onClick={retryFacebookChoices}>Retry</button></> : null}
                      </p>
                    )}
                  </section>

                  {connectedChannelCount > 0 ? (
                    <section className="prefs-group" aria-labelledby="troubleshooting-title">
                      <PrefsGroupHead id="troubleshooting-title" title="Troubleshooting" />
                      <div className="prefs-card">
                        <PrefsRow label="Details for support" helper="Copies connection health and recent failed deliveries, without any message text, so support can see what went wrong.">
                          <CopyDiagnosticsButton />
                        </PrefsRow>
                      </div>
                    </section>
                  ) : null}
                </>
              )}
              </>}
            </section>
          )}

          {section === "delivery" && (
            <section className="prefs-section" aria-labelledby="delivery-title">
              <PrefsSectionHead id="delivery-title" title="Delivery" description="When automated messages may go out, and the safeguards that always apply." back={back} />

              <section className="prefs-group" aria-label="Messaging hours">
                <PrefsGroupHead title="Quiet hours" description={`Sequences, broadcasts and reminders hold their DMs during this window. Replies to someone’s own message are never delayed.${canManage ? "" : " Only workspace owners and admins can change it."}`} />
                {quietLoad === "failed" ? (
                  <div className="notice-banner notice-warning settings-load-error" role="alert">
                    <AlertCircle size={17} />
                    <p>Your quiet hours didn’t load. What was saved still applies.</p>
                    <button className="button button-secondary button-small" type="button" onClick={() => setQuietLoad("loading")}>Retry</button>
                  </div>
                ) : quietLoad === "loading" ? (
                  <div className="prefs-card" aria-busy="true" aria-label="Loading quiet hours">
                    {[0, 1, 2].map((index) => <div className="prefs-row" key={index}><Skeleton className="skeleton-word skeleton-row-title" /></div>)}
                  </div>
                ) : <div className="prefs-card">
                  <PrefsRow
                    className="prefs-row-switch"
                    label="Hold automated DMs during quiet hours"
                    helper={(
                      <span className="delivery-status" data-enabled={quietEnabled} data-unsaved={quietHoursDirty || undefined}>
                        {quietHoursDirty
                          ? quietEnabled ? "Quiet hours on, not saved yet" : "Quiet hours off, not saved yet"
                          : quietEnabled ? "Quiet hours enabled" : "Quiet hours disabled"}
                      </span>
                    )}
                  >
                    <label className="settings-switch">
                      <input type="checkbox" role="switch" aria-label="Hold automated DMs during quiet hours" checked={quietEnabled} disabled={!canManage} onChange={(event) => {
                        setQuietEnabled(event.target.checked);
                        if (!timeZoneChosen) setQuietTz(event.target.checked ? browserTimeZone() : quietPersisted.timezone);
                      }} />
                      <span aria-hidden="true" />
                    </label>
                  </PrefsRow>
                  <PrefsRow
                    label="Quiet window"
                    helper={quietEnabled ? `DMs queued between ${hour(quietStart)} and ${hour(quietEnd)} go out at ${hour(quietEnd)}.` : "Messages queued in this window go out when it ends."}
                    disabled={!quietEnabled}
                  >
                    <div className="prefs-fields">
                      <label className="field">
                        <span>Start time</span>
                        <select value={String(quietStart)} disabled={!quietEnabled || !canManage} onChange={(e) => setQuietStart(Number(e.target.value))}>{timeOptions}</select>
                      </label>
                      <label className="field">
                        <span>End time</span>
                        <select value={String(quietEnd)} disabled={!quietEnabled || !canManage} onChange={(e) => setQuietEnd(Number(e.target.value))}>{timeOptions}</select>
                      </label>
                    </div>
                  </PrefsRow>
                  <PrefsRow label="Timezone" helper="Quiet hours, daily limits and the days on your charts follow this clock.">
                    <label className="field prefs-field-wide">
                      <span className="sr-only">Workspace timezone</span>
                      <select aria-label="Workspace timezone" value={quietTz} disabled={!canManage} onChange={(e) => setQuietTz(e.target.value)}>
                        {timeZoneOptions(quietTz).map((zone) => <option key={zone} value={zone}>{zone.replaceAll("_", " ")}</option>)}
                      </select>
                    </label>
                  </PrefsRow>
                </div>}
                {quietError && <p className="form-error prefs-group-error" role="alert">{quietError}</p>}
              </section>

              <aside className="prefs-group" aria-label="Delivery safeguards">
                <PrefsGroupHead title="Safeguards" description="Always on. They can’t be switched off." />
                <div className="prefs-card">
                  <div className="prefs-row prefs-safeguards">
                    <StatusSummary label="4 safeguards always on">
                      <ul className="check-list">
                        <li><Check size={16} aria-hidden="true" /> Connection details are stored securely.</li>
                        <li><Check size={16} aria-hidden="true" /> Updates from connected apps are checked before use.</li>
                        <li><Check size={16} aria-hidden="true" /> Repeated updates are ignored safely.</li>
                        <li><Check size={16} aria-hidden="true" /> Replies follow only the rules you save.</li>
                      </ul>
                    </StatusSummary>
                  </div>
                  <PrefsRow
                    label={<><span className="prefs-dot" data-tone={mode === "demo" ? "warning" : "ok"} aria-hidden="true" /> {mode === "demo" ? "Demo mode" : "Live"}</>}
                    helper={mode === "demo" ? "Live delivery isn't set up for this workspace yet, so it runs on sample data." : "This workspace delivers live replies through Instagram and Facebook."}
                  >
                    {/* /support lives on the marketing host: a plain link, never fetched cross-origin. */}
                    <a className="text-link" href="/support">Setup guidance <ExternalLink size={13} aria-hidden="true" /></a>
                  </PrefsRow>
                </div>
              </aside>

              {/* Only while quiet hours have edits that are not saved yet. */}
              <Presence>
                {quietDirty || quietSaved ? (
                  <PresenceSlot>
                    {(state) => (
                      <div className="prefs-savebar" role="region" aria-label="Unsaved quiet hours" {...presenceProps(state)}>
                        {quietDirty ? (
                          <>
                            <span className="prefs-savebar-state"><span className="prefs-dot" data-tone="warning" aria-hidden="true" /> Unsaved changes</span>
                            <div className="prefs-savebar-actions">
                              <button className="button button-secondary button-small" type="button" disabled={quietBusy} onClick={discardQuietHours}>Discard</button>
                              <button className="button button-primary button-small" type="button" disabled={quietBusy} onClick={() => void saveMessagingWindow(quietEnabled)}>
                                {quietBusy ? "Saving…" : "Save changes"}
                              </button>
                            </div>
                          </>
                        ) : (
                          <span className="form-success" role="status"><Check size={15} /> Saved.</span>
                        )}
                      </div>
                    )}
                  </PresenceSlot>
                ) : null}
              </Presence>
            </section>
          )}

          {section === "team" && (
            <section className="prefs-section" aria-labelledby="team-title">
              <PrefsSectionHead id="team-title" title="Team" description="Who can work in this workspace, and who has been invited." back={back} />
              {teamNotice && <p className="form-success prefs-notice" role="status"><Check size={15} /> {teamNotice}</p>}
              {teamError && <p className="form-error prefs-notice" role="alert"><ErrorText>{teamError}</ErrorText></p>}
              {teamLoadError && (
                <div className="notice-banner notice-warning settings-load-error" role="alert">
                  <AlertCircle size={17} />
                  <p>{teamLoadError}</p>
                  <button className="button button-secondary button-small" type="button" onClick={() => { setTeamLoadError(""); setTeamReload((count) => count + 1); }}>Retry</button>
                </div>
              )}
              {teamManageable && team ? (
                <>
                  <section className="prefs-group" aria-label="Invite a teammate">
                    <PrefsGroupHead title="Invite a teammate" description="You get a link to share with them. It works for 7 days, and only for the email address you enter here." />
                    {inviteRefusal ? <div className="prefs-card"><PlanNotice refusal={inviteRefusal} /></div> : <form className="prefs-card prefs-invite" onSubmit={sendInvitation}>
                      <label className="field prefs-invite-email"><span>Email address</span><input value={inviteEmail} onChange={(event) => setInviteEmail(event.target.value)} type="email" inputMode="email" autoComplete="off" spellCheck={false} placeholder="teammate@example.com" required /></label>
                      <label className="field prefs-invite-role"><span>Role</span>
                        <select value={inviteRole} onChange={(event) => setInviteRole(event.target.value)}>
                          <option value="MEMBER">Member</option>
                          <option value="ADMIN">Admin</option>
                        </select>
                      </label>
                      <button className="button button-primary" type="submit" disabled={inviteBusy}><UserPlus size={15} aria-hidden="true" /> {inviteBusy ? "Inviting…" : "Invite"}</button>
                    </form>}
                    {sharedInvitation ? <InvitationLink key={sharedInvitation.link} invitation={sharedInvitation} /> : null}
                  </section>

                  <section className="prefs-group" aria-labelledby="members-title">
                    <PrefsGroupHead id="members-title" title="Members" count={team.members.length} description="Admins can connect accounts and invite people. Members can build and run automations." />
                    <ul className="prefs-card prefs-list">
                      {team.members.map((member) => {
                        const isViewer = Boolean(viewerEmail) && viewerEmail.toLowerCase() === member.email.toLowerCase();
                        // Your own row and the owner's never change here.
                        const memberId = member.id;
                        const editable = Boolean(memberId) && Boolean(viewerEmail) && !isViewer && member.role !== "OWNER";
                        const step = memberStep?.id === memberId ? memberStep : null;
                        return (
                          <li className="prefs-row prefs-person" key={member.email}>
                            <span className="prefs-person-who">
                              <span className="avatar avatar-small" aria-hidden="true">{member.email.slice(0, 2).toUpperCase()}</span>
                              <span className="prefs-person-copy">
                                <strong>{member.email}</strong>
                                {isViewer ? <small>You</small> : member.joined === false ? <small>Has not signed in yet</small> : null}
                              </span>
                            </span>
                            {editable && memberId ? (
                              <span className="prefs-person-role-edit">
                                {roleSavedId === memberId ? <span className="prefs-role-saved" role="status"><Check size={14} aria-hidden="true" /> Saved</span> : null}
                                <label className="field prefs-person-role-field">
                                  <span className="sr-only">Role for {member.email}</span>
                                  <select
                                    value={member.role}
                                    disabled={roleSavingId === memberId}
                                    aria-busy={roleSavingId === memberId || undefined}
                                    onChange={(event) => {
                                      if (event.target.value === "OWNER") setMemberStep({ id: memberId, step: "owner", busy: false });
                                      else void changeMemberRole(memberId, member.email, event.target.value === "ADMIN" ? "ADMIN" : "MEMBER");
                                    }}
                                  >
                                    {viewerRole === "OWNER" && member.joined ? <option value="OWNER">Owner</option> : null}
                                    <option value="ADMIN">Admin</option>
                                    <option value="MEMBER">Member</option>
                                  </select>
                                </label>
                                <button
                                  className="button button-ghost button-small prefs-danger-text"
                                  type="button"
                                  disabled={step?.busy}
                                  aria-expanded={step?.step === "remove"}
                                  aria-label={`Remove ${member.email}`}
                                  onClick={() => setMemberStep({ id: memberId, step: "remove", busy: false })}
                                >
                                  Remove
                                </button>
                              </span>
                            ) : (
                              <span className="prefs-person-role">{roleLabel(member.role)}</span>
                            )}
                            {step && memberId ? (
                              <InlineConfirm
                                key={step.step}
                                label={step.step === "remove" ? `Confirm removing ${member.email}` : `Confirm making ${member.email} the owner`}
                                message={step.step === "remove"
                                  ? <>Remove <strong>{member.email}</strong>? They lose access right away, on every device. What they built stays, and conversations assigned to them become unassigned.</>
                                  : <>Make <strong>{member.email}</strong> the owner? They take over billing, and you become an admin. Only they can hand it back. A paid plan keeps charging the payment method it was bought with.</>}
                                confirmLabel={step.step === "remove" ? "Remove from workspace" : "Make owner"}
                                busyLabel={step.step === "remove" ? "Removing…" : "Changing…"}
                                busy={step.busy}
                                onConfirm={() => void changeMember(memberId, member.email, step.step)}
                                onCancel={() => setMemberStep(null)}
                              />
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </section>

                  {team.invitations.length > 0 ? (
                    <section className="prefs-group" aria-labelledby="invitations-title">
                      <PrefsGroupHead id="invitations-title" title="Pending invitations" count={team.invitations.length} description="Pending invitations count toward your plan’s team seats." />
                      <ul className="prefs-card prefs-list">
                        {team.invitations.map((invitation) => (
                          <li className="prefs-row prefs-person" key={invitation.id}>
                            <span className="prefs-person-who">
                              <span className="avatar avatar-small is-pending" aria-hidden="true">{invitation.email.slice(0, 2).toUpperCase()}</span>
                              <span className="prefs-person-copy"><strong>{invitation.email}</strong><small>{roleLabel(invitation.role)}, invite expires <RelativeTime value={invitation.expiresAt} inline /></small></span>
                            </span>
                            <button
                              className="button button-ghost button-small"
                              type="button"
                              disabled={inviteBusy}
                              aria-label={`New link for ${invitation.email}`}
                              onClick={() => void invite(invitation.email, invitation.role)}
                            >
                              New link
                            </button>
                            <button
                              className="button button-ghost button-small prefs-danger-text"
                              type="button"
                              disabled={revokingId === invitation.id}
                              aria-expanded={confirmingRevokeId === invitation.id}
                              aria-label={`Revoke invitation for ${invitation.email}`}
                              onClick={() => setConfirmingRevokeId(invitation.id)}
                            >
                              {revokingId === invitation.id ? "Revoking…" : "Revoke"}
                            </button>
                            {confirmingRevokeId === invitation.id ? (
                              <InlineConfirm
                                label={`Confirm revoking the invitation for ${invitation.email}`}
                                message={<>Revoke the invitation for <strong>{invitation.email}</strong>? Their invite link stops working right away.</>}
                                confirmLabel="Revoke invitation"
                                busyLabel="Revoking…"
                                busy={revokingId === invitation.id}
                                onConfirm={() => void revokeInvitation(invitation.id)}
                                onCancel={() => setConfirmingRevokeId("")}
                              />
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                </>
              ) : teamLoadError ? null : team === null && teamManageable ? (
                <div className="prefs-group"><SkeletonRowsFallback /></div>
              ) : (
                <div className="prefs-group">
                  <div className="prefs-card">
                    <PrefsRow label="Only workspace owners and admins can manage the team." helper="Ask one of them to invite people to this workspace." />
                  </div>
                </div>
              )}
            </section>
          )}

          {section === "claude" && <ClaudeSettings back={back} />}

          {section === "general" && <GeneralSettings back={back} />}

          {section === "billing" && (
            <section className="prefs-section settings-billing" aria-label="Billing">
              <BillingSettings
                back={back}
                preselect={billingPreselect}
                paymentPageFailed={searchParams.get("billing") === "payment-page-unavailable"}
                usage={connectionsLoading || connectionsLoadError ? undefined : {
                  instagram: connections.length,
                  facebook: facebookPages.length,
                  seats: team ? sectionCounts.team : undefined,
                }}
              />
            </section>
          )}

          {section === "policies" && (
            <section className="prefs-section" aria-labelledby="policies-title">
              <PrefsSectionHead id="policies-title" title="Policies and support" description={`Get help, see how ${PRODUCT_NAME} uses data, and read the rules that protect your workspace.`} back={back} />
              <LinkGroup
                id="support-links-title"
                title="Support"
                links={[
                  ["Support", "/support", "Contact the team and get setup help"],
                  ["Help centre", "/help", "Step-by-step guides for every feature"],
                ]}
              />
              <LinkGroup
                id="policy-links-title"
                title="Policies"
                links={[
                  ["Terms of service", "/terms", "The agreement for using the product"],
                  ["Privacy policy", "/privacy", "What we collect and why"],
                  ["Cookies", "/cookies", "How cookies are used on the site"],
                  ["Acceptable use", "/acceptable-use", "What automations may and may not do"],
                  ["Data processing", "/data-processing", "How customer data is processed"],
                  ["Service providers", "/service-providers", "Third parties that help run the service"],
                  ["Data deletion", "/data-deletion", "How to remove your data"],
                ]}
              />
            </section>
          )}

          {section === "security" && (
            <section className="prefs-section" aria-labelledby="security-title">
              <PrefsSectionHead id="security-title" title="Security" description="How you sign in, and where you are signed in." back={back} />
              <section className="prefs-group" aria-labelledby="sign-in-title">
                <PrefsGroupHead id="sign-in-title" title="Sign-in" description="Password and sessions are managed on your profile." />
                <div className="prefs-card">
                  <PrefsRow label="Password" helper="Change the password you use to sign in.">
                    <Link className="button button-secondary button-small" href="/profile">Change password</Link>
                  </PrefsRow>
                  <PrefsRow label="Signed-in devices" helper="Sign out on every device at once, including this one.">
                    <Link className="button button-secondary button-small" href="/profile">Manage sessions</Link>
                  </PrefsRow>
                </div>
              </section>
              <LinkGroup
                id="account-links-title"
                title="Your account"
                links={[
                  ["Profile", "/profile", "Your email, verification and connected channels"],
                  ["Delete your data", "/data-deletion", "How to remove your account and workspace data"],
                ]}
              />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A sentence for a failed Facebook Page list or Page connect. Our own
 * messages are shown as they are; an edge error page (a 502 with no JSON) or
 * a technical message gets a plain one instead.
 */
function facebookPagesError(status: number, error: string | undefined, fallback: string): string {
  if (status === 401) return "Your session has ended. Sign in again, then connect Facebook.";
  if (status === 410) return "Choosing a Page took too long. Connect Facebook again to pick one.";
  if (error === "limit_reached") return FACEBOOK_PAGE_LIMIT_MESSAGE;
  if (error === "entitlement_required") return PLAN_REQUIRED_MESSAGE;
  if (typeof error === "string" && error.trim() && !/webhook|subscription/i.test(error)) return toReadableApiError(error, fallback);
  return fallback;
}

function roleLabel(role: string): string {
  return role.charAt(0) + role.slice(1).toLowerCase();
}

/** A sentence for a refused removal or handover (/api/team/members/:id). */
function memberErrorMessage(code: string | undefined, email: string, fallback: string): string {
  switch (code) {
    case "cannot_remove_owner":
      return "The owner can’t be removed. They can hand the workspace over first.";
    case "owner_only":
      return "Only the owner can hand the workspace over.";
    case "not_joined":
      return `${email} has to sign in to this workspace once before they can own it.`;
    case "forbidden":
      return "Only workspace owners and admins can manage the team.";
    case "not_found":
      return `${email} is no longer in this workspace. Reload to see the current team.`;
    default:
      return fallback;
  }
}

/** A sentence for a refused role change (PATCH /api/team/members/:id). */
function roleErrorMessage(code: string | undefined, email: string): string {
  switch (code) {
    case "cannot_change_owner":
      return "The workspace owner’s role can’t be changed.";
    case "cannot_change_own_role":
      return "You can’t change your own role. Ask another owner or admin.";
    case "forbidden":
      return "Only workspace owners and admins can change roles.";
    case "not_found":
      return `${email} is no longer in this workspace. Reload to see the current team.`;
    default:
      return `Could not change the role for ${email}. Try again in a moment.`;
  }
}

/**
 * A group of chevron rows that each open another page. Pages on the
 * marketing host (policies, /support) are plain links: next/link would
 * prefetch or fetch them across origins, which connect-src blocks.
 */
function LinkGroup({ id, title, links }: { id: string; title: string; links: Array<[label: string, href: string, hint: string]> }) {
  return (
    <section className="prefs-group" aria-labelledby={id}>
      <PrefsGroupHead id={id} title={title} />
      <ul className="prefs-card prefs-list">
        {links.map(([label, href, hint]) => {
          const content = (
            <>
              <span className="prefs-row-copy"><strong>{label}</strong><small>{hint}</small></span>
              <ChevronRight size={16} aria-hidden="true" />
            </>
          );
          return (
            <li key={href}>
              {isMarketingPath(href)
                ? <a className="prefs-row prefs-link-row" href={href}>{content}</a>
                : <Link className="prefs-row prefs-link-row" href={href}>{content}</Link>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

type AccountHealthView = { checkError?: string; missingFields: string[]; fields: Array<{ label: string; live: boolean }> };

/**
 * One connected Instagram account or Facebook Page: who it is, one status
 * word, Reconnect / Disconnect, and the subscription check behind a
 * disclosure (open from the start when something needs a reconnect).
 */
function AccountRow({
  id, channel, name, avatarUrl, description, idTitle, status, planLimited, health, healthLabel, reconnectHref, reconnectHint,
  focused, busy, confirming, onAskDisconnect, confirm,
}: {
  id: string;
  channel: "instagram" | "facebook";
  name: string;
  avatarUrl?: string;
  description: ReactNode;
  idTitle: string;
  status: ConnectionStatus;
  planLimited?: boolean;
  health?: AccountHealthView;
  healthLabel: string;
  /** Left out when the viewer cannot reconnect this account. */
  reconnectHref?: string;
  reconnectHint: string;
  focused: boolean;
  busy: boolean;
  confirming: boolean;
  /** Left out when the viewer may not disconnect this account. */
  onAskDisconnect?: () => void;
  confirm: ReactNode;
}) {
  const detailId = useId();
  const problem = Boolean(health && (health.checkError || health.missingFields.length > 0)) || status !== "CONNECTED";
  // Health arrives after the row, so the default follows it until toggled.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? problem;
  const setOpen = (next: (current: boolean) => boolean) => setToggled(next(open));
  const healthState = health?.checkError ? "error" : health && health.missingFields.length === 0 ? "ok" : "warn";
  return (
    <li className={`prefs-account${focused ? " is-focused" : ""}`} id={`account-${id}`}>
      <div className="prefs-account-main">
        <SocialAvatar channel={channel} name={name} src={avatarUrl} />
        <div className="prefs-account-copy">
          <strong>{name}</strong>
          <small title={idTitle}>{description}</small>
        </div>
        <div className="prefs-account-actions">
          <StatusBadge {...accountStatus(status, health, planLimited)} />
          {reconnectHref ? <a className={`button ${problem ? "button-secondary" : "button-ghost"} button-small`} href={reconnectHref}>Reconnect</a> : null}
          {onAskDisconnect ? <button
            className="button button-ghost button-small prefs-danger-text"
            type="button"
            disabled={busy}
            aria-expanded={confirming}
            onClick={onAskDisconnect}
          >
            {busy ? "Disconnecting…" : "Disconnect"}
          </button> : null}
        </div>
      </div>
      {confirming ? confirm : null}
      {planLimited ? (
        <div className="prefs-account-health">
          <p className="prefs-health-note">
            Your plan has room for fewer accounts, so this one doesn’t reply for now. Its automations come back by themselves when you <Link className="text-link" href="/settings?section=billing">upgrade</Link> or disconnect another account.
          </p>
        </div>
      ) : null}
      {health ? (
        <div className="prefs-account-health" role="group" data-channel-health={channel} data-state={healthState} aria-label={healthLabel}>
          <button className="prefs-health-toggle" type="button" aria-expanded={open} aria-controls={detailId} onClick={() => setOpen((current) => !current)}>
            <span className="health-orb" data-state={healthState} aria-hidden="true" />
            <span>{health.checkError ? "Could not check right now" : health.missingFields.length > 0 ? "Some fields need a reconnect" : "All caught up"}</span>
            <ChevronDown className="prefs-health-chevron" size={14} aria-hidden="true" />
          </button>
          {health.checkError || health.missingFields.length > 0 ? (
            <p className="prefs-health-note">
              {health.checkError ? `${health.checkError.replace(/\.$/, "")}. ` : ""}{reconnectHint}
            </p>
          ) : null}
          <Collapse open={open} id={detailId}>
            {open && (
              <ul className="prefs-health-fields" aria-label="Updates this account sends">
                {health.fields.map((field) => (
                  <li key={field.label} data-live={field.live}>
                    {field.live ? <Check size={14} aria-hidden="true" /> : <AlertCircle size={14} aria-hidden="true" />}
                    {field.label}
                  </li>
                ))}
              </ul>
            )}
          </Collapse>
        </div>
      ) : null}
    </li>
  );
}

function SkeletonRowsFallback() {
  return (
    <div className="prefs-card" aria-busy="true" aria-label="Loading team">
      {[0, 1].map((index) => (
        <div className="prefs-row" key={index}><Skeleton className="skeleton-word skeleton-row-title" /></div>
      ))}
    </div>
  );
}
